import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, RefreshCw, ShieldCheck, X } from "lucide-react";
import type { AudioEngine } from "../audio/AudioEngine";
import { getAccountStatus, type Track } from "../api/bridge";
import { renderPluginAppIcon } from "../plugins/icons";
import { pluginHost, type RegisteredPluginApp } from "../plugins/PluginHost";
import type { PluginHttpRequest, UserUiCustomizationState } from "../plugins/types";
import { sanitizeSafeImageUrl, sanitizeSingleLine } from "../utils/sanitize";

const MAX_WALLPAPER_DATA_URL_BYTES = 192 * 1024;
const MAX_CUSTOM_CSS_CHARS = 64 * 1024;
const SAFE_WALLPAPER_DATA_URL_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
const EMPTY_TRACK_STATE = { playing: false, title: "", artist: "", album: "", artworkUrl: "" };
const utf8Encoder = new TextEncoder();

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function sanitizeUiOverridePatch(raw: unknown): Partial<UserUiCustomizationState> {
  if (!isPlainRecord(raw)) return {};
  const src = raw as Partial<UserUiCustomizationState>;
  const out: Partial<UserUiCustomizationState> = {};
  if (isPlainRecord(src.layout)) out.layout = src.layout as UserUiCustomizationState["layout"];
  if (isPlainRecord(src.typography)) out.typography = src.typography as UserUiCustomizationState["typography"];
  if (isPlainRecord(src.tokens)) out.tokens = src.tokens as UserUiCustomizationState["tokens"];
  if (isPlainRecord(src.surface)) {
    const surface = { ...(src.surface as UserUiCustomizationState["surface"]) };
    if ("wallpaperDataUrl" in surface) {
      const wp = surface.wallpaperDataUrl;
      if (wp === undefined || wp === null || wp === "") {
        surface.wallpaperDataUrl = undefined;
      } else if (typeof wp !== "string") {
        throw new Error("Invalid wallpaper image data URL.");
      } else {
        const trimmed = wp.trim();
        if (utf8Encoder.encode(trimmed).byteLength > MAX_WALLPAPER_DATA_URL_BYTES) {
          throw new Error("Wallpaper image exceeds the 192 KiB limit.");
        }
        if (!SAFE_WALLPAPER_DATA_URL_RE.test(trimmed)) {
          throw new Error("Wallpaper image must be a PNG, JPEG, WebP, or GIF base64 data URL.");
        }
        surface.wallpaperDataUrl = trimmed;
      }
    }
    out.surface = surface;
  }
  if (typeof src.customCss === "string") {
    out.customCss = src.customCss.slice(0, MAX_CUSTOM_CSS_CHARS);
  }
  return out;
}

const SYNCED_VARS = [
  "--accent", "--accent-ink", "--accent-soft", "--bg", "--bg-elevated", "--bg-0", "--bg-1",
  "--surface", "--surface-raised", "--surface-interactive", "--ink", "--ink-muted", "--border-soft",
  "--r-card", "--r-panel", "--r-row", "--font-ui", "--font-mono",
];

function collectThemeTokens(): Record<string, string> {
  const cs = getComputedStyle(document.documentElement), out: Record<string, string> = {};
  for (const v of SYNCED_VARS) { const val = cs.getPropertyValue(v).trim(); if (val) out[v] = val; }
  if (out["--bg"] && !out["--bg-0"]) out["--bg-0"] = out["--bg"];
  if (out["--bg-elevated"] && !out["--bg-1"]) out["--bg-1"] = out["--bg-elevated"];
  out["--polarity"] = document.documentElement.dataset.polarity || "dark";
  return out;
}

function buildTrackMeta(tr: Track | null, proxyBase: string) {
  let artworkUrl = "";
  const rawArt = tr?.artworkUrl ? sanitizeSafeImageUrl(tr.artworkUrl) : "";
  if (rawArt && proxyBase) {
    artworkUrl = `${proxyBase.replace(/\/+$/, "")}/artwork?url=${encodeURIComponent(rawArt)}`;
  }
  return {
    title: tr?.title || "",
    artist: tr?.artist || "",
    album: tr?.album || "",
    artworkUrl,
  };
}

interface SinglePluginStageProps {
  stageKey: string;
  app: RegisteredPluginApp;
  visible: boolean;
  proxyBase: string;
  themeKey: string;
  audio: AudioEngine;
  isPlaying: boolean;
  currentTrack: Track | null;
  onPauseMusic: () => void;
  onPlayYouTubeVideoAudio: (video: { videoId: string; title: string; artist: string; durationMs: number; artworkUrl: string }) => void;
  onToast: (msg: string) => void;
  onBackToPlugins: () => void;
  onCloseStage: (key: string) => void;
}

const SinglePluginStage = memo(function SinglePluginStage({
  stageKey, app, visible, proxyBase, themeKey, audio, isPlaying, currentTrack,
  onPauseMusic, onPlayYouTubeVideoAudio, onToast, onBackToPlugins, onCloseStage,
}: SinglePluginStageProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [resolvedProxy, setResolvedProxy] = useState(proxyBase);
  const [bootError, setBootError] = useState<string | null>(null);
  const [stageReady, setStageReady] = useState(false);

  const trackMeta = useMemo(
    () => buildTrackMeta(currentTrack, resolvedProxy),
    [currentTrack?.id, currentTrack?.title, currentTrack?.artist, currentTrack?.album, currentTrack?.artworkUrl, resolvedProxy],
  );
  const handleCloseSelf = useCallback(() => onCloseStage(stageKey), [onCloseStage, stageKey]);

  const latest = useRef({ visible, isPlaying, trackMeta, onPauseMusic, onPlayYouTubeVideoAudio, onToast });
  latest.current = { visible, isPlaying, trackMeta, onPauseMusic, onPlayYouTubeVideoAudio, onToast };

  useEffect(() => {
    if (proxyBase) { setResolvedProxy(proxyBase); setBootError(null); return; }
    let cancelled = false;
    void pluginHost.ensureProxyBase()
      .then((b) => {
        if (cancelled) return;
        if (b) { setResolvedProxy(b); setBootError(null); }
        else setBootError("Local plugin proxy did not return a valid base URL.");
      })
      .catch((e) => { if (!cancelled) setBootError(e instanceof Error ? e.message : String(e)); });
    return () => { cancelled = true; };
  }, [proxyBase]);

  const sessionToken = useMemo(() => {
    const b = new Uint8Array(16); crypto.getRandomValues(b);
    return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  }, [app.pluginId, app.id, reloadSeq]);

  const perms = useMemo(() => new Set(app.approvedPermissions), [app.approvedPermissions]);
  const allowEmbed = perms.has("ui:embed-video");
  const allowReactive = perms.has("audio:reactive");
  const allowControl = perms.has("audio:control");
  const allowStorage = perms.has("storage");
  const allowNetwork = perms.has("network");
  const allowUiCustomize = perms.has("ui:customize");

  const iframeOrigin = useMemo(() => {
    if (!resolvedProxy) return "";
    try {
      const u = new URL(resolvedProxy);
      return u.protocol === "http:" && u.hostname === "127.0.0.1" ? u.origin : "";
    } catch { return ""; }
  }, [resolvedProxy]);

  const iframeSrc = useMemo(() => {
    if (!resolvedProxy || !iframeOrigin) return "";
    const hostOrigin = typeof window !== "undefined" ? window.location.origin : "";
    const hostPart = hostOrigin ? `&hostOrigin=${encodeURIComponent(hostOrigin)}` : "";
    return `${resolvedProxy.replace(/\/+$/, "")}/plugin-app/${encodeURIComponent(app.pluginId)}/${app.entryHtml.replace(/^\/+/, "")}?token=${encodeURIComponent(sessionToken)}${hostPart}`;
  }, [resolvedProxy, iframeOrigin, app.pluginId, app.entryHtml, sessionToken]);

  const postToPlugin = useCallback((payload: Record<string, unknown>) => {
    const win = iframeRef.current?.contentWindow;
    const targetOrigin = allowEmbed ? iframeOrigin : "*";
    if (win && iframeOrigin && targetOrigin) {
      win.postMessage({ source: "cadence-host", token: sessionToken, ...payload }, targetOrigin);
    }
  }, [sessionToken, iframeOrigin, allowEmbed]);

  const stageRevealTimerRef = useRef<number | null>(null);
  useEffect(() => {
    setStageReady(false);
    return () => {
      if (stageRevealTimerRef.current !== null) {
        window.clearTimeout(stageRevealTimerRef.current);
        stageRevealTimerRef.current = null;
      }
    };
  }, [iframeSrc]);

  // Sync theme updates into stage
  useEffect(() => {
    const t = window.setTimeout(() => postToPlugin({ kind: "theme", theme: collectThemeTokens() }), 24);
    return () => window.clearTimeout(t);
  }, [themeKey, postToPlugin]);

  // Sync visibility changes so inactive keep-alive stages auto-pause game loops (0% background CPU)
  useEffect(() => {
    postToPlugin({ kind: "visibility", visible });
  }, [visible, postToPlugin]);

  // Sync active track + proxied cover art
  useEffect(() => {
    if (!allowReactive && !allowControl) return;
    postToPlugin({ kind: "track", track: { playing: isPlaying, ...trackMeta } });
  }, [allowReactive, allowControl, trackMeta, isPlaying, postToPlugin]);

  // Live audio-reactive energy stream (only while stage is visible and music is playing)
  useEffect(() => {
    if (!allowReactive || !visible) return;
    const push = () => {
      const { isPlaying: playing, trackMeta: meta } = latest.current;
      const s = playing ? audio.getLastAudioFrame() : null;
      postToPlugin({
        kind: "audio-energy",
        frame: { playing, ...meta, bass: s?.bass ?? 0, mid: s?.mid ?? 0, treble: s?.treble ?? 0, beatPulse: s?.beatPulse ?? 0 },
      });
    };
    push();
    if (!isPlaying) return;
    const id = window.setInterval(push, 66);
    return () => window.clearInterval(id);
  }, [allowReactive, visible, audio, isPlaying, trackMeta, postToPlugin]);

  // RPC message bus
  useEffect(() => {
    const expectedOrigin = allowEmbed ? iframeOrigin : "null";
    const onMessage = (ev: MessageEvent) => {
      const d = ev.data as { source?: string; token?: string; kind?: string; id?: number; method?: string; params?: Record<string, unknown>; message?: string };
      if (!iframeOrigin || ev.origin !== expectedOrigin || !d || d.source !== "cadence-plugin-app" || d.token !== sessionToken) return;
      if (!iframeRef.current?.contentWindow || ev.source !== iframeRef.current.contentWindow) return;
      if (d.kind === "ready") {
        if (stageRevealTimerRef.current !== null) {
          window.clearTimeout(stageRevealTimerRef.current);
          stageRevealTimerRef.current = null;
        }
        setStageReady(true);
        const trackInfo = { playing: latest.current.isPlaying, ...latest.current.trackMeta };
        postToPlugin({
          kind: "ready-ack",
          theme: collectThemeTokens(),
          proxyBase: allowEmbed ? resolvedProxy : "",
          visible: latest.current.visible,
          track: allowReactive || allowControl ? trackInfo : EMPTY_TRACK_STATE,
          audio: { ...(allowReactive ? trackInfo : EMPTY_TRACK_STATE), bass: 0, mid: 0, treble: 0, beatPulse: 0 },
        });
        return;
      }
      if (d.kind === "toast" && typeof d.message === "string" && d.message.trim()) {
        latest.current.onToast(d.message.trim().slice(0, 140));
        return;
      }
      if (d.kind !== "rpc" || typeof d.id !== "number") return;
      const reply = (result: unknown, error?: string) => postToPlugin({ kind: "rpc-reply", id: d.id, result, error });
      void (async () => {
        try {
          const m = d.method || "", p = d.params || {};
          if (m === "storage.get") {
            if (!allowStorage) throw new Error("Plugin lacks 'storage' permission.");
            reply(await pluginHost.storageGet(app.pluginId));
          } else if (m === "storage.set") {
            if (!allowStorage) throw new Error("Plugin lacks 'storage' permission.");
            await pluginHost.storageSet(app.pluginId, p.data ?? {});
            reply({ ok: true });
          } else if (m === "http.fetch") {
            if (!allowNetwork) throw new Error("Plugin lacks 'network' permission.");
            reply(await pluginHost.httpFetch(app.pluginId, p as unknown as PluginHttpRequest));
          } else if (m === "account.getPublicIdentity") {
            const st = await getAccountStatus().catch(() => null);
            reply({ signedIn: Boolean(st?.signedIn), handle: st?.signedIn && st?.username ? st.username : null });
          } else if (m === "audio.getState") {
            if (allowReactive || allowControl) {
              reply({ playing: latest.current.isPlaying, ...latest.current.trackMeta });
            } else {
              reply(EMPTY_TRACK_STATE);
            }
          } else if (m === "audio.pause") {
            if (!allowControl) throw new Error("Plugin lacks 'audio:control' permission.");
            latest.current.onPauseMusic();
            reply({ ok: true });
          } else if (m === "audio.playYouTubeTrack") {
            if (!allowControl) throw new Error("Plugin lacks 'audio:control' permission.");
            const videoId = String(p.videoId || "").trim();
            if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) throw new Error("Invalid YouTube video ID.");
            latest.current.onPlayYouTubeVideoAudio({
              videoId,
              title: sanitizeSingleLine(String(p.title || "YouTube Audio"), 240) || "YouTube Audio",
              artist: sanitizeSingleLine(String(p.artist || "YouTube"), 240) || "YouTube",
              durationMs: Number.isFinite(Number(p.durationMs)) && Number(p.durationMs) >= 0 ? Math.round(Number(p.durationMs)) : 0,
              artworkUrl: sanitizeSafeImageUrl(String(p.artworkUrl || "")) || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
            });
            reply({ ok: true });
          } else if (m === "ui.getState") {
            if (!allowUiCustomize) throw new Error("Plugin lacks 'ui:customize' permission.");
            const snap = pluginHost.getSnapshot();
            reply({
              safeMode: snap.safeMode,
              userUiOverrides: snap.userUiOverrides,
              uiSkins: snap.uiSkins.map((s) => ({
                key: s.key, id: s.id, name: s.name, pluginId: s.pluginId, pluginName: s.pluginName,
                description: s.description, active: s.active,
              })),
              widgets: snap.widgets.map((w) => ({
                key: w.key, id: w.id, title: w.title, slot: w.slot, pluginName: w.pluginName, active: w.active,
              })),
            });
          } else if (m === "ui.applyOverrides") {
            if (!allowUiCustomize) throw new Error("Plugin lacks 'ui:customize' permission.");
            const patch = sanitizeUiOverridePatch(p.patch);
            pluginHost.updateUserUiOverrides(patch);
            reply({ ok: true, userUiOverrides: pluginHost.getSnapshot().userUiOverrides });
          } else if (m === "ui.resetOverrides") {
            if (!allowUiCustomize) throw new Error("Plugin lacks 'ui:customize' permission.");
            pluginHost.resetUserUiOverrides();
            reply({ ok: true, userUiOverrides: pluginHost.getSnapshot().userUiOverrides });
          } else if (m === "ui.setSkinActive") {
            if (!allowUiCustomize) throw new Error("Plugin lacks 'ui:customize' permission.");
            pluginHost.setSkinActive(String(p.skinKey || ""), Boolean(p.enabled));
            reply({ ok: true });
          } else if (m === "ui.setSafeMode") {
            if (!allowUiCustomize) throw new Error("Plugin lacks 'ui:customize' permission.");
            pluginHost.setSafeMode(Boolean(p.enabled));
            reply({ ok: true });
          } else if (m === "ui.exportSkin") {
            if (!allowUiCustomize) throw new Error("Plugin lacks 'ui:customize' permission.");
            const payload = (p.payload && typeof p.payload === "object" ? p.payload : {}) as {
              manifestJson?: string; cssText?: string; suggestedName?: string;
            };
            const savedPath = await pluginHost.exportSkinPackage(
              String(payload.manifestJson || ""),
              String(payload.cssText || ""),
              payload.suggestedName ? String(payload.suggestedName) : undefined,
            );
            reply({ savedPath });
          } else {
            throw new Error(`Unsupported plugin RPC method: ${m}`);
          }
        } catch (e) { reply(null, e instanceof Error ? e.message : String(e)); }
      })();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [
    sessionToken, iframeOrigin, allowEmbed, resolvedProxy, app.pluginId,
    allowStorage, allowNetwork, allowControl, allowReactive, allowUiCustomize, postToPlugin,
  ]);

  return (
    <div className="plugin-app-stage" style={{ display: visible ? "flex" : "none" }} aria-hidden={!visible}>
      <header className="plugin-app-bar glass-raised">
        <div className="plugin-app-bar__left">
          <button type="button" className="pill-btn pill-btn--sm" onClick={onBackToPlugins}>
            <ArrowLeft size={14} /><span>Plugins</span>
          </button>
          <span className="plugin-app-bar__icon" aria-hidden="true">{renderPluginAppIcon(app.icon, 16)}</span>
          <div className="plugin-app-bar__meta">
            <div className="plugin-app-bar__title">
              <span>{app.title}</span>
              <span className="plugin-app-bar__badge"><ShieldCheck size={11} />{app.badge || "Sandboxed"}</span>
              {allowReactive && isPlaying && (
                <span className="plugin-app-bar__live" title="Synced to live playback energy">
                  <span className="plugin-live-dot" aria-hidden="true" />Live Audio
                </span>
              )}
            </div>
            {app.subtitle && <div className="plugin-app-bar__sub">{app.subtitle}</div>}
          </div>
        </div>
        <div className="plugin-app-bar__right">
          <button type="button" className="pill-btn pill-btn--sm" onClick={() => setReloadSeq((n) => n + 1)} title="Reload plugin stage">
            <RefreshCw size={13} /><span>Reload</span>
          </button>
          <button type="button" className="icon-circle icon-circle--sm" onClick={handleCloseSelf} aria-label={`Close ${app.title}`} title="Close stage (frees memory)">
            <X size={14} />
          </button>
        </div>
      </header>
      <div className="plugin-app-frame-wrap">
        {bootError ? (
          <div className="empty-capsule plugin-app-fallback">
            <div className="empty-capsule__title">Could not start plugin stage</div>
            <div className="empty-capsule__hint">{bootError}</div>
          </div>
        ) : !iframeSrc ? (
          <div className="plugin-app-loading">Starting sandboxed plugin stage…</div>
        ) : (
          <>
            {!stageReady && <div className="plugin-app-skeleton" aria-hidden="true" />}
            <iframe
              key={`${app.pluginId}:${app.id}:${reloadSeq}`}
              ref={iframeRef}
              src={iframeSrc}
              title={app.title}
              className={`plugin-app-frame ${stageReady ? "plugin-app-frame--ready" : ""}`}
              onLoad={() => {
                postToPlugin({ kind: "host-hello" });
                if (stageRevealTimerRef.current !== null) window.clearTimeout(stageRevealTimerRef.current);
                stageRevealTimerRef.current = window.setTimeout(() => {
                  stageRevealTimerRef.current = null;
                  setStageReady(true);
                }, 600);
              }}
              sandbox={allowEmbed ? "allow-scripts allow-same-origin allow-forms allow-presentation" : "allow-scripts allow-forms"}
              allow={allowEmbed ? "autoplay; encrypted-media; picture-in-picture; fullscreen" : undefined}
              allowFullScreen={allowEmbed}
              referrerPolicy="strict-origin-when-cross-origin"
            />
          </>
        )}
      </div>
    </div>
  );
});

export interface PluginStagePoolProps {
  apps: RegisteredPluginApp[];
  activeAppKey: string | null;
  mountedKeys: string[];
  isPluginAppView: boolean;
  proxyBase: string;
  themeKey: string;
  audio: AudioEngine;
  isPlaying: boolean;
  currentTrack: Track | null;
  onPauseMusic: () => void;
  onPlayYouTubeVideoAudio: (video: { videoId: string; title: string; artist: string; durationMs: number; artworkUrl: string }) => void;
  onToast: (msg: string) => void;
  onBackToPlugins: () => void;
  onCloseStage: (key: string) => void;
}

export const PluginStagePool = memo(function PluginStagePool({
  apps, activeAppKey, mountedKeys, isPluginAppView, proxyBase, themeKey, audio,
  isPlaying, currentTrack, onPauseMusic, onPlayYouTubeVideoAudio, onToast, onBackToPlugins, onCloseStage,
}: PluginStagePoolProps) {
  const appByKey = useMemo(() => new Map(apps.map((a) => [`${a.pluginId}:${a.id}`, a])), [apps]);
  const liveEntries = useMemo(
    () => mountedKeys.map((k) => ({ key: k, app: appByKey.get(k) })).filter((x): x is { key: string; app: RegisteredPluginApp } => Boolean(x.app)),
    [mountedKeys, appByKey],
  );
  if (!liveEntries.length) return null;

  return (
    <div
      className="plugin-stage-pool"
      style={{ display: isPluginAppView && activeAppKey && appByKey.has(activeAppKey) ? "flex" : "none" }}
    >
      {liveEntries.map(({ key, app }) => (
        <SinglePluginStage
          key={key}
          stageKey={key}
          app={app}
          visible={isPluginAppView && activeAppKey === key}
          proxyBase={proxyBase}
          themeKey={themeKey}
          audio={audio}
          isPlaying={isPlaying}
          currentTrack={currentTrack}
          onPauseMusic={onPauseMusic}
          onPlayYouTubeVideoAudio={onPlayYouTubeVideoAudio}
          onToast={onToast}
          onBackToPlugins={onBackToPlugins}
          onCloseStage={onCloseStage}
        />
      ))}
    </div>
  );
});
