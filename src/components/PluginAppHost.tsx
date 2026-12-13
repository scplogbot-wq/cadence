import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, RefreshCw, ShieldCheck } from "lucide-react";
import type { AudioEngine } from "../audio/AudioEngine";
import type { Track } from "../api/bridge";
import { renderPluginAppIcon } from "../plugins/icons";
import { pluginHost, type RegisteredPluginApp } from "../plugins/PluginHost";
import type { PluginHttpRequest } from "../plugins/types";
import { sanitizeSafeImageUrl, sanitizeSingleLine } from "../utils/sanitize";

const SYNCED_CSS_VARS = [
  "--accent",
  "--accent-ink",
  "--accent-soft",
  "--bg",
  "--bg-elevated",
  "--bg-0",
  "--bg-1",
  "--surface",
  "--surface-raised",
  "--surface-interactive",
  "--ink",
  "--ink-muted",
  "--border-soft",
];

function collectCadenceThemeTokens(): Record<string, string> {
  const cs = getComputedStyle(document.documentElement);
  const out: Record<string, string> = {};
  for (const v of SYNCED_CSS_VARS) {
    const val = cs.getPropertyValue(v).trim();
    if (val) out[v] = val;
  }
  if (out["--bg"] && !out["--bg-0"]) out["--bg-0"] = out["--bg"];
  if (out["--bg-elevated"] && !out["--bg-1"]) out["--bg-1"] = out["--bg-elevated"];
  out["--polarity"] = document.documentElement.dataset.polarity || "dark";
  return out;
}

interface PluginAppHostProps {
  app: RegisteredPluginApp;
  proxyBase: string;
  themeKey: string;
  audio: AudioEngine;
  isPlaying: boolean;
  currentTrack: Track | null;
  onPauseMusic: () => void;
  onPlayYouTubeVideoAudio: (video: {
    videoId: string;
    title: string;
    artist: string;
    durationMs: number;
    artworkUrl: string;
  }) => void;
  onToast: (msg: string) => void;
  onBackToPlugins: () => void;
}

export const PluginAppHost = memo(function PluginAppHost({
  app,
  proxyBase,
  themeKey,
  audio,
  isPlaying,
  currentTrack,
  onPauseMusic,
  onPlayYouTubeVideoAudio,
  onToast,
  onBackToPlugins,
}: PluginAppHostProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [resolvedProxy, setResolvedProxy] = useState(proxyBase);
  const [bootError, setBootError] = useState<string | null>(null);

  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const currentTrackRef = useRef(currentTrack);
  currentTrackRef.current = currentTrack;
  const onPauseRef = useRef(onPauseMusic);
  onPauseRef.current = onPauseMusic;
  const onPlayYtRef = useRef(onPlayYouTubeVideoAudio);
  onPlayYtRef.current = onPlayYouTubeVideoAudio;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  // Ensure loopback proxy is active even before any song has played
  useEffect(() => {
    if (proxyBase) {
      setResolvedProxy(proxyBase);
      return;
    }
    let cancelled = false;
    void pluginHost
      .ensureProxyBase()
      .then((base) => {
        if (!cancelled && base) setResolvedProxy(base);
      })
      .catch((err) => {
        if (!cancelled) setBootError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [proxyBase]);

  // Unique per-mount nonce authenticates postMessage RPCs between iframe and host
  const sessionToken = useMemo(() => {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }, [app.pluginId, app.id, reloadSeq]);

  const allowEmbedVideo = app.approvedPermissions.includes("ui:embed-video");
  const allowReactive = app.approvedPermissions.includes("audio:reactive");
  const allowAudioControl = app.approvedPermissions.includes("audio:control");
  const allowStorage = app.approvedPermissions.includes("storage");
  const allowNetwork = app.approvedPermissions.includes("network");

  const iframeOrigin = useMemo(() => {
    if (!resolvedProxy) return "";
    try {
      const parsed = new URL(resolvedProxy);
      if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") return "";
      return parsed.origin;
    } catch {
      return "";
    }
  }, [resolvedProxy]);

  const iframeSrc = useMemo(() => {
    if (!resolvedProxy || !iframeOrigin) return "";
    const cleanBase = resolvedProxy.replace(/\/+$/, "");
    const cleanEntry = app.entryHtml.replace(/^\/+/, "");
    const hostOrigin = typeof window !== "undefined" ? window.location.origin : "";
    const hostPart = hostOrigin ? `&hostOrigin=${encodeURIComponent(hostOrigin)}` : "";
    return `${cleanBase}/plugin-app/${encodeURIComponent(app.pluginId)}/${cleanEntry}?token=${encodeURIComponent(sessionToken)}${hostPart}`;
  }, [resolvedProxy, iframeOrigin, app.pluginId, app.entryHtml, sessionToken]);

  const postToPlugin = useCallback(
    (payload: Record<string, unknown>) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || !iframeOrigin) return;
      win.postMessage({ source: "cadence-host", token: sessionToken, ...payload }, iframeOrigin);
    },
    [sessionToken, iframeOrigin],
  );

  // Sync Cadence theme CSS custom properties whenever theme/Chameleon changes
  useEffect(() => {
    const t = window.setTimeout(() => {
      postToPlugin({ kind: "theme", theme: collectCadenceThemeTokens() });
    }, 40);
    return () => window.clearTimeout(t);
  }, [themeKey, postToPlugin]);

  // Throttled live audio energy push (~15Hz) ONLY for audio:reactive plugins while playing
  useEffect(() => {
    if (!allowReactive) return;
    const pushFrame = () => {
      const playing = isPlayingRef.current;
      const track = currentTrackRef.current;
      const sample = playing ? audio.sampleAudioFrame(1 / 15) : null;
      postToPlugin({
        kind: "audio-energy",
        frame: {
          playing,
          title: track?.title || "",
          artist: track?.artist || "",
          album: track?.album || "",
          bass: sample ? sample.bass : 0,
          mid: sample ? sample.mid : 0,
          treble: sample ? sample.treble : 0,
          beatPulse: sample ? sample.beatPulse : 0,
        },
      });
    };
    pushFrame();
    const id = window.setInterval(pushFrame, 66);
    return () => window.clearInterval(id);
  }, [allowReactive, audio, isPlaying, currentTrack?.id, postToPlugin]);

  // Authenticated postMessage RPC handler
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const data = ev.data as {
        source?: string;
        token?: string;
        kind?: string;
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        message?: string;
      };
      if (!iframeOrigin || ev.origin !== iframeOrigin) {
        return;
      }
      if (!data || data.source !== "cadence-plugin-app" || data.token !== sessionToken) {
        return;
      }
      if (!iframeRef.current?.contentWindow || ev.source !== iframeRef.current.contentWindow) {
        return;
      }

      if (data.kind === "ready") {
        const track = currentTrackRef.current;
        postToPlugin({
          kind: "ready-ack",
          theme: collectCadenceThemeTokens(),
          proxyBase: resolvedProxy,
          audio: {
            playing: isPlayingRef.current,
            title: track?.title || "",
            artist: track?.artist || "",
            album: track?.album || "",
            bass: 0,
            mid: 0,
            treble: 0,
            beatPulse: 0,
          },
        });
        return;
      }

      if (data.kind === "toast" && typeof data.message === "string" && data.message.trim()) {
        onToastRef.current(data.message.trim().slice(0, 140));
        return;
      }

      if (data.kind !== "rpc" || typeof data.id !== "number") return;
      const reqId = data.id;
      const reply = (result: unknown, error?: string) =>
        postToPlugin({ kind: "rpc-reply", id: reqId, result, error });

      void (async () => {
        try {
          const method = data.method || "";
          const params = data.params || {};
          if (method === "storage.get") {
            if (!allowStorage) throw new Error("Plugin lacks 'storage' permission.");
            const val = await pluginHost.storageGet(app.pluginId);
            reply(val);
          } else if (method === "storage.set") {
            if (!allowStorage) throw new Error("Plugin lacks 'storage' permission.");
            await pluginHost.storageSet(app.pluginId, params.data ?? {});
            reply({ ok: true });
          } else if (method === "http.fetch") {
            if (!allowNetwork) throw new Error("Plugin lacks 'network' permission.");
            const res = await pluginHost.httpFetch(app.pluginId, params as unknown as PluginHttpRequest);
            reply(res);
          } else if (method === "audio.getState") {
            const track = currentTrackRef.current;
            reply({
              playing: isPlayingRef.current,
              title: track?.title || "",
              artist: track?.artist || "",
              album: track?.album || "",
            });
          } else if (method === "audio.pause") {
            if (!allowAudioControl) throw new Error("Plugin lacks 'audio:control' permission.");
            onPauseRef.current();
            reply({ ok: true });
          } else if (method === "audio.playYouTubeTrack") {
            if (!allowAudioControl) throw new Error("Plugin lacks 'audio:control' permission.");
            const videoId = String(params.videoId || "").trim();
            if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
              throw new Error("Invalid YouTube video ID.");
            }
            const safeArt =
              sanitizeSafeImageUrl(String(params.artworkUrl || "")) ||
              `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
            onPlayYtRef.current({
              videoId,
              title: sanitizeSingleLine(String(params.title || "YouTube Audio"), 240) || "YouTube Audio",
              artist: sanitizeSingleLine(String(params.artist || "YouTube"), 240) || "YouTube",
              durationMs: Math.max(0, Number(params.durationMs) || 0),
              artworkUrl: safeArt,
            });
            reply({ ok: true });
          } else {
            throw new Error(`Unsupported plugin RPC method: ${method}`);
          }
        } catch (err) {
          reply(null, err instanceof Error ? err.message : String(err));
        }
      })();
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [
    sessionToken,
    iframeOrigin,
    resolvedProxy,
    app.pluginId,
    allowStorage,
    allowNetwork,
    allowAudioControl,
    postToPlugin,
  ]);

  const sandboxAttr = allowEmbedVideo
    ? "allow-scripts allow-same-origin allow-forms allow-presentation"
    : "allow-scripts allow-forms";

  return (
    <div className="plugin-app-stage">
      <header className="plugin-app-bar glass-raised">
        <div className="plugin-app-bar__left">
          <button
            type="button"
            className="pill-btn pill-btn--sm"
            onClick={onBackToPlugins}
          >
            <ArrowLeft size={14} />
            <span>Plugins</span>
          </button>
          <span className="plugin-app-bar__icon" aria-hidden="true">
            {renderPluginAppIcon(app.icon, 16)}
          </span>
          <div className="plugin-app-bar__meta">
            <div className="plugin-app-bar__title">
              <span>{app.title}</span>
              <span className="plugin-app-bar__badge">
                <ShieldCheck size={11} />
                {app.badge || "Plugin"}
              </span>
            </div>
            {app.subtitle && <div className="plugin-app-bar__sub">{app.subtitle}</div>}
          </div>
        </div>

        <div className="plugin-app-bar__right">
          <button
            type="button"
            className="pill-btn pill-btn--sm"
            onClick={() => setReloadSeq((n) => n + 1)}
            title="Reload plugin app"
          >
            <RefreshCw size={13} />
            <span>Reload</span>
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
          <div className="plugin-app-loading">
            Starting sandboxed plugin stage…
          </div>
        ) : (
          <iframe
            key={`${app.pluginId}:${app.id}:${reloadSeq}`}
            ref={iframeRef}
            src={iframeSrc}
            title={app.title}
            className="plugin-app-frame"
            sandbox={sandboxAttr}
            allow={
              allowEmbedVideo
                ? "autoplay; encrypted-media; picture-in-picture; fullscreen"
                : undefined
            }
            allowFullScreen={allowEmbedVideo}
            referrerPolicy="strict-origin-when-cross-origin"
          />
        )}
      </div>
    </div>
  );
});
