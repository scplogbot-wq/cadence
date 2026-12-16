import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AudioEngine } from "../audio/AudioEngine";
import type { Track } from "../api/bridge";
import type { RegisteredPluginWidget } from "../plugins/PluginHost";
import type { PluginWidgetSlotKind } from "../plugins/types";

const WIDGET_THEME_VARS = [
  "--accent", "--accent-ink", "--accent-soft", "--bg", "--bg-elevated",
  "--surface", "--surface-raised", "--surface-interactive", "--ink", "--ink-muted", "--border-soft",
];

function collectWidgetTheme(): Record<string, string> {
  const cs = getComputedStyle(document.documentElement), out: Record<string, string> = {};
  for (const v of WIDGET_THEME_VARS) { const val = cs.getPropertyValue(v).trim(); if (val) out[v] = val; }
  out["--polarity"] = document.documentElement.dataset.polarity || "dark";
  return out;
}

const SLOT_BOUNDS: Record<PluginWidgetSlotKind, { maxW: number; maxH: number }> = {
  titlebar: { maxW: 176, maxH: 30 },
  sidebar: { maxW: 206, maxH: 132 },
  transport: { maxW: 164, maxH: 40 },
  "stage-overlay": { maxW: 280, maxH: 120 },
};

interface SingleWidgetFrameProps {
  widget: RegisteredPluginWidget;
  proxyBase: string;
  themeKey: string;
  audio: AudioEngine;
  isPlaying: boolean;
  currentTrack: Track | null;
  occluded: boolean;
}

const SingleWidgetFrame = memo(function SingleWidgetFrame({
  widget, proxyBase, themeKey, audio, isPlaying, currentTrack, occluded,
}: SingleWidgetFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const bounds = SLOT_BOUNDS[widget.slot];
  const [dims, setDims] = useState({
    w: Math.max(36, Math.min(bounds.maxW, widget.widthPx || 120)),
    h: Math.max(20, Math.min(bounds.maxH, widget.heightPx || 32)),
  });
  const dimsRef = useRef(dims);
  dimsRef.current = dims;

  const sessionToken = useMemo(() => {
    const b = new Uint8Array(16); crypto.getRandomValues(b);
    return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  }, [widget.key]);

  const iframeOrigin = useMemo(() => {
    if (!proxyBase) return "";
    try {
      const u = new URL(proxyBase);
      return u.protocol === "http:" && u.hostname === "127.0.0.1" ? u.origin : "";
    } catch { return ""; }
  }, [proxyBase]);

  const iframeSrc = useMemo(() => {
    if (!proxyBase || !iframeOrigin) return "";
    const hostOrigin = typeof window !== "undefined" ? window.location.origin : "";
    const hostPart = hostOrigin ? `&hostOrigin=${encodeURIComponent(hostOrigin)}` : "";
    return `${proxyBase.replace(/\/+$/, "")}/plugin-app/${encodeURIComponent(widget.pluginId)}/${widget.entryHtml.replace(/^\/+/, "")}?token=${encodeURIComponent(sessionToken)}${hostPart}`;
  }, [proxyBase, iframeOrigin, widget.pluginId, widget.entryHtml, sessionToken]);

  const allowReactive = widget.approvedPermissions.includes("audio:reactive");
  const trackMeta = useMemo(
    () => ({ title: currentTrack?.title || "", artist: currentTrack?.artist || "", album: currentTrack?.album || "" }),
    [currentTrack?.id, currentTrack?.title, currentTrack?.artist, currentTrack?.album],
  );
  const latest = useRef({ isPlaying, trackMeta, occluded });
  latest.current = { isPlaying, trackMeta, occluded };

  const post = useCallback((payload: Record<string, unknown>) => {
    const win = iframeRef.current?.contentWindow;
    if (win && iframeOrigin) win.postMessage({ source: "cadence-host", token: sessionToken, ...payload }, "*");
  }, [iframeOrigin, sessionToken]);

  useEffect(() => {
    const t = window.setTimeout(() => post({ kind: "theme", theme: collectWidgetTheme() }), 24);
    return () => window.clearTimeout(t);
  }, [themeKey, post]);

  useEffect(() => {
    const syncVisibility = () => {
      post({ kind: "visibility", visible: !document.hidden && !latest.current.occluded });
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => document.removeEventListener("visibilitychange", syncVisibility);
  }, [occluded, post]);

  useEffect(() => {
    if (!allowReactive || occluded) return;
    const push = () => {
      if (document.hidden || latest.current.occluded) return;
      const { isPlaying: playing, trackMeta: meta } = latest.current;
      const s = playing ? audio.getLastAudioFrame() : null;
      post({
        kind: "audio-energy",
        frame: { playing, ...meta, bass: s?.bass ?? 0, mid: s?.mid ?? 0, treble: s?.treble ?? 0, beatPulse: s?.beatPulse ?? 0 },
      });
    };
    push();
    if (!isPlaying) return;
    const id = window.setInterval(push, 66);
    return () => window.clearInterval(id);
  }, [allowReactive, occluded, audio, isPlaying, trackMeta, post]);

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const d = ev.data as { source?: string; token?: string; kind?: string; width?: number; height?: number };
      if (!iframeOrigin || ev.origin !== "null" || !d || d.source !== "cadence-plugin-app" || d.token !== sessionToken) return;
      if (!iframeRef.current?.contentWindow || ev.source !== iframeRef.current.contentWindow) return;
      if (d.kind === "ready") {
        const gatedAudio = allowReactive
          ? { playing: latest.current.isPlaying, ...latest.current.trackMeta }
          : { playing: false, title: "", artist: "", album: "" };
        post({
          kind: "ready-ack",
          theme: collectWidgetTheme(),
          visible: !document.hidden && !latest.current.occluded,
          audio: { ...gatedAudio, bass: 0, mid: 0, treble: 0, beatPulse: 0 },
        });
      } else if (d.kind === "widget-resize") {
        const nw = Math.max(36, Math.min(bounds.maxW, Math.round(Number(d.width) || dimsRef.current.w)));
        const nh = Math.max(20, Math.min(bounds.maxH, Math.round(Number(d.height) || dimsRef.current.h)));
        if (nw !== dimsRef.current.w || nh !== dimsRef.current.h) {
          setDims({ w: nw, h: nh });
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [iframeOrigin, sessionToken, bounds.maxW, bounds.maxH, allowReactive, post]);

  if (!iframeSrc) return null;

  return (
    <div className={`plugin-widget-shell plugin-widget-shell--${widget.slot}`} style={{ width: dims.w, height: dims.h }} title={`${widget.title} (${widget.pluginName})`}>
      <iframe
        ref={iframeRef}
        src={iframeSrc}
        title={widget.title}
        className="plugin-widget-frame"
        onLoad={() => post({ kind: "host-hello" })}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
      />
    </div>
  );
});

export interface PluginWidgetSlotProps {
  slot: PluginWidgetSlotKind;
  widgets: RegisteredPluginWidget[];
  safeMode: boolean;
  proxyBase: string;
  themeKey: string;
  audio: AudioEngine;
  isPlaying: boolean;
  currentTrack: Track | null;
  occluded?: boolean;
}

export const PluginWidgetSlot = memo(function PluginWidgetSlot({
  slot, widgets, safeMode, proxyBase, themeKey, audio, isPlaying, currentTrack, occluded = false,
}: PluginWidgetSlotProps) {
  const slotWidgets = useMemo(
    () => (safeMode || !proxyBase ? [] : widgets.filter((w) => w.active && w.slot === slot).slice(0, 2)),
    [widgets, safeMode, proxyBase, slot],
  );
  if (!slotWidgets.length) return null;

  return (
    <div className={`plugin-widget-slot plugin-widget-slot--${slot}`} aria-label={`${slot} plugin widgets`}>
      {slotWidgets.map((w) => (
        <SingleWidgetFrame
          key={w.key}
          widget={w}
          proxyBase={proxyBase}
          themeKey={themeKey}
          audio={audio}
          isPlaying={isPlaying}
          currentTrack={currentTrack}
          occluded={occluded}
        />
      ))}
    </div>
  );
});
