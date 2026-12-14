import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, RefreshCw, ShieldCheck } from "lucide-react";
import type { AudioEngine } from "../audio/AudioEngine";
import type { Track } from "../api/bridge";
import { renderPluginAppIcon } from "../plugins/icons";
import { pluginHost, type RegisteredPluginApp } from "../plugins/PluginHost";
import type { PluginHttpRequest } from "../plugins/types";
import { sanitizeSafeImageUrl, sanitizeSingleLine } from "../utils/sanitize";

const SYNCED_VARS = [
  "--accent", "--accent-ink", "--accent-soft", "--bg", "--bg-elevated", "--bg-0", "--bg-1",
  "--surface", "--surface-raised", "--surface-interactive", "--ink", "--ink-muted", "--border-soft",
];
function collectThemeTokens(): Record<string, string> {
  const cs = getComputedStyle(document.documentElement), out: Record<string, string> = {};
  for (const v of SYNCED_VARS) { const val = cs.getPropertyValue(v).trim(); if (val) out[v] = val; }
  if (out["--bg"] && !out["--bg-0"]) out["--bg-0"] = out["--bg"];
  if (out["--bg-elevated"] && !out["--bg-1"]) out["--bg-1"] = out["--bg-elevated"];
  out["--polarity"] = document.documentElement.dataset.polarity || "dark";
  return out;
}

interface PluginAppHostProps {
  app: RegisteredPluginApp; proxyBase: string; themeKey: string; audio: AudioEngine;
  isPlaying: boolean; currentTrack: Track | null; onPauseMusic: () => void;
  onPlayYouTubeVideoAudio: (video: { videoId: string; title: string; artist: string; durationMs: number; artworkUrl: string }) => void;
  onToast: (msg: string) => void; onBackToPlugins: () => void;
}

export const PluginAppHost = memo(function PluginAppHost({
  app, proxyBase, themeKey, audio, isPlaying, currentTrack,
  onPauseMusic, onPlayYouTubeVideoAudio, onToast, onBackToPlugins,
}: PluginAppHostProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [resolvedProxy, setResolvedProxy] = useState(proxyBase);
  const [bootError, setBootError] = useState<string | null>(null);
  const latest = useRef({ isPlaying, currentTrack, onPauseMusic, onPlayYouTubeVideoAudio, onToast });
  latest.current = { isPlaying, currentTrack, onPauseMusic, onPlayYouTubeVideoAudio, onToast };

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

  const perms = new Set(app.approvedPermissions);
  const allowEmbed = perms.has("ui:embed-video"), allowReactive = perms.has("audio:reactive");
  const allowControl = perms.has("audio:control"), allowStorage = perms.has("storage"), allowNetwork = perms.has("network");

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

  useEffect(() => {
    const t = window.setTimeout(() => postToPlugin({ kind: "theme", theme: collectThemeTokens() }), 40);
    return () => window.clearTimeout(t);
  }, [themeKey, postToPlugin]);

  useEffect(() => {
    if (!allowReactive) return;
    const push = () => {
      const { isPlaying: playing, currentTrack: tr } = latest.current;
      const s = playing ? audio.sampleAudioFrame(1 / 15) : null;
      postToPlugin({
        kind: "audio-energy",
        frame: { playing, title: tr?.title || "", artist: tr?.artist || "", album: tr?.album || "", bass: s?.bass ?? 0, mid: s?.mid ?? 0, treble: s?.treble ?? 0, beatPulse: s?.beatPulse ?? 0 },
      });
    };
    push();
    if (!isPlaying) return;
    const id = window.setInterval(push, 66);
    return () => window.clearInterval(id);
  }, [allowReactive, audio, isPlaying, currentTrack?.id, postToPlugin]);

  useEffect(() => {
    const expectedOrigin = allowEmbed ? iframeOrigin : "null";
    const onMessage = (ev: MessageEvent) => {
      const d = ev.data as { source?: string; token?: string; kind?: string; id?: number; method?: string; params?: Record<string, unknown>; message?: string };
      if (!iframeOrigin || ev.origin !== expectedOrigin || !d || d.source !== "cadence-plugin-app" || d.token !== sessionToken) return;
      if (!iframeRef.current?.contentWindow || ev.source !== iframeRef.current.contentWindow) return;
      if (d.kind === "ready") {
        const tr = latest.current.currentTrack;
        postToPlugin({
          kind: "ready-ack",
          theme: collectThemeTokens(),
          proxyBase: allowEmbed ? resolvedProxy : "",
          audio: { playing: latest.current.isPlaying, title: tr?.title || "", artist: tr?.artist || "", album: tr?.album || "", bass: 0, mid: 0, treble: 0, beatPulse: 0 },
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
          if (m === "storage.get") { if (!allowStorage) throw new Error("Plugin lacks 'storage' permission."); reply(await pluginHost.storageGet(app.pluginId)); }
          else if (m === "storage.set") { if (!allowStorage) throw new Error("Plugin lacks 'storage' permission."); await pluginHost.storageSet(app.pluginId, p.data ?? {}); reply({ ok: true }); }
          else if (m === "http.fetch") { if (!allowNetwork) throw new Error("Plugin lacks 'network' permission."); reply(await pluginHost.httpFetch(app.pluginId, p as unknown as PluginHttpRequest)); }
          else if (m === "audio.getState") {
            const tr = latest.current.currentTrack;
            reply({ playing: latest.current.isPlaying, title: tr?.title || "", artist: tr?.artist || "", album: tr?.album || "" });
          } else if (m === "audio.pause") { if (!allowControl) throw new Error("Plugin lacks 'audio:control' permission."); latest.current.onPauseMusic(); reply({ ok: true }); }
          else if (m === "audio.playYouTubeTrack") {
            if (!allowControl) throw new Error("Plugin lacks 'audio:control' permission.");
            const videoId = String(p.videoId || "").trim();
            if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) throw new Error("Invalid YouTube video ID.");
            latest.current.onPlayYouTubeVideoAudio({
              videoId,
              title: sanitizeSingleLine(String(p.title || "YouTube Audio"), 240) || "YouTube Audio",
              artist: sanitizeSingleLine(String(p.artist || "YouTube"), 240) || "YouTube",
              durationMs: Math.max(0, Number(p.durationMs) || 0),
              artworkUrl: sanitizeSafeImageUrl(String(p.artworkUrl || "")) || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
            });
            reply({ ok: true });
          } else throw new Error(`Unsupported plugin RPC method: ${m}`);
        } catch (e) { reply(null, e instanceof Error ? e.message : String(e)); }
      })();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [sessionToken, iframeOrigin, allowEmbed, resolvedProxy, app.pluginId, allowStorage, allowNetwork, allowControl, postToPlugin]);

  return (
    <div className="plugin-app-stage">
      <header className="plugin-app-bar glass-raised">
        <div className="plugin-app-bar__left">
          <button type="button" className="pill-btn pill-btn--sm" onClick={onBackToPlugins}><ArrowLeft size={14} /><span>Plugins</span></button>
          <span className="plugin-app-bar__icon" aria-hidden="true">{renderPluginAppIcon(app.icon, 16)}</span>
          <div className="plugin-app-bar__meta">
            <div className="plugin-app-bar__title">
              <span>{app.title}</span>
              <span className="plugin-app-bar__badge"><ShieldCheck size={11} />{app.badge || "Plugin"}</span>
            </div>
            {app.subtitle && <div className="plugin-app-bar__sub">{app.subtitle}</div>}
          </div>
        </div>
        <div className="plugin-app-bar__right">
          <button type="button" className="pill-btn pill-btn--sm" onClick={() => setReloadSeq((n) => n + 1)} title="Reload plugin app">
            <RefreshCw size={13} /><span>Reload</span>
          </button>
        </div>
      </header>
      <div className="plugin-app-frame-wrap">
        {bootError ? (
          <div className="empty-capsule plugin-app-fallback">
            <div className="empty-capsule__title">Could not start plugin host</div>
            <div className="empty-capsule__hint">{bootError}</div>
          </div>
        ) : !iframeSrc ? (
          <div className="plugin-app-loading">Starting sandboxed plugin stage…</div>
        ) : (
          <iframe
            key={`${app.pluginId}:${app.id}:${reloadSeq}`} ref={iframeRef} src={iframeSrc} title={app.title}
            className="plugin-app-frame"
            sandbox={allowEmbed ? "allow-scripts allow-same-origin allow-forms allow-presentation" : "allow-scripts allow-forms"}
            allow={allowEmbed ? "autoplay; encrypted-media; picture-in-picture; fullscreen" : undefined}
            allowFullScreen={allowEmbed} referrerPolicy="strict-origin-when-cross-origin"
          />
        )}
      </div>
    </div>
  );
});
