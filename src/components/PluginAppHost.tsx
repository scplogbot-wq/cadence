import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, RefreshCw, ShieldCheck, X } from "lucide-react";
import type { AudioEngine } from "../audio/AudioEngine";
import { getAccountStatus, type Track } from "../api/bridge";
import { renderPluginAppIcon } from "../plugins/icons";
import { pluginHost, type RegisteredPluginApp } from "../plugins/PluginHost";
import type { PluginHttpRequest, UserUiCustomizationState } from "../plugins/types";
import { sanitizeSafeImageUrl, sanitizeSingleLine } from "../utils/sanitize";

const MAX_WP_BYTES = 192 * 1024, MAX_CSS_CHARS = 64 * 1024;
const SAFE_WP_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
const EMPTY_TRACK = { playing: false, title: "", artist: "", album: "", artworkUrl: "" };
const utf8 = new TextEncoder();
const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const SYNCED_VARS = ["--accent", "--accent-ink", "--accent-soft", "--bg", "--bg-elevated", "--bg-0", "--bg-1", "--surface", "--surface-raised", "--surface-interactive", "--ink", "--ink-muted", "--border-soft", "--r-card", "--r-panel", "--r-row", "--font-ui", "--font-mono"];

function sanitizeUiOverridePatch(raw: unknown): Partial<UserUiCustomizationState> {
  if (!isRec(raw)) return {};
  const s = raw as Partial<UserUiCustomizationState>, out: Partial<UserUiCustomizationState> = {};
  if (isRec(s.layout)) out.layout = s.layout;
  if (isRec(s.typography)) out.typography = s.typography;
  if (isRec(s.tokens)) out.tokens = s.tokens;
  if (isRec(s.surface)) {
    const sf = { ...s.surface };
    if ("wallpaperDataUrl" in sf) {
      const wp = sf.wallpaperDataUrl;
      if (!wp) sf.wallpaperDataUrl = undefined;
      else if (typeof wp !== "string") throw new Error("Invalid wallpaper image data URL.");
      else {
        const t = wp.trim();
        if (utf8.encode(t).byteLength > MAX_WP_BYTES) throw new Error("Wallpaper image exceeds the 192 KiB limit.");
        if (!SAFE_WP_RE.test(t)) throw new Error("Wallpaper image must be a PNG, JPEG, WebP, or GIF base64 data URL.");
        sf.wallpaperDataUrl = t;
      }
    }
    out.surface = sf;
  }
  if (typeof s.customCss === "string") out.customCss = s.customCss.slice(0, MAX_CSS_CHARS);
  return out;
}

function collectThemeTokens(): Record<string, string> {
  const cs = getComputedStyle(document.documentElement), out: Record<string, string> = {};
  for (const v of SYNCED_VARS) { const val = cs.getPropertyValue(v).trim(); if (val) out[v] = val; }
  if (out["--bg"] && !out["--bg-0"]) out["--bg-0"] = out["--bg"];
  if (out["--bg-elevated"] && !out["--bg-1"]) out["--bg-1"] = out["--bg-elevated"];
  out["--polarity"] = document.documentElement.dataset.polarity || "dark";
  return out;
}

const buildTrackMeta = (tr: Track | null, proxyBase: string) => {
  const rawArt = tr?.artworkUrl ? sanitizeSafeImageUrl(tr.artworkUrl) : "";
  return { title: tr?.title || "", artist: tr?.artist || "", album: tr?.album || "", artworkUrl: rawArt && proxyBase ? `${proxyBase.replace(/\/+$/, "")}/artwork?url=${encodeURIComponent(rawArt)}` : "" };
};

interface SinglePluginStageProps {
  stageKey: string; app: RegisteredPluginApp; visible: boolean; proxyBase: string; themeKey: string; audio: AudioEngine;
  isPlaying: boolean; currentTrack: Track | null; onPauseMusic: () => void;
  onPlayYouTubeVideoAudio: (v: { videoId: string; title: string; artist: string; durationMs: number; artworkUrl: string }) => void;
  onToast: (m: string) => void; onBackToPlugins: () => void; onCloseStage: (k: string) => void;
}

const SinglePluginStage = memo(function SinglePluginStage({
  stageKey, app, visible, proxyBase, themeKey, audio, isPlaying, currentTrack,
  onPauseMusic, onPlayYouTubeVideoAudio, onToast, onBackToPlugins, onCloseStage,
}: SinglePluginStageProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const revealRef = useRef<number | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [resolvedProxy, setResolvedProxy] = useState(proxyBase);
  const [bootError, setBootError] = useState<string | null>(null);
  const [stageReady, setStageReady] = useState(false);

  const trackMeta = useMemo(() => buildTrackMeta(currentTrack, resolvedProxy), [currentTrack?.id, currentTrack?.title, currentTrack?.artist, currentTrack?.album, currentTrack?.artworkUrl, resolvedProxy]);
  const handleClose = useCallback(() => onCloseStage(stageKey), [onCloseStage, stageKey]);
  const latest = useRef({ visible, isPlaying, trackMeta, onPauseMusic, onPlayYouTubeVideoAudio, onToast });
  latest.current = { visible, isPlaying, trackMeta, onPauseMusic, onPlayYouTubeVideoAudio, onToast };

  useEffect(() => {
    if (proxyBase) { setResolvedProxy(proxyBase); setBootError(null); return; }
    let cancelled = false;
    void pluginHost.ensureProxyBase().then((b) => { if (!cancelled) { if (b) { setResolvedProxy(b); setBootError(null); } else setBootError("Local plugin proxy did not return a valid base URL."); } })
      .catch((e) => { if (!cancelled) setBootError(e instanceof Error ? e.message : String(e)); });
    return () => { cancelled = true; };
  }, [proxyBase]);

  const token = useMemo(() => Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => x.toString(16).padStart(2, "0")).join(""), [app.pluginId, app.id, reloadSeq]);
  const perms = useMemo(() => new Set(app.approvedPermissions), [app.approvedPermissions]);
  const allowEmbed = perms.has("ui:embed-video"), allowReactive = perms.has("audio:reactive"), allowControl = perms.has("audio:control"), allowStorage = perms.has("storage"), allowNetwork = perms.has("network"), allowUi = perms.has("ui:customize");

  const iframeOrigin = useMemo(() => {
    if (!resolvedProxy) return "";
    try { const u = new URL(resolvedProxy); return u.protocol === "http:" && u.hostname === "127.0.0.1" ? u.origin : ""; } catch { return ""; }
  }, [resolvedProxy]);

  const iframeSrc = useMemo(() => {
    if (!resolvedProxy || !iframeOrigin) return "";
    const host = typeof window !== "undefined" && window.location.origin ? `&hostOrigin=${encodeURIComponent(window.location.origin)}` : "";
    return `${resolvedProxy.replace(/\/+$/, "")}/plugin-app/${encodeURIComponent(app.pluginId)}/${app.entryHtml.replace(/^\/+/, "")}?token=${encodeURIComponent(token)}${host}`;
  }, [resolvedProxy, iframeOrigin, app.pluginId, app.entryHtml, token]);

  const postToPlugin = useCallback((p: Record<string, unknown>) => {
    const win = iframeRef.current?.contentWindow;
    if (win && iframeOrigin) win.postMessage({ source: "cadence-host", token, ...p }, allowEmbed ? iframeOrigin : "*");
  }, [token, iframeOrigin, allowEmbed]);

  useEffect(() => { setStageReady(false); return () => { if (revealRef.current !== null) { window.clearTimeout(revealRef.current); revealRef.current = null; } }; }, [iframeSrc]);
  useEffect(() => { if (!visible) return; const t = window.setTimeout(() => postToPlugin({ kind: "theme", theme: collectThemeTokens() }), 24); return () => window.clearTimeout(t); }, [themeKey, visible, postToPlugin]);
  useEffect(() => { postToPlugin({ kind: "visibility", visible }); }, [visible, postToPlugin]);
  useEffect(() => { if (visible && (allowReactive || allowControl)) postToPlugin({ kind: "track", track: { playing: isPlaying, ...trackMeta } }); }, [visible, allowReactive, allowControl, trackMeta, isPlaying, postToPlugin]);

  useEffect(() => {
    if (!allowReactive || !visible) return;
    const push = () => {
      const { isPlaying: pl, trackMeta: meta } = latest.current, s = pl ? audio.getLastAudioFrame() : null;
      postToPlugin({ kind: "audio-energy", frame: { playing: pl, ...meta, bass: s?.bass ?? 0, mid: s?.mid ?? 0, treble: s?.treble ?? 0, beatPulse: s?.beatPulse ?? 0 } });
    };
    push();
    if (!isPlaying) return;
    const id = window.setInterval(push, 66);
    return () => window.clearInterval(id);
  }, [allowReactive, visible, audio, isPlaying, trackMeta, postToPlugin]);

  useEffect(() => {
    const expectedOrigin = allowEmbed ? iframeOrigin : "null";
    const onMessage = (ev: MessageEvent) => {
      const d = ev.data as { source?: string; token?: string; kind?: string; id?: number; method?: string; params?: Record<string, unknown>; message?: string };
      if (!iframeOrigin || ev.origin !== expectedOrigin || !d || d.source !== "cadence-plugin-app" || d.token !== token || ev.source !== iframeRef.current?.contentWindow) return;
      if (d.kind === "ready") {
        if (revealRef.current !== null) { window.clearTimeout(revealRef.current); revealRef.current = null; }
        setStageReady(true);
        const ti = { playing: latest.current.isPlaying, ...latest.current.trackMeta };
        postToPlugin({ kind: "ready-ack", theme: collectThemeTokens(), proxyBase: allowEmbed ? resolvedProxy : "", visible: latest.current.visible, track: allowReactive || allowControl ? ti : EMPTY_TRACK, audio: { ...(allowReactive ? ti : EMPTY_TRACK), bass: 0, mid: 0, treble: 0, beatPulse: 0 } });
        return;
      }
      if (d.kind === "toast" && typeof d.message === "string" && d.message.trim()) { latest.current.onToast(d.message.trim().slice(0, 140)); return; }
      if (d.kind !== "rpc" || typeof d.id !== "number") return;
      const reply = (result: unknown, error?: string) => postToPlugin({ kind: "rpc-reply", id: d.id, result, error });
      const need = (ok: boolean, perm: string) => { if (!ok) throw new Error(`Plugin lacks '${perm}' permission.`); };
      void (async () => {
        try {
          const m = d.method || "", p = d.params || {};
          if (m === "storage.get") { need(allowStorage, "storage"); reply(await pluginHost.storageGet(app.pluginId)); }
          else if (m === "storage.set") { need(allowStorage, "storage"); await pluginHost.storageSet(app.pluginId, p.data ?? {}); reply({ ok: true }); }
          else if (m === "http.fetch") { need(allowNetwork, "network"); reply(await pluginHost.httpFetch(app.pluginId, p as unknown as PluginHttpRequest)); }
          else if (m === "account.getPublicIdentity") { const st = await getAccountStatus().catch(() => null); reply({ signedIn: Boolean(st?.signedIn), handle: st?.signedIn && st?.username ? st.username : null }); }
          else if (m === "audio.getState") reply(allowReactive || allowControl ? { playing: latest.current.isPlaying, ...latest.current.trackMeta } : EMPTY_TRACK);
          else if (m === "audio.pause") { need(allowControl, "audio:control"); latest.current.onPauseMusic(); reply({ ok: true }); }
          else if (m === "audio.playYouTubeTrack") {
            need(allowControl, "audio:control");
            const videoId = String(p.videoId || "").trim();
            if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) throw new Error("Invalid YouTube video ID.");
            latest.current.onPlayYouTubeVideoAudio({ videoId, title: sanitizeSingleLine(String(p.title || "YouTube Audio"), 240) || "YouTube Audio", artist: sanitizeSingleLine(String(p.artist || "YouTube"), 240) || "YouTube", durationMs: Number.isFinite(Number(p.durationMs)) && Number(p.durationMs) >= 0 ? Math.round(Number(p.durationMs)) : 0, artworkUrl: sanitizeSafeImageUrl(String(p.artworkUrl || "")) || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` });
            reply({ ok: true });
          } else if (m === "ui.getState") {
            need(allowUi, "ui:customize"); const snap = pluginHost.getSnapshot();
            reply({ safeMode: snap.safeMode, userUiOverrides: snap.userUiOverrides, uiSkins: snap.uiSkins.map(({ key, id, name, pluginId, pluginName, description, active }) => ({ key, id, name, pluginId, pluginName, description, active })), widgets: snap.widgets.map(({ key, id, title, slot, pluginName, active }) => ({ key, id, title, slot, pluginName, active })) });
          } else if (m === "ui.applyOverrides") { need(allowUi, "ui:customize"); pluginHost.updateUserUiOverrides(sanitizeUiOverridePatch(p.patch)); reply({ ok: true, userUiOverrides: pluginHost.getSnapshot().userUiOverrides }); }
          else if (m === "ui.resetOverrides") { need(allowUi, "ui:customize"); pluginHost.resetUserUiOverrides(); reply({ ok: true, userUiOverrides: pluginHost.getSnapshot().userUiOverrides }); }
          else if (m === "ui.setSkinActive") { need(allowUi, "ui:customize"); pluginHost.setSkinActive(String(p.skinKey || ""), Boolean(p.enabled)); reply({ ok: true }); }
          else if (m === "ui.setSafeMode") { need(allowUi, "ui:customize"); pluginHost.setSafeMode(Boolean(p.enabled)); reply({ ok: true }); }
          else if (m === "ui.exportSkin") {
            need(allowUi, "ui:customize"); const pl = (isRec(p.payload) ? p.payload : {}) as { manifestJson?: string; cssText?: string; suggestedName?: string };
            reply({ savedPath: await pluginHost.exportSkinPackage(String(pl.manifestJson || ""), String(pl.cssText || ""), pl.suggestedName ? String(pl.suggestedName) : undefined) });
          } else throw new Error(`Unsupported plugin RPC method: ${m}`);
        } catch (e) { reply(null, e instanceof Error ? e.message : String(e)); }
      })();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [token, iframeOrigin, allowEmbed, resolvedProxy, app.pluginId, allowStorage, allowNetwork, allowControl, allowReactive, allowUi, postToPlugin]);

  return (
    <div className="plugin-app-stage" style={{ display: visible ? "flex" : "none" }} aria-hidden={!visible}>
      <header className="plugin-app-bar glass-raised">
        <div className="plugin-app-bar__left">
          <button type="button" className="pill-btn pill-btn--sm" onClick={onBackToPlugins}><ArrowLeft size={14} /><span>Plugins</span></button>
          <span className="plugin-app-bar__icon" aria-hidden="true">{renderPluginAppIcon(app.icon, 16)}</span>
          <div className="plugin-app-bar__meta">
            <div className="plugin-app-bar__title">
              <span>{app.title}</span><span className="plugin-app-bar__badge"><ShieldCheck size={11} />{app.badge || "Sandboxed"}</span>
              {allowReactive && isPlaying && <span className="plugin-app-bar__live" title="Synced to live playback energy"><span className="plugin-live-dot" aria-hidden="true" />Live Audio</span>}
            </div>
            {app.subtitle && <div className="plugin-app-bar__sub">{app.subtitle}</div>}
          </div>
        </div>
        <div className="plugin-app-bar__right">
          <button type="button" className="pill-btn pill-btn--sm" onClick={() => setReloadSeq((n) => n + 1)} title="Reload plugin stage"><RefreshCw size={13} /><span>Reload</span></button>
          <button type="button" className="icon-circle icon-circle--sm" onClick={handleClose} aria-label={`Close ${app.title}`} title="Close stage (frees memory)"><X size={14} /></button>
        </div>
      </header>
      <div className="plugin-app-frame-wrap">
        {bootError ? <div className="empty-capsule plugin-app-fallback"><div className="empty-capsule__title">Could not start plugin stage</div><div className="empty-capsule__hint">{bootError}</div></div>
          : !iframeSrc ? <div className="plugin-app-loading">Starting sandboxed plugin stage…</div>
          : (<>
            {!stageReady && <div className="plugin-app-skeleton" aria-hidden="true" />}
            <iframe key={`${app.pluginId}:${app.id}:${reloadSeq}`} ref={iframeRef} src={iframeSrc} title={app.title} className={`plugin-app-frame ${stageReady ? "plugin-app-frame--ready" : ""}`}
              onLoad={() => { postToPlugin({ kind: "host-hello" }); if (revealRef.current !== null) window.clearTimeout(revealRef.current); revealRef.current = window.setTimeout(() => { revealRef.current = null; setStageReady(true); }, 600); }}
              sandbox={allowEmbed ? "allow-scripts allow-same-origin allow-forms allow-presentation" : "allow-scripts allow-forms"}
              allow={allowEmbed ? "autoplay; encrypted-media; picture-in-picture; fullscreen" : undefined} allowFullScreen={allowEmbed} referrerPolicy="strict-origin-when-cross-origin" />
          </>)}
      </div>
    </div>
  );
});

export interface PluginStagePoolProps {
  apps: RegisteredPluginApp[]; activeAppKey: string | null; mountedKeys: string[]; isPluginAppView: boolean; proxyBase: string;
  themeKey: string; audio: AudioEngine; isPlaying: boolean; currentTrack: Track | null; onPauseMusic: () => void;
  onPlayYouTubeVideoAudio: (v: { videoId: string; title: string; artist: string; durationMs: number; artworkUrl: string }) => void;
  onToast: (m: string) => void; onBackToPlugins: () => void; onCloseStage: (k: string) => void;
}

export const PluginStagePool = memo(function PluginStagePool(props: PluginStagePoolProps) {
  const { apps, activeAppKey, mountedKeys, isPluginAppView, ...rest } = props;
  const byKey = useMemo(() => new Map(apps.map((a) => [`${a.pluginId}:${a.id}`, a])), [apps]);
  const live = useMemo(() => mountedKeys.map((k) => ({ key: k, app: byKey.get(k) })).filter((x): x is { key: string; app: RegisteredPluginApp } => Boolean(x.app)), [mountedKeys, byKey]);
  if (!live.length) return null;
  return (
    <div className="plugin-stage-pool" style={{ display: isPluginAppView && activeAppKey && byKey.has(activeAppKey) ? "flex" : "none" }}>
      {live.map(({ key, app }) => <SinglePluginStage key={key} stageKey={key} app={app} visible={isPluginAppView && activeAppKey === key} {...rest} />)}
    </div>
  );
});
