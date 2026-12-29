import type HlsType from "hls.js";
import { DSP_LIMITS } from "./dspLimits.ts";

export interface AudioAnalysisFrame { bass: number; mid: number; treble: number; energy: number; beatPulse: number; fftActive: boolean; fft: Uint8Array; }
export const EQ_FREQUENCIES = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;
export const EQ_PRESETS: Record<string, number[]> = {
  Flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], "Studio Warm": [2.5, 2.0, 1.0, 0.5, 0, -0.5, 0.5, 1.5, 2.0, 1.5],
  "Deep Bass": [5.5, 4.5, 3.0, 1.2, 0, -0.5, 0.5, 1.5, 2.0, 2.0], "Vocal Air": [-1.5, -1.0, -0.5, 0.5, 2.0, 3.5, 3.5, 2.5, 1.5, 1.0],
  "Late Night": [3.0, 2.0, 0.5, -0.5, -1.0, -0.5, 0.5, 1.5, 2.5, 2.0], Acoustic: [1.5, 2.0, 1.5, 0.5, 0.5, 1.0, 2.0, 2.5, 3.0, 2.0],
};
export type DspMode = "web-audio" | "embed-unavailable" | "passthrough-hls" | "error";
export interface PluginDspFilterSpec { type: BiquadFilterType; frequency: number; Q?: number; gain?: number; }
export interface AudioStateSnapshot { playing: boolean; buffering: boolean; currentTime: number; duration: number; error: string | null; dspMode: DspMode; dspNote: string; effectivePreampDb: number; }

export const dbToLinear = (db: number) => (Number.isFinite(db) ? Math.pow(10, Math.max(-120, Math.min(40, db)) / 20) : 1);
export function computePreampGainDb(eqEnabled: boolean, bands: number[], preampDb: number, autoHeadroom: boolean): number {
  const manual = Number.isFinite(preampDb) ? Math.max(-12, Math.min(6, preampDb)) : 0;
  let maxBoost = 0;
  if (eqEnabled && autoHeadroom) for (const v of bands) if (Number.isFinite(v) && v > maxBoost) maxBoost = v;
  return Math.max(-18, Math.min(6, Math.round((manual + (maxBoost > 0.05 ? -Math.min(12, maxBoost * 0.75) : 0)) * 10) / 10));
}

const PLAY_START_TIMEOUT_MS = 24_000;
const ALLOWED_BIQUAD_TYPES: ReadonlySet<string> = new Set(["lowpass", "highpass", "bandpass", "lowshelf", "highshelf", "peaking", "notch", "allpass"]);
const clamp = (v: number, lo: number, hi: number, fb = lo) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fb);
const tryDisconnect = (n: AudioNode | null | undefined, t?: AudioNode) => { if (!n) return; try { if (t) n.disconnect(t); else n.disconnect(); } catch { /* ignore */ } };
const isAbortErr = (err: unknown, includeNotAllowed = false) => {
  const m = err instanceof Error ? err.message : String(err);
  return (err instanceof DOMException && (err.name === "AbortError" || (includeNotAllowed && err.name === "NotAllowedError"))) || m.toLowerCase().includes("abort");
};

export class AudioEngine {
  private audio!: HTMLAudioElement;
  private audioAbort: AbortController | null = null;
  private hls: HlsType | null = null;
  private ctx: AudioContext | null = null;
  private sourceNode: MediaElementAudioSourceNode | null = null;
  private preampNode: GainNode | null = null;
  private filters: BiquadFilterNode[] = [];
  private pluginDspSpecs: PluginDspFilterSpec[] = [];
  private pluginDspNodes: BiquadFilterNode[] = [];
  private limiterNode: DynamicsCompressorNode | null = null;
  private stereoBus: GainNode | null = null;
  private splitterNode: ChannelSplitterNode | null = null;
  private mergerNode: ChannelMergerNode | null = null;
  private spatialGains: [GainNode, GainNode, GainNode, GainNode] | null = null;
  private gainNode: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private fftData: Uint8Array<ArrayBuffer>;
  private _externalFftTs = 0; private _chainSignature = ""; private _chainEqActive = false; private _chainSpatialActive = false;
  private _analyserConnected = false; private _visualsActive = false; private _lastPosSyncMs = 0;
  private _eqDetachTimer: number | null = null; private _spatialDetachTimer: number | null = null; private _suspendTimer: number | null = null; private _fadeOutTimer: number | null = null;
  private eqEnabled = true; private eqBands: number[] = [...EQ_PRESETS.Flat]; private preampDb = 0; private autoHeadroom = true;
  private limiterEnabled = true; private spatialWidth = 0; private _dspError: string | null = null;
  private playbackRate = 1.0; private preservesPitch = true; private crossfadeSec = 0; private sleepFadeFactor = 1.0;
  private volume = 0.85; private muted = false; private rollingBass = 0.1; private beatPulse = 0.0; private _fftNonZero = false;
  private _playSeq = 0; private _pendingFadeIn = false;
  private _abortPendingHls: (() => void) | null = null; private _abortPendingPlay: (() => void) | null = null; private _abortPendingEmbed: (() => void) | null = null;
  private embedFrame: HTMLIFrameElement | null = null; private embedOrigin = ""; private embedActive = false; private embedPlaying = false;
  private _embedPauseIntent = false; private embedCurrentTime = 0; private embedDuration = 0; private embedLastTickPerfMs = 0;
  private embedMsgHandler: ((ev: MessageEvent) => void) | null = null;
  private listeners = new Set<() => void>(); private timeListeners = new Set<() => void>(); private endedHandlers = new Set<() => void>();
  private errorHandlers = new Set<(msg: string, resumeTimeSec?: number) => void>();
  private mediaActionHandlers: { onPlay?: () => void; onPause?: () => void; onNext?: () => void; onPrev?: () => void } = {};
  private _paramTargets = new WeakMap<AudioParam, number>();
  private _buffering = false; private _error: string | null = null; private _lastTrackKey = ""; private _switching = false;
  private _loadingStream = false; private _hasActiveSrc = false; private _lastSampleMs = 0; private _lastFrame: AudioAnalysisFrame;

  constructor() {
    this.fftData = new Uint8Array(new ArrayBuffer(64));
    this._lastFrame = { bass: 0, mid: 0, treble: 0, energy: 0, beatPulse: 0, fftActive: false, fft: this.fftData };
    this.createAudioElement();
  }
  private ensureAudioElement() { if (!this.audioAbort) this.createAudioElement(); }

  private createAudioElement(): void {
    this.audioAbort?.abort(); this.audioAbort = new AbortController();
    const { signal } = this.audioAbort, el = new Audio();
    el.crossOrigin = "anonymous"; el.preload = "auto"; el.volume = this.effectiveVolume(); el.muted = this.muted;
    this.audio = el;
    el.addEventListener("playing", () => {
      this.clearTimer("_suspendTimer"); this._buffering = false; this._error = null; this.applyPlaybackRateToElement();
      if (this._pendingFadeIn) {
        this._pendingFadeIn = false;
        if (this.crossfadeSec > 0 && this.gainNode && this.ctx?.state === "running") {
          const now = this.ctx.currentTime, t = this.effectiveVolume();
          this.gainNode.gain.cancelScheduledValues(now); this.gainNode.gain.setValueAtTime(Math.min(0.001, t), now);
          this.gainNode.gain.linearRampToValueAtTime(t, now + Math.min(this.crossfadeSec, DSP_LIMITS.crossfadeMax) * 0.45);
        } else if (this.gainNode) this.gainNode.gain.value = this.effectiveVolume();
      }
      this.updatePlaybackState("playing"); this.syncPositionState(true); this.notify();
    }, { signal });
    el.addEventListener("loadedmetadata", () => this.applyPlaybackRateToElement(), { signal });
    el.addEventListener("pause", () => {
      if (this._switching || !this._hasActiveSrc || this.embedActive) return;
      if (!this._buffering) this.scheduleIdleSuspend(); this.updatePlaybackState("paused"); this.syncPositionState(true); this.notify();
    }, { signal });
    el.addEventListener("waiting", () => { this.clearTimer("_suspendTimer"); this._buffering = true; this.notify(); }, { signal });
    el.addEventListener("canplay", () => { this.clearTimer("_suspendTimer"); this._buffering = false; this.notify(); }, { signal });
    el.addEventListener("canplaythrough", () => { this.clearTimer("_suspendTimer"); if (this._buffering) { this._buffering = false; this.notify(); } }, { signal });
    el.addEventListener("timeupdate", () => { if (this._buffering && !this.audio.paused && this.audio.currentTime > 0) { this._buffering = false; this.notify(); } this.syncPositionState(false); this.notifyTime(); }, { signal });
    el.addEventListener("durationchange", () => { this.syncPositionState(true); this.notify(); this.notifyTime(); }, { signal });
    el.addEventListener("ended", () => { this.cancelPendingFadeIn(); this.scheduleIdleSuspend(); this._buffering = false; this.updatePlaybackState("paused"); this.notify(); this.endedHandlers.forEach((fn) => fn()); }, { signal });
    el.addEventListener("error", () => {
      if (this._switching || this._loadingStream || !this._hasActiveSrc || this.embedActive) return;
      this.cancelPendingFadeIn(); this.scheduleIdleSuspend(); this._buffering = false;
      const c = this.audio.error?.code, msg = c === 4 ? "Audio format unsupported or stream expired" : c === 3 ? "Audio stream could not be decoded" : "Stream interrupted while buffering", at = this.getCurrentTime();
      this._error = msg; this.updatePlaybackState("paused"); this.notify(); this.errorHandlers.forEach((fn) => fn(msg, at));
    }, { signal });
  }

  private clearTimer(k: "_eqDetachTimer" | "_spatialDetachTimer" | "_suspendTimer" | "_fadeOutTimer") { if (this[k] !== null) { window.clearTimeout(this[k]!); this[k] = null; } }
  private clearDetachTimers() { this.clearTimer("_eqDetachTimer"); this.clearTimer("_spatialDetachTimer"); }
  private applyParam(param: AudioParam, target: number, tc: number): void {
    if (!Number.isFinite(target) || this._paramTargets.get(param) === target) return;
    this._paramTargets.set(param, target);
    if (!this.ctx || this.ctx.state !== "running") { try { if (this.ctx) param.cancelScheduledValues(this.ctx.currentTime); } catch { /* ignore */ } param.value = target; return; }
    const now = this.ctx.currentTime, h = param as AudioParam & { cancelAndHoldAtTime?: (t: number) => AudioParam };
    if (typeof h.cancelAndHoldAtTime === "function") h.cancelAndHoldAtTime(now); else { param.cancelScheduledValues(now); param.setValueAtTime(param.value, now); }
    param.setTargetAtTime(target, now, Math.max(0.005, tc));
  }
  private computeEffectivePreampDb = () => computePreampGainDb(this.eqEnabled, this.eqBands, this.preampDb, this.autoHeadroom);
  private syncPreampGain() { if (this.preampNode) this.applyParam(this.preampNode.gain, dbToLinear(this.computeEffectivePreampDb()), 0.018); }
  private resetVisualFft(): void {
    this.fftData.fill(0); this._fftNonZero = false; this._externalFftTs = this._lastSampleMs = this.beatPulse = 0; this.rollingBass = 0.1;
    Object.assign(this._lastFrame, { bass: 0, mid: 0, treble: 0, energy: 0, beatPulse: 0, fftActive: false });
  }
  private releaseGraph(): void {
    if (!this.ctx) return;
    this.clearTimer("_suspendTimer"); this.clearDetachTimers(); tryDisconnect(this.sourceNode); void this.ctx.close();
    this.ctx = this.sourceNode = this.preampNode = this.limiterNode = this.stereoBus = this.splitterNode = this.mergerNode = this.spatialGains = this.gainNode = this.analyser = null;
    this.filters = []; this.pluginDspNodes = []; this._chainSignature = ""; this._chainEqActive = this._chainSpatialActive = this._analyserConnected = false;
    this.audio.pause(); this.audio.removeAttribute("src"); this.audio.load(); this.createAudioElement();
  }
  private scheduleIdleSuspend() { this.clearTimer("_suspendTimer"); this._suspendTimer = window.setTimeout(() => { this._suspendTimer = null; if (this.ctx?.state === "running" && !this.isPlaying()) void this.ctx.suspend(); }, 12_000); }
  private destroyHls() { const a = this._abortPendingHls; this._abortPendingHls = null; a?.(); if (this.hls) { try { this.hls.destroy(); } catch { /* ignore */ } this.hls = null; } }
  private abortPendingPlay() { const a = this._abortPendingPlay; this._abortPendingPlay = null; a?.(); }
  abortActiveLoad(keepMetadata = false) { this.stop(keepMetadata); }
  private async ensureContextRunning() { if (this.ctx?.state === "suspended") try { await this.ctx.resume(); } catch { /* ignore */ } }

  private ensureGraph(): void {
    this.clearTimer("_suspendTimer"); if (this.ctx?.state === "closed") this.ctx = null;
    if (this.ctx) { if (this.ctx.state === "suspended") void this.ctx.resume(); return; }
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) { this._dspError = "Web Audio API unavailable"; return; }
    this.audio.volume = 1.0; this.audio.muted = false;
    let ctx: AudioContext;
    try { ctx = new Ctx({ latencyHint: "interactive" }); } catch { try { ctx = new Ctx(); } catch { this.audio.volume = this.effectiveVolume(); this.audio.muted = this.muted; this._dspError = "Could not initialize AudioContext"; this.notify(); return; } }
    let src: MediaElementAudioSourceNode;
    try { src = ctx.createMediaElementSource(this.audio); } catch { this.audio.volume = this.effectiveVolume(); this.audio.muted = this.muted; void ctx.close(); this._dspError = "Audio element already bound — reload track to re-attach EQ"; this.notify(); return; }
    this._dspError = null; this.ctx = ctx; this.sourceNode = src;
    this.preampNode = ctx.createGain(); this.preampNode.gain.value = dbToLinear(this.computeEffectivePreampDb());
    this._chainSignature = ""; this._chainEqActive = this._chainSpatialActive = this._analyserConnected = false;
    try {
      const gain = ctx.createGain(); gain.channelCount = 2; gain.channelCountMode = "explicit"; gain.channelInterpretation = "speakers";
      gain.gain.value = this.effectiveVolume(); gain.connect(ctx.destination); this.gainNode = gain;
      const analyser = ctx.createAnalyser(); analyser.fftSize = 128; analyser.smoothingTimeConstant = 0.82;
      this.analyser = analyser; this.fftData = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount)); this._lastFrame.fft = this.fftData;
      this.rewireChain(true); this.syncAnalyserTap();
    } catch { tryDisconnect(src); const g = ctx.createGain(); g.gain.value = this.effectiveVolume(); src.connect(g); g.connect(ctx.destination); this.gainNode = g; }
    if (ctx.state === "suspended") void ctx.resume();
  }

  private isEqEffectivelyActive = () => this.eqEnabled && this.eqBands.some((g) => Math.abs(g) > 0.001);
  private ensureEqNodes(): BiquadFilterNode[] {
    if (this.filters.length === EQ_FREQUENCIES.length) return this.filters;
    this.filters = EQ_FREQUENCIES.map((freq, i) => { const f = this.ctx!.createBiquadFilter(); f.type = i === 0 ? "lowshelf" : i === EQ_FREQUENCIES.length - 1 ? "highshelf" : "peaking"; f.frequency.value = freq; f.Q.value = 1.35; f.gain.value = this.eqEnabled ? (this.eqBands[i] ?? 0) : 0; return f; });
    for (let i = 0; i < this.filters.length - 1; i++) this.filters[i].connect(this.filters[i + 1]);
    return this.filters;
  }
  private rebuildPluginDspNodes(): BiquadFilterNode[] {
    for (const n of this.pluginDspNodes) tryDisconnect(n); this.pluginDspNodes = [];
    if (!this.ctx || !this.pluginDspSpecs.length) return this.pluginDspNodes;
    this.pluginDspNodes = this.pluginDspSpecs.slice(0, 12).map((s) => {
      const n = this.ctx!.createBiquadFilter(); n.type = ALLOWED_BIQUAD_TYPES.has(s.type) ? s.type : "peaking"; n.frequency.value = clamp(s.frequency, 20, 20_000, 1000);
      if (typeof s.Q === "number" && Number.isFinite(s.Q)) n.Q.value = clamp(s.Q, 0.1, 24, 1);
      if (typeof s.gain === "number" && Number.isFinite(s.gain)) n.gain.value = clamp(s.gain, -18, 18, 0);
      return n;
    });
    for (let i = 0; i < this.pluginDspNodes.length - 1; i++) this.pluginDspNodes[i].connect(this.pluginDspNodes[i + 1]);
    return this.pluginDspNodes;
  }
  private ensureSpatialNodes(): void {
    if (this.stereoBus && this.splitterNode && this.mergerNode) return;
    const ctx = this.ctx!, bus = ctx.createGain(), sp = ctx.createChannelSplitter(2), mg = ctx.createChannelMerger(2);
    bus.channelCount = 2; bus.channelCountMode = "explicit"; bus.channelInterpretation = "speakers";
    const [dL, dR, cLR, cRL] = [1, 1, 0, 0].map((v) => { const g = ctx.createGain(); g.gain.value = v; return g; }) as [GainNode, GainNode, GainNode, GainNode];
    bus.connect(sp); sp.connect(dL, 0); sp.connect(cLR, 0); sp.connect(dR, 1); sp.connect(cRL, 1);
    dL.connect(mg, 0, 0); cRL.connect(mg, 0, 0); dR.connect(mg, 0, 1); cLR.connect(mg, 0, 1);
    this.stereoBus = bus; this.splitterNode = sp; this.mergerNode = mg; this.spatialGains = [dL, dR, cLR, cRL];
  }
  private setSpatialValues(w: number, tc?: number) {
    if (!this.spatialGains) return;
    [1 + w, 1 + w, -w, -w].forEach((v, i) => { const g = this.spatialGains![i].gain; if (tc) this.applyParam(g, v, tc); else { this._paramTargets.delete(g); g.value = v; } });
  }
  private rewireChain(initial = false): void {
    if (!this.ctx || !this.sourceNode || !this.gainNode) return;
    this._paramTargets = new WeakMap();
    const wantEq = this.isEqEffectivelyActive() || this._eqDetachTimer !== null, wantPlug = this.pluginDspSpecs.length > 0, wantLim = this.limiterEnabled, wantSp = this.spatialWidth > 0.001 || this._spatialDetachTimer !== null;
    const sig = `${+wantEq}${wantPlug ? this.pluginDspSpecs.length : 0}${+wantLim}${+wantSp}`;
    if (!initial && sig === this._chainSignature) return;
    [this.sourceNode, this.preampNode, this.filters[this.filters.length - 1], this.pluginDspNodes[this.pluginDspNodes.length - 1], this.limiterNode, this.mergerNode].forEach((n) => tryDisconnect(n));
    let cur: AudioNode = this.sourceNode;
    const tgtPre = dbToLinear(this.computeEffectivePreampDb()), smooth = !initial && this.preampNode !== null && this.ctx.state === "running";
    if (this.preampNode) {
      if (smooth) { const now = this.ctx.currentTime; this.preampNode.gain.cancelScheduledValues(now); this.preampNode.gain.setValueAtTime(0.0001, now); } else this.preampNode.gain.value = tgtPre;
      cur.connect(this.preampNode); cur = this.preampNode;
    }
    if (wantEq) { const had = this.filters.length === EQ_FREQUENCIES.length, fs = this.ensureEqNodes(); if (initial || !had) fs.forEach((f, i) => (f.gain.value = this.eqEnabled ? (this.eqBands[i] ?? 0) : 0)); cur.connect(fs[0]); cur = fs[fs.length - 1]; }
    if (wantPlug) { const ns = this.pluginDspNodes.length === this.pluginDspSpecs.length ? this.pluginDspNodes : this.rebuildPluginDspNodes(); if (ns.length) { cur.connect(ns[0]); cur = ns[ns.length - 1]; } }
    if (wantLim) { if (!this.limiterNode) this.limiterNode = this.ctx.createDynamicsCompressor(); this.applyLimiterParams(this.limiterNode, true); cur.connect(this.limiterNode); cur = this.limiterNode; }
    if (wantSp) { const had = Boolean(this.stereoBus && this.splitterNode && this.mergerNode); this.ensureSpatialNodes(); if (initial || !had) this.setSpatialValues(this.spatialWidth * 0.25); cur.connect(this.stereoBus!); cur = this.mergerNode!; }
    cur.connect(this.gainNode);
    if (smooth && this.preampNode) this.preampNode.gain.linearRampToValueAtTime(tgtPre, this.ctx.currentTime + 0.012);
    this._chainSignature = sig; this._chainEqActive = wantEq; this._chainSpatialActive = wantSp;
  }
  private syncAnalyserTap(): void {
    if (!this.gainNode || !this.analyser) return;
    if (this._visualsActive && !this._analyserConnected) { try { this.gainNode.connect(this.analyser); this._analyserConnected = true; } catch { /* ignore */ } }
    else if (!this._visualsActive && this._analyserConnected) { tryDisconnect(this.gainNode, this.analyser); this._analyserConnected = false; }
  }
  setVisualsActive(active: boolean) { if (this._visualsActive === active) return; this._visualsActive = active; if (active && this._hasActiveSrc && !this.embedActive && !this.ctx) this.ensureGraph(); else this.syncAnalyserTap(); }

  private effectiveVolume = () => (this.muted ? 0 : this.volume) * this.sleepFadeFactor;
  private restoreGainToEffective(): void {
    if (!this.gainNode) return;
    this._paramTargets.delete(this.gainNode.gain); const t = this.effectiveVolume();
    if (this.ctx) { const now = this.ctx.currentTime; try { this.gainNode.gain.cancelScheduledValues(now); } catch { /* ignore */ } this.gainNode.gain.setValueAtTime(t, now); } else this.gainNode.gain.value = t;
  }
  private cancelPendingFadeIn() { if (this._pendingFadeIn) { this._pendingFadeIn = false; this.restoreGainToEffective(); } }
  private applyLimiterParams(n: DynamicsCompressorNode, on: boolean) { n.threshold.value = on ? -1 : 0; n.knee.value = on ? 6 : 0; n.ratio.value = on ? 12 : 1; n.attack.value = 0.003; n.release.value = 0.14; }
  private applyPlaybackRateToElement(): void {
    this.audio.defaultPlaybackRate = this.audio.playbackRate = this.playbackRate;
    const el = this.audio as HTMLAudioElement & { preservesPitch?: boolean; webkitPreservesPitch?: boolean };
    if ("preservesPitch" in el) el.preservesPitch = this.preservesPitch; if ("webkitPreservesPitch" in el) el.webkitPreservesPitch = this.preservesPitch;
  }

  setMediaHandlers(h: { onPlay?: () => void; onPause?: () => void; onNext?: () => void; onPrev?: () => void }): void {
    this.mediaActionHandlers = h; if (!("mediaSession" in navigator)) return;
    try {
      const ms = navigator.mediaSession;
      ms.setActionHandler("play", () => (this.mediaActionHandlers.onPlay ? this.mediaActionHandlers.onPlay() : void this.resume()));
      ms.setActionHandler("pause", () => (this.mediaActionHandlers.onPause ? this.mediaActionHandlers.onPause() : this.pause()));
      ms.setActionHandler("previoustrack", () => this.mediaActionHandlers.onPrev?.()); ms.setActionHandler("nexttrack", () => this.mediaActionHandlers.onNext?.());
      ms.setActionHandler("seekto", (d) => { if (typeof d.seekTime === "number") this.seek(d.seekTime); });
      ms.setActionHandler("seekbackward", (d) => this.seek(Math.max(0, this.getCurrentTime() - (d.seekOffset ?? 10))));
      ms.setActionHandler("seekforward", (d) => this.seek(this.getCurrentTime() + (d.seekOffset ?? 10)));
    } catch { /* optional */ }
  }
  setMetadata(m: { title: string; artist: string; album?: string; artwork?: string }): void {
    const key = `${m.title}|${m.artist}|${m.album ?? ""}|${m.artwork ?? ""}`; if (key === this._lastTrackKey) return; this._lastTrackKey = key;
    if (!("mediaSession" in navigator)) return;
    try {
      let artwork: MediaImage[] = [];
      if (m.artwork) {
        const p = m.artwork.split(/[?#]/)[0].toLowerCase();
        const type = p.endsWith(".png") ? "image/png" : p.endsWith(".webp") ? "image/webp" : p.endsWith(".avif") ? "image/avif" : p.endsWith(".jpg") || p.endsWith(".jpeg") ? "image/jpeg" : undefined;
        artwork = [type ? { src: m.artwork, sizes: "512x512", type } : { src: m.artwork, sizes: "512x512" }];
      }
      navigator.mediaSession.metadata = new MediaMetadata({ title: m.title, artist: m.artist, album: m.album || "Cadence", artwork });
    } catch { /* optional */ }
  }
  private updatePlaybackState(s: MediaSessionPlaybackState) { if ("mediaSession" in navigator) try { navigator.mediaSession.playbackState = s; } catch { /* ignore */ } }
  private syncPositionState(force = false): void {
    if (!("mediaSession" in navigator)) return;
    const now = performance.now(); if (!force && now - this._lastPosSyncMs < 10_000) return;
    const d = this.getDuration(); if (!Number.isFinite(d) || d <= 0) return;
    this._lastPosSyncMs = now;
    try { navigator.mediaSession.setPositionState({ duration: d, playbackRate: this.embedActive ? this.playbackRate : this.audio.playbackRate || 1, position: Math.min(this.getCurrentTime(), d) }); } catch { /* ignore */ }
  }
  private destroyEmbed(): void {
    const a = this._abortPendingEmbed; this._abortPendingEmbed = null; a?.();
    if (this.embedMsgHandler && typeof window !== "undefined") { window.removeEventListener("message", this.embedMsgHandler); this.embedMsgHandler = null; }
    if (this.embedFrame) { try { this.embedFrame.remove(); } catch { /* ignore */ } this.embedFrame = null; }
    this.embedOrigin = ""; this.embedActive = this.embedPlaying = this._embedPauseIntent = false; this.embedCurrentTime = this.embedDuration = this.embedLastTickPerfMs = 0;
  }
  private postEmbed(payload: Record<string, unknown>) { if (this.embedActive && this.embedFrame?.contentWindow && this.embedOrigin && this.embedOrigin !== "*") try { this.embedFrame.contentWindow.postMessage({ target: "cadence-yt-embed", ...payload }, this.embedOrigin); } catch { /* ignore */ } }

  hasSource = () => this._hasActiveSrc;
  isPlaying = () => (this.embedActive ? this.embedPlaying && this._hasActiveSrc : !this.audio.paused && !this.audio.ended && this._hasActiveSrc);
  getCurrentTime(): number {
    if (!this.embedActive) return this.audio.currentTime || 0;
    if (this.embedPlaying && !this._buffering && this.embedLastTickPerfMs > 0 && typeof performance !== "undefined") {
      const interp = this.embedCurrentTime + Math.min(0.25, Math.max(0, (performance.now() - this.embedLastTickPerfMs) / 1000)) * this.playbackRate;
      return this.embedDuration > 0 ? Math.min(this.embedDuration, interp) : interp;
    }
    return this.embedCurrentTime;
  }
  getOutputLatencySec(): number {
    if (this.embedActive || !this.ctx || this.ctx.state !== "running" || !this.isPlaying()) return 0;
    const c = this.ctx as AudioContext & { outputLatency?: number };
    const total = (Number.isFinite(c.baseLatency) ? c.baseLatency : 0) + (Number.isFinite(c.outputLatency) ? c.outputLatency! : 0);
    return Number.isFinite(total) && total > 0 ? Math.min(0.35, total) : 0;
  }
  getSyncedTime = () => Math.max(0, this.getCurrentTime() - this.getOutputLatencySec());
  getDuration = () => { const d = this.embedActive ? this.embedDuration : this.audio.duration; return Number.isFinite(d) && d > 0 ? d : 0; };

  async playStream(streamUrl: string, isHls = false, seekToSec = 0, isEmbed = false): Promise<void> {
    this.ensureAudioElement();
    const seq = ++this._playSeq, hadHls = this.hls !== null;
    this._switching = this._loadingStream = true;
    this.clearTimer("_fadeOutTimer"); this.cancelPendingFadeIn(); this.abortPendingPlay(); this.clearDetachTimers(); this.destroyEmbed();
    if (!isEmbed && this.crossfadeSec > 0 && !this.audio.paused && this.gainNode && this.ctx?.state === "running") {
      const now = this.ctx.currentTime, fadeOut = Math.min(0.16, this.crossfadeSec * 0.08);
      this.gainNode.gain.cancelScheduledValues(now); this.gainNode.gain.setValueAtTime(this.gainNode.gain.value, now); this.gainNode.gain.linearRampToValueAtTime(0.001, now + fadeOut);
      await new Promise<void>((r) => { this._fadeOutTimer = window.setTimeout(() => { this._fadeOutTimer = null; r(); }, Math.round(fadeOut * 1000)); });
      if (seq !== this._playSeq) return;
    }
    this.destroyHls(); this.resetVisualFft(); this.audio.pause(); this.clearTimer("_suspendTimer");
    if (!isEmbed) { this.ensureGraph(); if (!this.ctx) { this.audio.volume = this.effectiveVolume(); this.audio.muted = this.muted; } }
    else { this.releaseGraph(); this.resetVisualFft(); this.audio.volume = this.effectiveVolume(); this.audio.muted = this.muted; }
    this._pendingFadeIn = !isEmbed && this.crossfadeSec > 0;
    if (this._pendingFadeIn && this.gainNode && this.ctx) { const now = this.ctx.currentTime; this.gainNode.gain.cancelScheduledValues(now); this.gainNode.gain.setValueAtTime(0.001, now); }
    if (isHls || hadHls || isEmbed) { this.audio.removeAttribute("src"); this.audio.load(); }
    this.applyPlaybackRateToElement();
    this._hasActiveSrc = this._buffering = true; this._error = null; this.notify(); this.notifyTime();
    try {
      if (isEmbed) { await this.playEmbedStream(seq, streamUrl, seekToSec); return; }
      const applySeek = () => { if (seekToSec > 1 && Number.isFinite(seekToSec)) try { const d = this.audio.duration; this.audio.currentTime = Math.max(0, Number.isFinite(d) && d > 2 ? Math.min(seekToSec, d - 1) : seekToSec); } catch { /* wait */ } };
      if (isHls) {
        let Hls: typeof HlsType;
        try { ({ default: Hls } = await import("hls.js/light")); }
        catch (err) { if (seq === this._playSeq) { this._switching = this._buffering = this._hasActiveSrc = false; this._error = `HLS player failed to load: ${err instanceof Error ? err.message : String(err)}`; this.notify(); } throw err; }
        if (seq !== this._playSeq) return;
        if (Hls.isSupported()) { await this.playHlsStream(seq, Hls, streamUrl, seekToSec, applySeek); return; }
      }
      if (seq !== this._playSeq) return;
      await this.playProgressiveStream(seq, streamUrl, seekToSec, applySeek);
    } finally { if (seq === this._playSeq) this._loadingStream = false; }
  }

  private async playEmbedStream(seq: number, streamUrl: string, seekToSec: number): Promise<void> {
    const failEarly = (msg: string): never => { if (seq === this._playSeq) { this._switching = this._buffering = this._hasActiveSrc = false; this._error = msg; this.notify(); } throw new Error(msg); };
    if (typeof document === "undefined") failEarly("Embed playback unavailable in headless context");
    let targetOrigin = "", embedSrc = streamUrl;
    const seekInt = seekToSec > 1 && Number.isFinite(seekToSec) ? Math.floor(seekToSec) : 0;
    try {
      const p = new URL(streamUrl); if (p.protocol !== "http:" || p.hostname !== "127.0.0.1") throw new Error("Disallowed");
      targetOrigin = p.origin;
      if (typeof window !== "undefined" && window.location?.origin) p.searchParams.set("hostOrigin", window.location.origin);
      if (seekInt > 0) p.searchParams.set("start", String(seekInt));
      p.searchParams.set("vol", String(Math.round(this.effectiveVolume() * 100))); p.searchParams.set("muted", this.muted ? "1" : "0");
      embedSrc = p.toString();
    } catch { failEarly("Invalid loopback embed stream URL"); }
    this.embedOrigin = targetOrigin; this.embedActive = true; this.embedPlaying = this._embedPauseIntent = this._switching = false;
    this.embedCurrentTime = seekToSec > 0 ? seekToSec : 0; this.embedDuration = 0;

    await new Promise<void>((resolve, reject) => {
      let settled = false, wd: number | null = null, nudge: number | null = null, firstTick: number | null = null;
      const clr = () => { if (wd !== null) { window.clearTimeout(wd); wd = null; } if (nudge !== null) { window.clearTimeout(nudge); nudge = null; } };
      const ok = () => { if (!settled) { settled = true; clr(); if (this._abortPendingEmbed === ok) this._abortPendingEmbed = null; resolve(); } };
      const fail = (m: string) => { if (!settled) { settled = true; clr(); if (this._abortPendingEmbed === ok) this._abortPendingEmbed = null; this.destroyEmbed(); this._hasActiveSrc = this._buffering = false; this._error = m; this.notify(); reject(new Error(m)); } };
      this._abortPendingEmbed = ok;
      wd = window.setTimeout(() => (seq !== this._playSeq ? ok() : fail(`YouTube embed timed out after ${Math.round(PLAY_START_TIMEOUT_MS / 1000)}s`)), PLAY_START_TIMEOUT_MS);

      const onMsg = (ev: MessageEvent) => {
        if (seq !== this._playSeq || !this.embedActive || !this.embedOrigin || ev.origin !== this.embedOrigin) return;
        if (this.embedFrame?.contentWindow && ev.source !== this.embedFrame.contentWindow) return;
        const d = ev.data as { source?: string; kind?: string; currentTime?: number; duration?: number; playing?: boolean; buffering?: boolean; code?: number } | null;
        if (!d || d.source !== "cadence-yt-embed") return;
        if (typeof d.duration === "number" && Number.isFinite(d.duration) && d.duration > 0) this.embedDuration = d.duration;
        if (typeof d.currentTime === "number" && Number.isFinite(d.currentTime) && d.currentTime >= 0) { this.embedCurrentTime = d.currentTime; if (typeof performance !== "undefined") this.embedLastTickPerfMs = performance.now(); }
        if (d.kind === "ready") {
          this.postEmbed({ action: "volume", volume: Math.round(this.effectiveVolume() * 100) }); this.postEmbed({ action: "mute", muted: this.muted });
          if (Math.abs(this.playbackRate - 1) > 0.01) this.postEmbed({ action: "rate", rate: this.playbackRate });
          if (seekToSec > 1 && Number.isFinite(seekToSec) && Math.abs(seekToSec - seekInt) >= 0.5) this.postEmbed({ action: "seek", seconds: seekToSec });
          if (this._embedPauseIntent) { this.embedPlaying = this._buffering = false; this.postEmbed({ action: "pause" }); this.updatePlaybackState("paused"); ok(); }
          else { this.postEmbed({ action: "play" }); nudge ??= window.setTimeout(() => { nudge = null; if (!settled && seq === this._playSeq && this.embedActive && !this.embedPlaying && !this._embedPauseIntent) this.postEmbed({ action: "play" }); }, 2200); }
          this.syncPositionState(true); this.notify(); this.notifyTime();
        } else if (d.kind === "state") {
          const playing = Boolean(d.playing), buf = Boolean(d.buffering);
          if (playing && this._embedPauseIntent) { this.embedPlaying = this._buffering = false; this.postEmbed({ action: "pause" }); this.updatePlaybackState("paused"); ok(); this.notify(); return; }
          this.embedPlaying = playing; this._buffering = !settled && !playing && !this._embedPauseIntent ? true : buf;
          if (playing) { this._error = null; this.updatePlaybackState("playing"); ok(); } else if (!this._buffering) this.updatePlaybackState("paused");
          this.syncPositionState(true); this.notify(); this.notifyTime();
        } else if (d.kind === "time") {
          if (!settled && !this._embedPauseIntent && d.playing !== false) {
            if (firstTick === null) firstTick = this.embedCurrentTime;
            else if (this.embedCurrentTime > 0.15 && this.embedCurrentTime > firstTick + 0.15) { this.embedPlaying = true; this._buffering = false; this._error = null; this.updatePlaybackState("playing"); ok(); this.notify(); }
          }
          this.syncPositionState(false); this.notifyTime();
        } else if (d.kind === "ended") { this.embedPlaying = this._buffering = false; this.updatePlaybackState("paused"); this.notify(); this.notifyTime(); this.endedHandlers.forEach((fn) => fn()); }
        else if (d.kind === "error") {
          const c = typeof d.code === "number" ? d.code : -1, msg = c === 101 || c === 150 || c === 153 ? "YouTube embed blocked by video owner" : `YouTube embed error (${c})`;
          if (!settled) fail(msg); else { const at = this.getCurrentTime(); this.destroyEmbed(); this._hasActiveSrc = this._buffering = false; this._error = msg; this.notify(); this.errorHandlers.forEach((fn) => fn(msg, at)); }
        }
      };
      this.embedMsgHandler = onMsg; window.addEventListener("message", onMsg);
      const f = Object.assign(document.createElement("iframe"), { src: embedSrc, allow: "autoplay; encrypted-media", referrerPolicy: "strict-origin-when-cross-origin", tabIndex: -1 });
      f.setAttribute("aria-hidden", "true"); f.style.cssText = "position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;left:-9999px;top:-9999px;border:0;";
      this.embedFrame = f; document.body.appendChild(f);
    });
  }

  private async playHlsStream(seq: number, Hls: typeof HlsType, streamUrl: string, seekToSec: number, applySeek: () => void): Promise<void> {
    this._switching = false;
    await new Promise<void>((resolve, reject) => {
      const hls = new Hls({ enableWorker: true, lowLatencyMode: false, startFragPrefetch: true, backBufferLength: 4, maxBufferLength: 10, maxMaxBufferLength: 16, maxBufferSize: 4 * 1024 * 1024, startPosition: seekToSec > 1 ? seekToSec : -1, manifestLoadingTimeOut: 20_000, levelLoadingTimeOut: 20_000, fragLoadingTimeOut: 24_000, manifestLoadingMaxRetry: 3, fragLoadingMaxRetry: 3 });
      this.hls = hls;
      let settled = false, mediaRec = 0, netRec = 0, wd: number | null = null;
      const onMeta = () => { if (seq === this._playSeq && seekToSec > 1 && this.audio.currentTime < 1) applySeek(); };
      if (seekToSec > 1) this.audio.addEventListener("loadedmetadata", onMeta, { once: true });
      const clr = () => { if (wd !== null) { window.clearTimeout(wd); wd = null; } if (seekToSec > 1) this.audio.removeEventListener("loadedmetadata", onMeta); };
      const ok = () => { if (!settled) { settled = true; clr(); if (this._abortPendingHls === ok) this._abortPendingHls = null; resolve(); } };
      const fail = (m: string) => { if (!settled) { settled = true; clr(); if (this._abortPendingHls === ok) this._abortPendingHls = null; this._hasActiveSrc = this._buffering = false; this._error = m; this.notify(); reject(new Error(m)); } };
      this._abortPendingHls = ok;
      wd = window.setTimeout(() => { if (settled || seq !== this._playSeq) return ok(); if (this._abortPendingHls === ok) this._abortPendingHls = null; this._switching = true; this._hasActiveSrc = false; this.destroyHls(); this.audio.pause(); this.audio.removeAttribute("src"); this.audio.load(); this._switching = false; fail(`HLS playback timed out after ${Math.round(PLAY_START_TIMEOUT_MS / 1000)}s`); }, PLAY_START_TIMEOUT_MS);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (seq !== this._playSeq) return ok();
        this.applyPlaybackRateToElement(); if (this.audio.readyState >= 1 && Number.isFinite(this.audio.duration)) applySeek();
        void this.ensureContextRunning().then(() => seq !== this._playSeq ? ok() : this.audio.play().then(ok).catch((err) => {
          if (seq !== this._playSeq) return ok(); this.cancelPendingFadeIn();
          if (isAbortErr(err, true)) { this._buffering = false; this.updatePlaybackState("paused"); this.notify(); ok(); }
          else { if (this._abortPendingHls === ok) this._abortPendingHls = null; this.destroyHls(); fail(err instanceof Error ? err.message : String(err)); }
        }));
      });
      hls.on(Hls.Events.ERROR, (_ev, data) => {
        if (seq !== this._playSeq) return ok(); if (!data.fatal) return;
        if (!settled) { if (this._abortPendingHls === ok) this._abortPendingHls = null; this.destroyHls(); return fail(`HLS stream error: ${data.details || data.type}`); }
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRec < 1) { mediaRec++; hls.recoverMediaError(); return; }
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && netRec < 1) { netRec++; hls.startLoad(); return; }
        const at = this.getCurrentTime(), msg = `HLS stream interrupted: ${data.details || data.type}`;
        this.destroyHls(); this._hasActiveSrc = this._buffering = false; this._error = msg; this.notify(); this.errorHandlers.forEach((fn) => fn(msg, at));
      });
      hls.loadSource(streamUrl); hls.attachMedia(this.audio);
    });
  }

  private async playProgressiveStream(seq: number, streamUrl: string, seekToSec: number, applySeek: () => void): Promise<void> {
    const ctxReady = this.ensureContextRunning();
    this.audio.src = streamUrl; this.applyPlaybackRateToElement(); this._switching = false;
    try {
      await new Promise<void>((resolve, reject) => {
        let done = false, wd: number | null = null;
        const onMeta = () => { if (seq === this._playSeq) applySeek(); };
        if (seekToSec > 1) this.audio.addEventListener("loadedmetadata", onMeta, { once: true });
        const clr = () => { if (wd !== null) { window.clearTimeout(wd); wd = null; } if (seekToSec > 1) this.audio.removeEventListener("loadedmetadata", onMeta); };
        const ok = () => { if (!done) { done = true; clr(); if (this._abortPendingPlay === ok) this._abortPendingPlay = null; resolve(); } };
        const fail = (e: Error) => { if (!done) { done = true; clr(); if (this._abortPendingPlay === ok) this._abortPendingPlay = null; reject(e); } };
        this._abortPendingPlay = ok;
        wd = window.setTimeout(() => { if (seq !== this._playSeq) return ok(); this._switching = true; this._hasActiveSrc = false; this.audio.pause(); this.audio.removeAttribute("src"); this.audio.load(); this._switching = false; fail(new Error(`Stream playback timed out after ${Math.round(PLAY_START_TIMEOUT_MS / 1000)}s`)); }, PLAY_START_TIMEOUT_MS);
        void ctxReady.then(() => seq !== this._playSeq ? ok() : this.audio.play().then(ok).catch((e) => fail(e instanceof Error ? e : new Error(String(e)))));
      });
    } catch (err) {
      if (seq !== this._playSeq) return;
      this._buffering = false; const msg = err instanceof Error ? err.message : String(err);
      if (!isAbortErr(err)) { this._hasActiveSrc = false; this._error = msg; this.notify(); throw new Error(msg); }
      this.notify();
    }
  }

  async resume(): Promise<boolean> {
    this.ensureAudioElement(); const seq = this._playSeq;
    if (this.embedActive) {
      if (!this._hasActiveSrc) return false;
      this._embedPauseIntent = false; this.postEmbed({ action: "play" }); this.embedPlaying = true;
      if (typeof performance !== "undefined") this.embedLastTickPerfMs = performance.now();
      this.updatePlaybackState("playing"); this.notify(); return true;
    }
    this.ensureGraph(); await this.ensureContextRunning();
    if (seq !== this._playSeq || !this._hasActiveSrc) return false;
    this.applyPlaybackRateToElement();
    try { await this.audio.play(); return seq === this._playSeq; }
    catch (err) {
      if (seq !== this._playSeq) return false; if (isAbortErr(err)) return true;
      const at = this.getCurrentTime(); this._error = "Stream expired while paused"; this.notify(); this.errorHandlers.forEach((fn) => fn("Stream expired while paused", at)); return false;
    }
  }
  pause(): void {
    this.cancelPendingFadeIn();
    if (this.embedActive) { this.embedCurrentTime = this.getCurrentTime(); this.embedLastTickPerfMs = 0; this._embedPauseIntent = true; this.postEmbed({ action: "pause" }); this.embedPlaying = this._buffering = false; this.updatePlaybackState("paused"); this.notify(); return; }
    this.audio.pause();
  }
  stop(keepMetadata = false): void {
    ++this._playSeq; this._switching = true; this._pendingFadeIn = false; this.clearTimer("_fadeOutTimer"); this.restoreGainToEffective();
    this._loadingStream = this._hasActiveSrc = false; this.abortPendingPlay(); this.clearDetachTimers(); this.destroyEmbed(); this.destroyHls(); this.resetVisualFft();
    this.audio.pause(); this.audio.removeAttribute("src"); this.audio.load(); this._switching = this._buffering = false; this._error = null; this.scheduleIdleSuspend();
    if (!keepMetadata) { this._lastTrackKey = ""; this.updatePlaybackState("none"); if ("mediaSession" in navigator) try { navigator.mediaSession.metadata = null; } catch { /* ignore */ } }
    this.notify(); this.notifyTime();
  }
  seek(seconds: number): void {
    if (!Number.isFinite(seconds)) return;
    if (this.embedActive) {
      const c = this.embedDuration > 0 ? clamp(seconds, 0, this.embedDuration) : Math.max(0, seconds);
      this.embedCurrentTime = c; if (typeof performance !== "undefined") this.embedLastTickPerfMs = performance.now();
      this.postEmbed({ action: "seek", seconds: c }); this.syncPositionState(true); this.notifyTime(); return;
    }
    const d = this.audio.duration; if (!Number.isFinite(d) || d <= 0) return;
    this.audio.currentTime = clamp(seconds, 0, d); this.syncPositionState(true); this.notifyTime();
  }
  private applyGainTarget(tc: number): void {
    const t = this.effectiveVolume();
    if (this.embedActive) { this.postEmbed({ action: "volume", volume: Math.round(t * 100) }); this.postEmbed({ action: "mute", muted: this.muted }); return; }
    if (this.gainNode && this.ctx) { this.audio.volume = 1.0; this.audio.muted = false; this.applyParam(this.gainNode.gain, t, tc); }
    else { this.audio.volume = t; this.audio.muted = this.muted; }
  }
  setVolume(v: number, muted = this.muted) { this.volume = clamp(v, 0, 1); this.muted = muted; this.applyGainTarget(0.015); }
  setSleepFadeFactor(f: number) { this.sleepFadeFactor = clamp(f, 0, 1); this.applyGainTarget(0.08); }
  setEq(enabled: boolean, bands: number[], preampDb?: number, autoHeadroom?: boolean): void {
    this.eqEnabled = enabled; this.eqBands = EQ_FREQUENCIES.map((_, i) => clamp(Number(bands[i] ?? 0), -12, 12, 0));
    if (typeof preampDb === "number" && Number.isFinite(preampDb)) this.preampDb = clamp(preampDb, -12, 6, 0);
    if (typeof autoHeadroom === "boolean") this.autoHeadroom = autoHeadroom;
    if (!this.ctx) { if (this._hasActiveSrc && !this.embedActive) this.ensureGraph(); this.notify(); return; }
    this.syncPreampGain();
    if (this.isEqEffectivelyActive()) { this.clearTimer("_eqDetachTimer"); this.rewireChain(); this.filters.forEach((n, i) => this.applyParam(n.gain, this.eqBands[i] ?? 0, 0.018)); }
    else if (this._chainEqActive && this.filters.length === EQ_FREQUENCIES.length) { this.filters.forEach((n) => this.applyParam(n.gain, 0, 0.018)); this.clearTimer("_eqDetachTimer"); this._eqDetachTimer = window.setTimeout(() => { this._eqDetachTimer = null; this.rewireChain(); }, 120); }
    this.notify();
  }
  setPluginDspChain(specs: PluginDspFilterSpec[]): void {
    const clean: PluginDspFilterSpec[] = [];
    for (const s of specs) {
      if (!s || typeof s.type !== "string" || !ALLOWED_BIQUAD_TYPES.has(s.type) || typeof s.frequency !== "number" || !Number.isFinite(s.frequency)) continue;
      const c: PluginDspFilterSpec = { type: s.type, frequency: clamp(s.frequency, 20, 20_000, 1000) };
      if (typeof s.Q === "number" && Number.isFinite(s.Q)) c.Q = clamp(s.Q, 0.1, 24, 1);
      if (typeof s.gain === "number" && Number.isFinite(s.gain)) c.gain = clamp(s.gain, -18, 18, 0);
      clean.push(c); if (clean.length >= 12) break;
    }
    const prev = this.pluginDspSpecs;
    if (prev.length === clean.length && prev.every((p, i) => p.type === clean[i].type && p.frequency === clean[i].frequency && p.Q === clean[i].Q && p.gain === clean[i].gain) && (!this.ctx || this.pluginDspNodes.length === clean.length)) return;
    this.pluginDspSpecs = clean; if (!this.ctx) return; this.rebuildPluginDspNodes(); this._chainSignature = ""; this.rewireChain();
  }
  feedExternalFft(bins: ArrayLike<number>): void {
    const n = Math.min(this.fftData.length, bins.length); let any = false;
    for (let i = 0; i < n; i++) { const v = clamp(Math.round(bins[i] || 0), 0, 255); this.fftData[i] = v; if (v > 0) any = true; }
    this.fftData.fill(0, n); this._fftNonZero = any; this._externalFftTs = performance.now();
  }
  setDspOptions(opts: { limiter?: boolean; spatialWidth?: number; playbackRate?: number; preservesPitch?: boolean; crossfadeSec?: number; preampDb?: number; autoHeadroom?: boolean }): void {
    const prevPre = this.computeEffectivePreampDb();
    if (typeof opts.preampDb === "number" && Number.isFinite(opts.preampDb)) { const n = clamp(opts.preampDb, DSP_LIMITS.preampMin, DSP_LIMITS.preampMax); if (n !== this.preampDb) { this.preampDb = n; this.syncPreampGain(); } }
    if (typeof opts.autoHeadroom === "boolean" && opts.autoHeadroom !== this.autoHeadroom) { this.autoHeadroom = opts.autoHeadroom; this.syncPreampGain(); }
    if (typeof opts.limiter === "boolean" && opts.limiter !== this.limiterEnabled) {
      this.limiterEnabled = opts.limiter;
      if (!this.ctx && opts.limiter && this._hasActiveSrc && !this.embedActive) this.ensureGraph();
      else if (this.ctx) { if (this.limiterNode) this.applyLimiterParams(this.limiterNode, opts.limiter); this.rewireChain(); }
    }
    if (typeof opts.spatialWidth === "number") {
      const nw = clamp(opts.spatialWidth, 0, 1);
      if (nw !== this.spatialWidth) {
        this.spatialWidth = nw; if (!this.ctx && nw > 0.001 && this._hasActiveSrc && !this.embedActive) this.ensureGraph();
        if (this.ctx) {
          if (nw > 0.001) { this.clearTimer("_spatialDetachTimer"); this.rewireChain(); this.setSpatialValues(nw * 0.25, 0.02); }
          else if (this._chainSpatialActive) { this.setSpatialValues(0, 0.02); this.clearTimer("_spatialDetachTimer"); this._spatialDetachTimer = window.setTimeout(() => { this._spatialDetachTimer = null; this.rewireChain(); }, 120); }
        }
      }
    }
    if (typeof opts.playbackRate === "number") { const nr = clamp(opts.playbackRate, DSP_LIMITS.playbackRateMin, DSP_LIMITS.playbackRateMax, 1.0); if (nr !== this.playbackRate) { this.playbackRate = nr; if (this.embedActive) this.postEmbed({ action: "rate", rate: nr }); else this.applyPlaybackRateToElement(); this.syncPositionState(true); } }
    if (typeof opts.preservesPitch === "boolean" && opts.preservesPitch !== this.preservesPitch) { this.preservesPitch = opts.preservesPitch; this.applyPlaybackRateToElement(); }
    if (typeof opts.crossfadeSec === "number") this.crossfadeSec = clamp(Math.round(opts.crossfadeSec), DSP_LIMITS.crossfadeMin, DSP_LIMITS.crossfadeMax);
    if (this.computeEffectivePreampDb() !== prevPre) this.notify();
  }
  getLastAudioFrame = () => this._lastFrame;
  getLatestAudioFrame = () => this._lastFrame;
  getDspMode(): { mode: DspMode; note: string } {
    if (this.embedActive) return { mode: "embed-unavailable", note: "Playing via YouTube IFrame Embed — browser cross-origin isolation prevents Web Audio EQ on this stream." };
    return this._dspError ? { mode: "error", note: this._dspError } : { mode: "web-audio", note: "10-Band Web Audio biquad DSP active" };
  }
  getSnapshot(): AudioStateSnapshot { const dsp = this.getDspMode(); return { playing: this.isPlaying(), buffering: this._buffering, currentTime: this.getCurrentTime(), duration: this.getDuration(), error: this._error, dspMode: dsp.mode, dspNote: dsp.note, effectivePreampDb: this.computeEffectivePreampDb() }; }

  sampleAudioFrame(dtSeconds: number): AudioAnalysisFrame {
    const frame = this._lastFrame, now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (this._lastSampleMs > 0 && now - this._lastSampleMs < 12 && frame.fftActive) return frame;
    const dt = this._lastSampleMs > 0 ? clamp((now - this._lastSampleMs) / 1000, 0.001, 0.1, 1 / 60) : clamp(dtSeconds, 0.001, 0.1, 1 / 60);
    this._lastSampleMs = now;
    const playing = this.isPlaying(), freshExt = this.embedActive && playing && this._externalFftTs > 0 && now - this._externalFftTs < 350;
    if (this.analyser && this._analyserConnected && playing) { this.analyser.getByteFrequencyData(this.fftData); this._fftNonZero = true; }
    else if (freshExt) this._fftNonZero = true;
    else if (this._fftNonZero) {
      let any = false; const dec = Math.pow(0.85, dt * 60);
      for (let i = 0; i < this.fftData.length; i++) { const n = Math.floor(this.fftData[i] * dec); this.fftData[i] = n; if (n > 0) any = true; }
      this._fftNonZero = any;
    } else { frame.bass = frame.mid = frame.treble = frame.energy = frame.beatPulse = this.beatPulse = this.rollingBass = 0; frame.fftActive = false; return frame; }
    const len = this.fftData.length || 64, bEnd = Math.max(2, Math.floor(len * 0.14)), mEnd = Math.max(bEnd + 2, Math.floor(len * 0.48));
    let bSum = 0, mSum = 0, tSum = 0;
    for (let i = 0; i < len; i++) { const v = this.fftData[i] / 255; if (i < bEnd) bSum += v; else if (i < mEnd) mSum += v; else tSum += v; }
    const bass = bSum / bEnd, mid = mSum / (mEnd - bEnd), treble = tSum / Math.max(1, len - mEnd), bDec = Math.pow(0.92, dt * 60);
    this.rollingBass = this.rollingBass * bDec + bass * (1 - bDec);
    this.beatPulse = bass > this.rollingBass * 1.24 && bass > 0.28 ? Math.min(1, this.beatPulse + (bass - this.rollingBass) * 1.8) : Math.max(0, this.beatPulse - dt * 2.4);
    frame.bass = bass; frame.mid = mid; frame.treble = treble; frame.energy = bass * 0.48 + mid * 0.34 + treble * 0.18; frame.beatPulse = this.beatPulse; frame.fftActive = true; frame.fft = this.fftData;
    return frame;
  }
  subscribe = (fn: () => void): (() => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  subscribeTime = (fn: () => void): (() => void) => { this.timeListeners.add(fn); return () => { this.timeListeners.delete(fn); }; };
  onEnded = (fn: () => void): (() => void) => { this.endedHandlers.add(fn); return () => { this.endedHandlers.delete(fn); }; };
  onError = (fn: (m: string, at?: number) => void): (() => void) => { this.errorHandlers.add(fn); return () => { this.errorHandlers.delete(fn); }; };
  private notify() { this.listeners.forEach((fn) => fn()); }
  private notifyTime() { this.timeListeners.forEach((fn) => fn()); }
  dispose(): void {
    this.clearTimer("_suspendTimer"); this.clearTimer("_fadeOutTimer"); this.clearDetachTimers(); this.stop();
    this.audioAbort?.abort(); this.audioAbort = null; tryDisconnect(this.sourceNode); if (this.ctx) { void this.ctx.close(); this.ctx = null; }
  }
}
