import type HlsType from "hls.js";
import { DSP_LIMITS } from "./dspLimits.ts";

export interface AudioAnalysisFrame {
  bass: number;
  mid: number;
  treble: number;
  energy: number;
  beatPulse: number;
  fftActive: boolean;
  fft: Uint8Array;
}

export const EQ_FREQUENCIES = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;

export const EQ_PRESETS: Record<string, number[]> = {
  Flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  "Studio Warm": [2.5, 2.0, 1.0, 0.5, 0, -0.5, 0.5, 1.5, 2.0, 1.5],
  "Deep Bass": [5.5, 4.5, 3.0, 1.2, 0, -0.5, 0.5, 1.5, 2.0, 2.0],
  "Vocal Air": [-1.5, -1.0, -0.5, 0.5, 2.0, 3.5, 3.5, 2.5, 1.5, 1.0],
  "Late Night": [3.0, 2.0, 0.5, -0.5, -1.0, -0.5, 0.5, 1.5, 2.5, 2.0],
  Acoustic: [1.5, 2.0, 1.5, 0.5, 0.5, 1.0, 2.0, 2.5, 3.0, 2.0],
};

export type DspMode = "web-audio" | "embed-unavailable" | "passthrough-hls" | "error";

export interface PluginDspFilterSpec {
  type: BiquadFilterType;
  frequency: number;
  Q?: number;
  gain?: number;
}

export function dbToLinear(db: number): number {
  if (!Number.isFinite(db)) return 1;
  return Math.pow(10, Math.max(-120, Math.min(40, db)) / 20);
}

export function computePreampGainDb(
  eqEnabled: boolean,
  bands: number[],
  preampDb: number,
  autoHeadroom: boolean,
): number {
  const manual = Number.isFinite(preampDb) ? Math.max(-12, Math.min(6, preampDb)) : 0;
  let autoCut = 0;
  if (eqEnabled && autoHeadroom) {
    let maxBoost = 0;
    for (let i = 0; i < bands.length; i++) {
      const v = bands[i];
      if (Number.isFinite(v) && v > maxBoost) maxBoost = v;
    }
    if (maxBoost > 0.05) autoCut = -Math.min(12, maxBoost * 0.75);
  }
  return Math.max(-18, Math.min(6, Math.round((manual + autoCut) * 10) / 10));
}

const PLAY_START_TIMEOUT_MS = 24_000;
const ALLOWED_BIQUAD_TYPES: ReadonlySet<string> = new Set([
  "lowpass", "highpass", "bandpass", "lowshelf", "highshelf", "peaking", "notch", "allpass",
]);
const clamp = (v: number, lo: number, hi: number, fallback = lo) =>
  Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback;
const tryDisconnect = (node: AudioNode | null | undefined, target?: AudioNode) => {
  if (!node) return;
  try {
    if (target) node.disconnect(target);
    else node.disconnect();
  } catch { /* ignore */ }
};

export interface AudioStateSnapshot {
  playing: boolean;
  buffering: boolean;
  currentTime: number;
  duration: number;
  error: string | null;
  dspMode: DspMode;
  dspNote: string;
  effectivePreampDb: number;
}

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
  private _externalFftTs = 0;
  private _chainSignature = "";
  private _chainEqActive = false;
  private _chainSpatialActive = false;
  private _analyserConnected = false;
  private _visualsActive = false;
  private _eqDetachTimer: number | null = null;
  private _spatialDetachTimer: number | null = null;
  private _lastPosSyncMs = 0;

  private eqEnabled = true;
  private eqBands: number[] = [...EQ_PRESETS.Flat];
  private preampDb = 0;
  private autoHeadroom = true;
  private limiterEnabled = true;
  private spatialWidth = 0;
  private _dspError: string | null = null;
  private playbackRate = 1.0;
  private preservesPitch = true;
  private crossfadeSec = 0;
  private sleepFadeFactor = 1.0;
  private volume = 0.85;
  private muted = false;
  private rollingBass = 0.1;
  private beatPulse = 0.0;
  private _fftNonZero = false;
  private _playSeq = 0;
  private _pendingFadeIn = false;
  private _abortPendingHls: (() => void) | null = null;
  private _abortPendingPlay: (() => void) | null = null;
  private _abortPendingEmbed: (() => void) | null = null;
  private embedFrame: HTMLIFrameElement | null = null;
  private embedOrigin = "";
  private embedActive = false;
  private embedPlaying = false;
  private _embedPauseIntent = false;
  private embedCurrentTime = 0;
  private embedDuration = 0;
  private embedLastTickPerfMs = 0;
  private embedMsgHandler: ((ev: MessageEvent) => void) | null = null;

  private listeners = new Set<() => void>();
  private timeListeners = new Set<() => void>();
  private endedHandlers = new Set<() => void>();
  private errorHandlers = new Set<(msg: string, resumeTimeSec?: number) => void>();
  private mediaActionHandlers: { onPlay?: () => void; onPause?: () => void; onNext?: () => void; onPrev?: () => void } = {};

  private _buffering = false;
  private _error: string | null = null;
  private _lastTrackKey = "";
  private _switching = false;
  private _loadingStream = false;
  private _hasActiveSrc = false;
  private _suspendTimer: number | null = null;
  private _lastSampleMs = 0;
  private _lastFrame: AudioAnalysisFrame;

  constructor() {
    this.fftData = new Uint8Array(new ArrayBuffer(64));
    this._lastFrame = { bass: 0, mid: 0, treble: 0, energy: 0, beatPulse: 0, fftActive: false, fft: this.fftData };
    this.createAudioElement();
  }

  private ensureAudioElement(): void {
    if (!this.audioAbort) this.createAudioElement();
  }

  private createAudioElement(): void {
    this.audioAbort?.abort();
    this.audioAbort = new AbortController();
    const { signal } = this.audioAbort;
    const el = new Audio();
    el.crossOrigin = "anonymous";
    el.preload = "metadata";
    el.volume = this.effectiveVolume();
    el.muted = this.muted;
    this.audio = el;

    el.addEventListener("playing", () => {
      this.cancelIdleSuspend();
      this._buffering = false;
      this._error = null;
      this.applyPlaybackRateToElement();
      if (this._pendingFadeIn) {
        this._pendingFadeIn = false;
        if (this.crossfadeSec > 0 && this.gainNode && this.ctx && this.ctx.state === "running") {
          const now = this.ctx.currentTime, target = this.effectiveVolume();
          this.gainNode.gain.cancelScheduledValues(now);
          this.gainNode.gain.setValueAtTime(Math.min(0.001, target), now);
          this.gainNode.gain.linearRampToValueAtTime(target, now + Math.min(this.crossfadeSec, DSP_LIMITS.crossfadeMax) * 0.45);
        } else if (this.gainNode) {
          this.gainNode.gain.value = this.effectiveVolume();
        }
      }
      this.updatePlaybackState("playing");
      this.syncPositionState(true);
      this.notify();
    }, { signal });
    el.addEventListener("loadedmetadata", () => this.applyPlaybackRateToElement(), { signal });
    el.addEventListener("pause", () => {
      if (this._switching || !this._hasActiveSrc || this.embedActive) return;
      if (!this._buffering) this.scheduleIdleSuspend();
      this.updatePlaybackState("paused");
      this.syncPositionState(true);
      this.notify();
    }, { signal });
    el.addEventListener("waiting", () => { this.cancelIdleSuspend(); this._buffering = true; this.notify(); }, { signal });
    el.addEventListener("canplay", () => { this.cancelIdleSuspend(); this._buffering = false; this.notify(); }, { signal });
    el.addEventListener("canplaythrough", () => {
      this.cancelIdleSuspend();
      if (this._buffering) { this._buffering = false; this.notify(); }
    }, { signal });
    el.addEventListener("timeupdate", () => {
      if (this._buffering && !this.audio.paused && this.audio.currentTime > 0) {
        this._buffering = false;
        this.notify();
      }
      this.syncPositionState(false);
      this.notifyTime();
    }, { signal });
    el.addEventListener("durationchange", () => { this.syncPositionState(true); this.notify(); this.notifyTime(); }, { signal });
    el.addEventListener("ended", () => {
      this.cancelPendingFadeIn();
      this.scheduleIdleSuspend();
      this._buffering = false;
      this.updatePlaybackState("paused");
      this.notify();
      this.endedHandlers.forEach((fn) => fn());
    }, { signal });
    el.addEventListener("error", () => {
      if (this._switching || this._loadingStream || !this._hasActiveSrc || this.embedActive) return;
      this.cancelPendingFadeIn();
      this.scheduleIdleSuspend();
      this._buffering = false;
      const c = this.audio.error?.code;
      const msg = c === 4 ? "Audio format unsupported or stream expired"
        : c === 3 ? "Audio stream could not be decoded" : "Stream interrupted while buffering";
      const resumeAt = this.getCurrentTime();
      this._error = msg;
      this.updatePlaybackState("paused");
      this.notify();
      this.errorHandlers.forEach((fn) => fn(msg, resumeAt));
    }, { signal });
  }

  private clearTimer(key: "_eqDetachTimer" | "_spatialDetachTimer" | "_suspendTimer"): void {
    if (this[key] !== null) {
      window.clearTimeout(this[key]!);
      this[key] = null;
    }
  }

  private clearDetachTimers(): void {
    this.clearTimer("_eqDetachTimer");
    this.clearTimer("_spatialDetachTimer");
  }

  private applyParam(param: AudioParam, target: number, timeConstant: number): void {
    if (!Number.isFinite(target)) return;
    if (!this.ctx || this.ctx.state !== "running") {
      try { if (this.ctx) param.cancelScheduledValues(this.ctx.currentTime); } catch { /* ignore */ }
      param.value = target;
      return;
    }
    const now = this.ctx.currentTime;
    const holdable = param as AudioParam & { cancelAndHoldAtTime?: (t: number) => AudioParam };
    if (typeof holdable.cancelAndHoldAtTime === "function") {
      holdable.cancelAndHoldAtTime(now);
    } else {
      param.cancelScheduledValues(now);
      param.setValueAtTime(param.value, now);
    }
    param.setTargetAtTime(target, now, Math.max(0.005, timeConstant));
  }

  private computeEffectivePreampDb(): number {
    return computePreampGainDb(this.eqEnabled, this.eqBands, this.preampDb, this.autoHeadroom);
  }

  private syncPreampGain(): void {
    if (this.preampNode) this.applyParam(this.preampNode.gain, dbToLinear(this.computeEffectivePreampDb()), 0.018);
  }

  private resetVisualFft(): void {
    this.fftData.fill(0);
    this._fftNonZero = false;
    this._externalFftTs = 0;
    this._lastSampleMs = 0;
    this.rollingBass = 0.1;
    this.beatPulse = 0;
    Object.assign(this._lastFrame, { bass: 0, mid: 0, treble: 0, energy: 0, beatPulse: 0, fftActive: false });
  }

  private releaseGraph(): void {
    if (!this.ctx) return;
    this.cancelIdleSuspend();
    this.clearDetachTimers();
    tryDisconnect(this.sourceNode);
    void this.ctx.close();
    this.ctx = this.sourceNode = this.preampNode = this.limiterNode = null;
    this.stereoBus = this.splitterNode = this.mergerNode = this.spatialGains = this.gainNode = this.analyser = null;
    this.filters = [];
    this.pluginDspNodes = [];
    this._chainSignature = "";
    this._chainEqActive = this._chainSpatialActive = this._analyserConnected = false;
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.audio.load();
    this.createAudioElement();
  }

  private cancelIdleSuspend(): void { this.clearTimer("_suspendTimer"); }

  private scheduleIdleSuspend(): void {
    this.cancelIdleSuspend();
    this._suspendTimer = window.setTimeout(() => {
      this._suspendTimer = null;
      if (this.ctx?.state === "running" && !this.isPlaying()) void this.ctx.suspend();
    }, 2000);
  }

  private destroyHls(): void {
    const abort = this._abortPendingHls;
    this._abortPendingHls = null;
    abort?.();
    if (this.hls) {
      try { this.hls.destroy(); } catch { /* ignore */ }
      this.hls = null;
    }
  }

  private abortPendingPlay(): void {
    const abort = this._abortPendingPlay;
    this._abortPendingPlay = null;
    abort?.();
  }

  abortActiveLoad(keepMetadata = false): void { this.stop(keepMetadata); }

  private async ensureContextRunning(): Promise<void> {
    if (this.ctx?.state === "suspended") {
      try { await this.ctx.resume(); } catch { /* ignore */ }
    }
  }

  private ensureGraph(): void {
    this.cancelIdleSuspend();
    if (this.ctx?.state === "closed") this.ctx = null;
    if (this.ctx) {
      if (this.ctx.state === "suspended") void this.ctx.resume();
      return;
    }
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) { this._dspError = "Web Audio API unavailable"; return; }
    this.audio.volume = 1.0;
    this.audio.muted = false;
    let ctx: AudioContext;
    try { ctx = new AudioCtx({ latencyHint: "playback" }); }
    catch {
      try { ctx = new AudioCtx(); }
      catch {
        this.audio.volume = this.effectiveVolume();
        this.audio.muted = this.muted;
        this._dspError = "Could not initialize AudioContext";
        this.notify();
        return;
      }
    }
    let src: MediaElementAudioSourceNode;
    try { src = ctx.createMediaElementSource(this.audio); }
    catch {
      this.audio.volume = this.effectiveVolume();
      this.audio.muted = this.muted;
      void ctx.close();
      this._dspError = "Audio element already bound — reload track to re-attach EQ";
      this.notify();
      return;
    }
    this._dspError = null;
    this.ctx = ctx;
    this.sourceNode = src;
    this.preampNode = ctx.createGain();
    this.preampNode.gain.value = dbToLinear(this.computeEffectivePreampDb());
    this._chainSignature = "";
    this._chainEqActive = this._chainSpatialActive = this._analyserConnected = false;

    try {
      const gain = ctx.createGain();
      gain.channelCount = 2;
      gain.channelCountMode = "explicit";
      gain.channelInterpretation = "speakers";
      gain.gain.value = this.effectiveVolume();
      gain.connect(ctx.destination);
      this.gainNode = gain;

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 128;
      analyser.smoothingTimeConstant = 0.82;
      this.analyser = analyser;
      this.fftData = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
      this._lastFrame.fft = this.fftData;
      this.rewireChain(true);
      this.syncAnalyserTap();
    } catch {
      tryDisconnect(src);
      const gain = ctx.createGain();
      gain.gain.value = this.effectiveVolume();
      src.connect(gain);
      gain.connect(ctx.destination);
      this.gainNode = gain;
    }
    if (ctx.state === "suspended") void ctx.resume();
  }

  private isEqEffectivelyActive(): boolean {
    return this.eqEnabled && this.eqBands.some((g) => Math.abs(g) > 0.001);
  }

  private ensureEqNodes(): BiquadFilterNode[] {
    if (this.filters.length === EQ_FREQUENCIES.length) return this.filters;
    const ctx = this.ctx!;
    this.filters = EQ_FREQUENCIES.map((freq, idx) => {
      const f = ctx.createBiquadFilter();
      f.type = idx === 0 ? "lowshelf" : idx === EQ_FREQUENCIES.length - 1 ? "highshelf" : "peaking";
      f.frequency.value = freq;
      f.Q.value = 1.35;
      f.gain.value = this.eqEnabled ? (this.eqBands[idx] ?? 0) : 0;
      return f;
    });
    for (let i = 0; i < this.filters.length - 1; i++) this.filters[i].connect(this.filters[i + 1]);
    return this.filters;
  }

  private rebuildPluginDspNodes(): BiquadFilterNode[] {
    for (const node of this.pluginDspNodes) tryDisconnect(node);
    this.pluginDspNodes = [];
    if (!this.ctx || !this.pluginDspSpecs.length) return this.pluginDspNodes;
    const ctx = this.ctx;
    this.pluginDspNodes = this.pluginDspSpecs.slice(0, 12).map((spec) => {
      const node = ctx.createBiquadFilter();
      node.type = ALLOWED_BIQUAD_TYPES.has(spec.type) ? spec.type : "peaking";
      node.frequency.value = clamp(spec.frequency, 20, 20_000, 1000);
      if (typeof spec.Q === "number" && Number.isFinite(spec.Q)) node.Q.value = clamp(spec.Q, 0.1, 24, 1);
      if (typeof spec.gain === "number" && Number.isFinite(spec.gain)) node.gain.value = clamp(spec.gain, -18, 18, 0);
      return node;
    });
    for (let i = 0; i < this.pluginDspNodes.length - 1; i++) this.pluginDspNodes[i].connect(this.pluginDspNodes[i + 1]);
    return this.pluginDspNodes;
  }

  private ensureLimiterNode(): DynamicsCompressorNode {
    if (!this.limiterNode) {
      this.limiterNode = this.ctx!.createDynamicsCompressor();
      this.applyLimiterParams(this.limiterNode, this.limiterEnabled);
    }
    return this.limiterNode;
  }

  private ensureSpatialNodes(): void {
    if (this.stereoBus && this.splitterNode && this.mergerNode) return;
    const ctx = this.ctx!;
    const bus = ctx.createGain();
    bus.channelCount = 2;
    bus.channelCountMode = "explicit";
    bus.channelInterpretation = "speakers";
    const splitter = ctx.createChannelSplitter(2);
    const merger = ctx.createChannelMerger(2);
    const [dL, dR, cLR, cRL] = [0, 1, 2, 3].map((i) => {
      const g = ctx.createGain();
      g.gain.value = i < 2 ? 1 : 0;
      return g;
    }) as [GainNode, GainNode, GainNode, GainNode];
    bus.connect(splitter);
    splitter.connect(dL, 0); splitter.connect(cLR, 0);
    splitter.connect(dR, 1); splitter.connect(cRL, 1);
    dL.connect(merger, 0, 0); cRL.connect(merger, 0, 0);
    dR.connect(merger, 0, 1); cLR.connect(merger, 0, 1);
    this.stereoBus = bus; this.splitterNode = splitter; this.mergerNode = merger;
    this.spatialGains = [dL, dR, cLR, cRL];
  }

  private setSpatialValues(w: number, tc?: number): void {
    if (!this.spatialGains) return;
    const vals = [1 + w, 1 + w, -w, -w];
    this.spatialGains.forEach((g, i) => tc ? this.applyParam(g.gain, vals[i], tc) : (g.gain.value = vals[i]));
  }

  private rewireChain(initial = false): void {
    if (!this.ctx || !this.sourceNode || !this.gainNode) return;
    const wantEq = this.isEqEffectivelyActive() || this._eqDetachTimer !== null;
    const wantPlugin = this.pluginDspSpecs.length > 0;
    const wantLimiter = this.limiterEnabled;
    const wantSpatial = this.spatialWidth > 0.001 || this._spatialDetachTimer !== null;
    const sig = `${+wantEq}${wantPlugin ? this.pluginDspSpecs.length : 0}${+wantLimiter}${+wantSpatial}`;
    if (!initial && sig === this._chainSignature) return;

    tryDisconnect(this.sourceNode);
    tryDisconnect(this.preampNode);
    tryDisconnect(this.filters[this.filters.length - 1]);
    tryDisconnect(this.pluginDspNodes[this.pluginDspNodes.length - 1]);
    tryDisconnect(this.limiterNode);
    tryDisconnect(this.mergerNode);

    let cursor: AudioNode = this.sourceNode;
    const targetPreamp = dbToLinear(this.computeEffectivePreampDb());
    const smoothRewire = !initial && this.preampNode !== null && this.ctx.state === "running";
    if (this.preampNode) {
      if (smoothRewire) {
        const now = this.ctx.currentTime;
        this.preampNode.gain.cancelScheduledValues(now);
        this.preampNode.gain.setValueAtTime(0.0001, now);
      } else {
        this.preampNode.gain.value = targetPreamp;
      }
      cursor.connect(this.preampNode);
      cursor = this.preampNode;
    }
    if (wantEq) {
      const had = this.filters.length === EQ_FREQUENCIES.length;
      const filters = this.ensureEqNodes();
      if (initial || !had) filters.forEach((f, i) => (f.gain.value = this.eqEnabled ? (this.eqBands[i] ?? 0) : 0));
      cursor.connect(filters[0]);
      cursor = filters[filters.length - 1];
    }
    if (wantPlugin) {
      const nodes = this.pluginDspNodes.length === this.pluginDspSpecs.length ? this.pluginDspNodes : this.rebuildPluginDspNodes();
      if (nodes.length) { cursor.connect(nodes[0]); cursor = nodes[nodes.length - 1]; }
    }
    if (wantLimiter) {
      const limiter = this.ensureLimiterNode();
      this.applyLimiterParams(limiter, true);
      cursor.connect(limiter);
      cursor = limiter;
    }
    if (wantSpatial) {
      const had = Boolean(this.stereoBus && this.splitterNode && this.mergerNode);
      this.ensureSpatialNodes();
      if (initial || !had) this.setSpatialValues(this.spatialWidth * 0.25);
      cursor.connect(this.stereoBus!);
      cursor = this.mergerNode!;
    }
    cursor.connect(this.gainNode);
    if (smoothRewire && this.preampNode) {
      const now = this.ctx.currentTime;
      this.preampNode.gain.linearRampToValueAtTime(targetPreamp, now + 0.012);
    }
    this._chainSignature = sig;
    this._chainEqActive = wantEq;
    this._chainSpatialActive = wantSpatial;
  }

  private syncAnalyserTap(): void {
    if (!this.gainNode || !this.analyser) return;
    if (this._visualsActive && !this._analyserConnected) {
      try { this.gainNode.connect(this.analyser); this._analyserConnected = true; } catch { /* ignore */ }
    } else if (!this._visualsActive && this._analyserConnected) {
      tryDisconnect(this.gainNode, this.analyser);
      this._analyserConnected = false;
    }
  }

  setVisualsActive(active: boolean): void {
    if (this._visualsActive === active) return;
    this._visualsActive = active;
    if (active && this._hasActiveSrc && !this.embedActive && !this.ctx) this.ensureGraph();
    else this.syncAnalyserTap();
  }

  private effectiveVolume(): number { return (this.muted ? 0 : this.volume) * this.sleepFadeFactor; }

  private restoreGainToEffective(): void {
    if (!this.gainNode) return;
    const target = this.effectiveVolume();
    if (this.ctx) {
      const now = this.ctx.currentTime;
      try { this.gainNode.gain.cancelScheduledValues(now); } catch { /* ignore */ }
      this.gainNode.gain.setValueAtTime(target, now);
    } else {
      this.gainNode.gain.value = target;
    }
  }

  private cancelPendingFadeIn(): void {
    if (!this._pendingFadeIn) return;
    this._pendingFadeIn = false;
    this.restoreGainToEffective();
  }

  private applyLimiterParams(node: DynamicsCompressorNode, enabled: boolean): void {
    node.threshold.value = enabled ? -1.0 : 0.0;
    node.knee.value = enabled ? 6.0 : 0.0;
    node.ratio.value = enabled ? 12.0 : 1.0;
    node.attack.value = 0.003;
    node.release.value = 0.14;
  }

  private applyPlaybackRateToElement(): void {
    this.audio.defaultPlaybackRate = this.playbackRate;
    this.audio.playbackRate = this.playbackRate;
    const el = this.audio as HTMLAudioElement & { preservesPitch?: boolean; webkitPreservesPitch?: boolean };
    if ("preservesPitch" in el) el.preservesPitch = this.preservesPitch;
    if ("webkitPreservesPitch" in el) el.webkitPreservesPitch = this.preservesPitch;
  }

  setMediaHandlers(handlers: { onPlay?: () => void; onPause?: () => void; onNext?: () => void; onPrev?: () => void }): void {
    this.mediaActionHandlers = handlers;
    if (!("mediaSession" in navigator)) return;
    try {
      const ms = navigator.mediaSession;
      ms.setActionHandler("play", () => (this.mediaActionHandlers.onPlay ? this.mediaActionHandlers.onPlay() : void this.resume()));
      ms.setActionHandler("pause", () => (this.mediaActionHandlers.onPause ? this.mediaActionHandlers.onPause() : this.pause()));
      ms.setActionHandler("previoustrack", () => this.mediaActionHandlers.onPrev?.());
      ms.setActionHandler("nexttrack", () => this.mediaActionHandlers.onNext?.());
      ms.setActionHandler("seekto", (d) => { if (typeof d.seekTime === "number") this.seek(d.seekTime); });
      ms.setActionHandler("seekbackward", (d) => this.seek(Math.max(0, this.getCurrentTime() - (d.seekOffset ?? 10))));
      ms.setActionHandler("seekforward", (d) => this.seek(this.getCurrentTime() + (d.seekOffset ?? 10)));
    } catch { /* optional */ }
  }

  setMetadata(meta: { title: string; artist: string; album?: string; artwork?: string }): void {
    const key = `${meta.title}|${meta.artist}|${meta.artwork ?? ""}`;
    if (key === this._lastTrackKey) return;
    this._lastTrackKey = key;
    if (!("mediaSession" in navigator)) return;
    try {
      let artEntry: MediaImage[] = [];
      if (meta.artwork) {
        const pathLow = meta.artwork.split(/[?#]/)[0].toLowerCase();
        const inferredType = pathLow.endsWith(".png") ? "image/png"
          : pathLow.endsWith(".webp") ? "image/webp"
          : pathLow.endsWith(".avif") ? "image/avif"
          : pathLow.endsWith(".jpg") || pathLow.endsWith(".jpeg") ? "image/jpeg"
          : undefined;
        artEntry = [inferredType ? { src: meta.artwork, sizes: "512x512", type: inferredType } : { src: meta.artwork, sizes: "512x512" }];
      }
      navigator.mediaSession.metadata = new MediaMetadata({
        title: meta.title, artist: meta.artist, album: meta.album || "Cadence",
        artwork: artEntry,
      });
    } catch { /* optional */ }
  }

  private updatePlaybackState(state: MediaSessionPlaybackState): void {
    if (!("mediaSession" in navigator)) return;
    try { navigator.mediaSession.playbackState = state; } catch { /* optional */ }
  }

  private syncPositionState(force = false): void {
    if (!("mediaSession" in navigator)) return;
    const now = performance.now();
    if (!force && now - this._lastPosSyncMs < 10_000) return;
    const dur = this.getDuration();
    if (!Number.isFinite(dur) || dur <= 0) return;
    this._lastPosSyncMs = now;
    try {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: this.embedActive ? this.playbackRate : this.audio.playbackRate || 1,
        position: Math.min(this.getCurrentTime(), dur),
      });
    } catch { /* optional */ }
  }

  private destroyEmbed(): void {
    const abort = this._abortPendingEmbed;
    this._abortPendingEmbed = null;
    abort?.();
    if (this.embedMsgHandler && typeof window !== "undefined") {
      window.removeEventListener("message", this.embedMsgHandler);
      this.embedMsgHandler = null;
    }
    if (this.embedFrame) {
      try { this.embedFrame.remove(); } catch { /* ignore */ }
      this.embedFrame = null;
    }
    this.embedOrigin = "";
    this.embedActive = this.embedPlaying = this._embedPauseIntent = false;
    this.embedCurrentTime = this.embedDuration = this.embedLastTickPerfMs = 0;
  }

  private postEmbed(payload: Record<string, unknown>): void {
    if (!this.embedActive || !this.embedFrame?.contentWindow || !this.embedOrigin || this.embedOrigin === "*") return;
    try { this.embedFrame.contentWindow.postMessage({ target: "cadence-yt-embed", ...payload }, this.embedOrigin); }
    catch { /* ignore teardown race */ }
  }

  hasSource(): boolean { return this._hasActiveSrc; }
  isPlaying(): boolean { return this.embedActive ? this.embedPlaying && this._hasActiveSrc : !this.audio.paused && !this.audio.ended && this._hasActiveSrc; }
  getCurrentTime(): number {
    if (!this.embedActive) return this.audio.currentTime || 0;
    if (this.embedPlaying && !this._buffering && this.embedLastTickPerfMs > 0 && typeof performance !== "undefined") {
      const elapsed = Math.min(0.6, Math.max(0, (performance.now() - this.embedLastTickPerfMs) / 1000)) * this.playbackRate;
      const interp = this.embedCurrentTime + elapsed;
      return this.embedDuration > 0 ? Math.min(this.embedDuration, interp) : interp;
    }
    return this.embedCurrentTime;
  }
  getDuration(): number { const d = this.embedActive ? this.embedDuration : this.audio.duration; return Number.isFinite(d) && d > 0 ? d : 0; }

  async playStream(streamUrl: string, isHls = false, seekToSec = 0, isEmbed = false): Promise<void> {
    this.ensureAudioElement();
    const seq = ++this._playSeq;
    this._switching = true;
    this._loadingStream = true;
    const hadHls = this.hls !== null;
    this.cancelPendingFadeIn();
    this.abortPendingPlay();
    this.clearDetachTimers();
    this.destroyEmbed();
    if (!isEmbed && this.crossfadeSec > 0 && !this.audio.paused && this.gainNode && this.ctx && this.ctx.state === "running") {
      const now = this.ctx.currentTime;
      const fadeOutSec = Math.min(0.16, this.crossfadeSec * 0.08);
      this.gainNode.gain.cancelScheduledValues(now);
      this.gainNode.gain.setValueAtTime(this.gainNode.gain.value, now);
      this.gainNode.gain.linearRampToValueAtTime(0.001, now + fadeOutSec);
      await new Promise((r) => window.setTimeout(r, Math.round(fadeOutSec * 1000)));
      if (seq !== this._playSeq) {
        this.restoreGainToEffective();
        return;
      }
    }
    this.destroyHls();
    this.resetVisualFft();
    this.audio.pause();
    this.cancelIdleSuspend();
    if (!isEmbed) {
      this.ensureGraph();
      if (!this.ctx) { this.audio.volume = this.effectiveVolume(); this.audio.muted = this.muted; }
    } else {
      this.releaseGraph();
      this.resetVisualFft();
      this.audio.volume = this.effectiveVolume();
      this.audio.muted = this.muted;
    }
    this._pendingFadeIn = !isEmbed && this.crossfadeSec > 0;
    if (this._pendingFadeIn && this.gainNode && this.ctx) {
      const now = this.ctx.currentTime;
      this.gainNode.gain.cancelScheduledValues(now);
      this.gainNode.gain.setValueAtTime(0.001, now);
    }
    if (isHls || hadHls || isEmbed) { this.audio.removeAttribute("src"); this.audio.load(); }
    this.applyPlaybackRateToElement();
    this._hasActiveSrc = true;
    this._buffering = true;
    this._error = null;
    this.notify();
    this.notifyTime();

    try {
      if (isEmbed) { await this.playEmbedStream(seq, streamUrl, seekToSec); return; }
      const applyInitialSeek = () => {
        if (seekToSec > 1 && Number.isFinite(seekToSec)) {
          try {
            const dur = this.audio.duration;
            this.audio.currentTime = Math.max(0, Number.isFinite(dur) && dur > 2 ? Math.min(seekToSec, dur - 1) : seekToSec);
          } catch { /* wait until seekable */ }
        }
      };
      if (isHls) {
        let Hls: typeof HlsType;
        try { ({ default: Hls } = await import("hls.js/light")); }
        catch (err) {
          if (seq === this._playSeq) {
            this._switching = this._buffering = this._hasActiveSrc = false;
            this._error = `HLS player failed to load: ${err instanceof Error ? err.message : String(err)}`;
            this.notify();
          }
          throw err;
        }
        if (seq !== this._playSeq) return;
        if (Hls.isSupported()) {
          await this.playHlsStream(seq, Hls, streamUrl, seekToSec, applyInitialSeek);
          return;
        }
      }
      if (seq !== this._playSeq) return;
      await this.playProgressiveStream(seq, streamUrl, seekToSec, applyInitialSeek);
    } finally {
      if (seq === this._playSeq) this._loadingStream = false;
    }
  }

  private async playEmbedStream(seq: number, streamUrl: string, seekToSec: number): Promise<void> {
    if (typeof document === "undefined") {
      if (seq === this._playSeq) {
        this._switching = this._buffering = this._hasActiveSrc = false;
        this._error = "Embed playback unavailable in headless context";
        this.notify();
      }
      throw new Error("Embed playback unavailable in headless context");
    }
    let targetOrigin = "", embedSrc = streamUrl;
    const initialSeekInt = seekToSec > 1 && Number.isFinite(seekToSec) ? Math.floor(seekToSec) : 0;
    try {
      const parsed = new URL(streamUrl);
      if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") throw new Error("Disallowed embed origin");
      targetOrigin = parsed.origin;
      if (typeof window !== "undefined" && window.location?.origin) {
        parsed.searchParams.set("hostOrigin", window.location.origin);
      }
      if (initialSeekInt > 0) {
        parsed.searchParams.set("start", String(initialSeekInt));
      }
      parsed.searchParams.set("vol", String(Math.round(this.effectiveVolume() * 100)));
      parsed.searchParams.set("muted", this.muted ? "1" : "0");
      embedSrc = parsed.toString();
    } catch {
      if (seq === this._playSeq) {
        this._switching = this._buffering = this._hasActiveSrc = false;
        this._error = "Invalid loopback embed stream URL";
        this.notify();
      }
      throw new Error("Invalid loopback embed stream URL");
    }

    this.embedOrigin = targetOrigin;
    this.embedActive = true;
    this.embedPlaying = false;
    this._embedPauseIntent = false;
    this.embedCurrentTime = seekToSec > 0 ? seekToSec : 0;
    this.embedDuration = 0;
    this._switching = false;

    await new Promise<void>((resolve, reject) => {
      let settled = false, watchdog: number | null = null, readyNudge: number | null = null;
      let firstTickTime: number | null = null;
      const clearTimers = () => {
        if (watchdog !== null) { window.clearTimeout(watchdog); watchdog = null; }
        if (readyNudge !== null) { window.clearTimeout(readyNudge); readyNudge = null; }
      };
      const finishOk = () => {
        if (settled) return;
        settled = true; clearTimers();
        if (this._abortPendingEmbed === finishOk) this._abortPendingEmbed = null;
        resolve();
      };
      const finishErr = (msg: string) => {
        if (settled) return;
        settled = true; clearTimers();
        if (this._abortPendingEmbed === finishOk) this._abortPendingEmbed = null;
        this.destroyEmbed();
        this._hasActiveSrc = this._buffering = false;
        this._error = msg;
        this.notify();
        reject(new Error(msg));
      };
      this._abortPendingEmbed = finishOk;
      watchdog = window.setTimeout(() => {
        if (seq !== this._playSeq) return finishOk();
        finishErr(`YouTube embed timed out after ${Math.round(PLAY_START_TIMEOUT_MS / 1000)}s`);
      }, PLAY_START_TIMEOUT_MS);

      const onMessage = (ev: MessageEvent) => {
        if (seq !== this._playSeq || !this.embedActive || !this.embedOrigin || ev.origin !== this.embedOrigin) return;
        if (this.embedFrame?.contentWindow && ev.source !== this.embedFrame.contentWindow) return;
        const d = ev.data as { source?: string; kind?: string; currentTime?: number; duration?: number; playing?: boolean; buffering?: boolean; code?: number } | null;
        if (!d || d.source !== "cadence-yt-embed") return;
        if (typeof d.duration === "number" && Number.isFinite(d.duration) && d.duration > 0) this.embedDuration = d.duration;
        if (typeof d.currentTime === "number" && Number.isFinite(d.currentTime) && d.currentTime >= 0) {
          this.embedCurrentTime = d.currentTime;
          if (typeof performance !== "undefined") this.embedLastTickPerfMs = performance.now();
        }

        if (d.kind === "ready") {
          this.postEmbed({ action: "volume", volume: Math.round(this.effectiveVolume() * 100) });
          this.postEmbed({ action: "mute", muted: this.muted });
          if (Math.abs(this.playbackRate - 1) > 0.01) this.postEmbed({ action: "rate", rate: this.playbackRate });
          if (seekToSec > 1 && Number.isFinite(seekToSec) && Math.abs(seekToSec - initialSeekInt) >= 0.5) {
            this.postEmbed({ action: "seek", seconds: seekToSec });
          }
          if (this._embedPauseIntent) {
            this.embedPlaying = false;
            this._buffering = false;
            this.postEmbed({ action: "pause" });
            this.updatePlaybackState("paused");
            finishOk();
          } else {
            this.postEmbed({ action: "play" });
            if (readyNudge === null) {
              readyNudge = window.setTimeout(() => {
                readyNudge = null;
                if (!settled && seq === this._playSeq && this.embedActive && !this.embedPlaying && !this._embedPauseIntent) {
                  this.postEmbed({ action: "play" });
                }
              }, 2200);
            }
          }
          this.syncPositionState(true); this.notify(); this.notifyTime();
        } else if (d.kind === "state") {
          const isPlayingNow = Boolean(d.playing);
          const isBufferingNow = Boolean(d.buffering);
          if (isPlayingNow && this._embedPauseIntent) {
            this.embedPlaying = false;
            this._buffering = false;
            this.postEmbed({ action: "pause" });
            this.updatePlaybackState("paused");
            finishOk();
            this.notify();
            return;
          }
          this.embedPlaying = isPlayingNow;
          // Ignore transient pre-start unstarted(-1)/cued(5) non-buffering states before initial playback settles
          this._buffering = !settled && !isPlayingNow && !this._embedPauseIntent ? true : isBufferingNow;
          if (this.embedPlaying) { this._error = null; this.updatePlaybackState("playing"); finishOk(); }
          else if (!this._buffering) this.updatePlaybackState("paused");
          this.syncPositionState(true); this.notify(); this.notifyTime();
        } else if (d.kind === "time") {
          if (!settled && !this._embedPauseIntent && d.playing !== false) {
            if (firstTickTime === null) firstTickTime = this.embedCurrentTime;
            else if (this.embedCurrentTime > 0.15 && this.embedCurrentTime > firstTickTime + 0.15) {
              this.embedPlaying = true; this._buffering = false; this._error = null;
              this.updatePlaybackState("playing"); finishOk(); this.notify();
            }
          }
          this.syncPositionState(false); this.notifyTime();
        } else if (d.kind === "ended") {
          this.embedPlaying = this._buffering = false;
          this.updatePlaybackState("paused"); this.notify(); this.notifyTime();
          this.endedHandlers.forEach((fn) => fn());
        } else if (d.kind === "error") {
          const c = typeof d.code === "number" ? d.code : -1;
          const msg = c === 101 || c === 150 || c === 153 ? "YouTube embed blocked by video owner" : `YouTube embed error (${c})`;
          if (!settled) finishErr(msg);
          else {
            const resumeAt = this.getCurrentTime();
            this.destroyEmbed(); this._hasActiveSrc = this._buffering = false; this._error = msg;
            this.notify(); this.errorHandlers.forEach((fn) => fn(msg, resumeAt));
          }
        }
      };
      this.embedMsgHandler = onMessage;
      window.addEventListener("message", onMessage);
      const iframe = document.createElement("iframe");
      iframe.src = embedSrc;
      iframe.allow = "autoplay; encrypted-media";
      iframe.referrerPolicy = "strict-origin-when-cross-origin";
      iframe.setAttribute("aria-hidden", "true");
      iframe.tabIndex = -1;
      iframe.style.cssText = "position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;left:-9999px;top:-9999px;border:0;";
      this.embedFrame = iframe;
      document.body.appendChild(iframe);
    });
  }

  private async playHlsStream(
    seq: number, Hls: typeof HlsType, streamUrl: string, seekToSec: number, applyInitialSeek: () => void,
  ): Promise<void> {
    this._switching = false;
    await new Promise<void>((resolve, reject) => {
      const hls = new Hls({
        enableWorker: false, lowLatencyMode: false, backBufferLength: 4, maxBufferLength: 10,
        maxMaxBufferLength: 16, maxBufferSize: 4 * 1024 * 1024, startPosition: seekToSec > 1 ? seekToSec : -1,
        manifestLoadingTimeOut: 20_000, levelLoadingTimeOut: 20_000, fragLoadingTimeOut: 24_000,
        manifestLoadingMaxRetry: 3, fragLoadingMaxRetry: 3,
      });
      this.hls = hls;
      let settled = false, mediaRec = 0, netRec = 0, watchdog: number | null = null;
      const onMeta = () => { if (seq === this._playSeq && seekToSec > 1 && this.audio.currentTime < 1) applyInitialSeek(); };
      if (seekToSec > 1) this.audio.addEventListener("loadedmetadata", onMeta, { once: true });
      const clear = () => {
        if (watchdog !== null) { window.clearTimeout(watchdog); watchdog = null; }
        if (seekToSec > 1) this.audio.removeEventListener("loadedmetadata", onMeta);
      };
      const finishOk = () => {
        if (settled) return;
        settled = true; clear();
        if (this._abortPendingHls === finishOk) this._abortPendingHls = null;
        resolve();
      };
      const finishErr = (msg: string) => {
        if (settled) return;
        settled = true; clear();
        if (this._abortPendingHls === finishOk) this._abortPendingHls = null;
        this._hasActiveSrc = false; this._buffering = false; this._error = msg; this.notify();
        reject(new Error(msg));
      };
      this._abortPendingHls = finishOk;
      watchdog = window.setTimeout(() => {
        if (settled) return;
        if (seq !== this._playSeq) return finishOk();
        if (this._abortPendingHls === finishOk) this._abortPendingHls = null;
        this._switching = true; this._hasActiveSrc = false; this.destroyHls();
        this.audio.pause(); this.audio.removeAttribute("src"); this.audio.load();
        this._switching = false;
        finishErr(`HLS playback timed out after ${Math.round(PLAY_START_TIMEOUT_MS / 1000)}s`);
      }, PLAY_START_TIMEOUT_MS);

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (seq !== this._playSeq) return finishOk();
        this.applyPlaybackRateToElement();
        if (this.audio.readyState >= 1 && Number.isFinite(this.audio.duration)) applyInitialSeek();
        void this.ensureContextRunning().then(() => {
          if (seq !== this._playSeq) return finishOk();
          return this.audio.play().then(finishOk).catch((err) => {
            if (seq !== this._playSeq) return finishOk();
            const message = err instanceof Error ? err.message : String(err);
            const isAbortOrAutoplay =
              (err instanceof DOMException && (err.name === "AbortError" || err.name === "NotAllowedError"))
              || message.toLowerCase().includes("abort");
            if (isAbortOrAutoplay) {
              this.cancelPendingFadeIn();
              this._buffering = false;
              this.updatePlaybackState("paused");
              this.notify();
              finishOk();
            } else {
              this.cancelPendingFadeIn();
              if (this._abortPendingHls === finishOk) this._abortPendingHls = null;
              this.destroyHls();
              finishErr(message);
            }
          });
        });
      });

      hls.on(Hls.Events.ERROR, (_ev, data) => {
        if (seq !== this._playSeq) return finishOk();
        if (!data.fatal) return;
        if (!settled) {
          if (this._abortPendingHls === finishOk) this._abortPendingHls = null;
          this.destroyHls();
          return finishErr(`HLS stream error: ${data.details || data.type}`);
        }
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRec < 1) { mediaRec++; hls.recoverMediaError(); return; }
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && netRec < 1) { netRec++; hls.startLoad(); return; }
        const resumeAt = this.getCurrentTime();
        const msg = `HLS stream interrupted: ${data.details || data.type}`;
        this.destroyHls(); this._hasActiveSrc = false; this._buffering = false; this._error = msg; this.notify();
        this.errorHandlers.forEach((fn) => fn(msg, resumeAt));
      });
      hls.loadSource(streamUrl);
      hls.attachMedia(this.audio);
    });
  }

  private async playProgressiveStream(
    seq: number, streamUrl: string, seekToSec: number, applyInitialSeek: () => void,
  ): Promise<void> {
    this.audio.src = streamUrl;
    this.applyPlaybackRateToElement();
    this._switching = false;
    try {
      await new Promise<void>((resolve, reject) => {
        let done = false, watchdog: number | null = null;
        const onMeta = () => { if (seq === this._playSeq) applyInitialSeek(); };
        if (seekToSec > 1) this.audio.addEventListener("loadedmetadata", onMeta, { once: true });
        const clear = () => {
          if (watchdog !== null) { window.clearTimeout(watchdog); watchdog = null; }
          if (seekToSec > 1) this.audio.removeEventListener("loadedmetadata", onMeta);
        };
        const ok = () => { if (!done) { done = true; clear(); if (this._abortPendingPlay === ok) this._abortPendingPlay = null; resolve(); } };
        const fail = (err: Error) => { if (!done) { done = true; clear(); if (this._abortPendingPlay === ok) this._abortPendingPlay = null; reject(err); } };
        this._abortPendingPlay = ok;
        watchdog = window.setTimeout(() => {
          if (seq !== this._playSeq) return ok();
          this._switching = true; this._hasActiveSrc = false;
          this.audio.pause(); this.audio.removeAttribute("src"); this.audio.load();
          this._switching = false;
          fail(new Error(`Stream playback timed out after ${Math.round(PLAY_START_TIMEOUT_MS / 1000)}s`));
        }, PLAY_START_TIMEOUT_MS);
        void this.ensureContextRunning().then(() => {
          if (seq !== this._playSeq) return ok();
          return this.audio.play().then(ok).catch((err) => fail(err instanceof Error ? err : new Error(String(err))));
        });
      });
    } catch (err) {
      if (seq !== this._playSeq) return;
      this._buffering = false;
      const message = err instanceof Error ? err.message : String(err);
      const isAbort = (err instanceof DOMException && err.name === "AbortError") || message.toLowerCase().includes("abort");
      if (!isAbort) {
        this._hasActiveSrc = false;
        this._error = message; this.notify(); throw new Error(message);
      }
      this.notify();
    }
  }

  async resume(): Promise<boolean> {
    this.ensureAudioElement();
    const seq = this._playSeq;
    if (this.embedActive) {
      if (!this._hasActiveSrc) return false;
      this._embedPauseIntent = false;
      this.postEmbed({ action: "play" }); this.embedPlaying = true;
      if (typeof performance !== "undefined") this.embedLastTickPerfMs = performance.now();
      this.updatePlaybackState("playing"); this.notify();
      return true;
    }
    this.ensureGraph();
    await this.ensureContextRunning();
    if (seq !== this._playSeq || !this._hasActiveSrc) return false;
    this.applyPlaybackRateToElement();
    try {
      await this.audio.play();
      return seq === this._playSeq;
    } catch (err) {
      if (seq !== this._playSeq) return false;
      const isAbort = (err instanceof DOMException && err.name === "AbortError")
        || (err instanceof Error ? err.message : String(err)).toLowerCase().includes("abort");
      if (isAbort) return true;
      const resumeAt = this.getCurrentTime();
      this._error = "Stream expired while paused"; this.notify();
      this.errorHandlers.forEach((fn) => fn("Stream expired while paused", resumeAt));
      return false;
    }
  }

  pause(): void {
    this.cancelPendingFadeIn();
    if (this.embedActive) {
      this.embedCurrentTime = this.getCurrentTime();
      this.embedLastTickPerfMs = 0;
      this._embedPauseIntent = true;
      this.postEmbed({ action: "pause" }); this.embedPlaying = false;
      this._buffering = false;
      this.updatePlaybackState("paused"); this.notify();
      return;
    }
    this.audio.pause();
  }

  stop(keepMetadata = false): void {
    ++this._playSeq;
    this._switching = true;
    this._pendingFadeIn = false;
    this.restoreGainToEffective();
    this._loadingStream = this._hasActiveSrc = false;
    this.abortPendingPlay(); this.clearDetachTimers(); this.destroyEmbed(); this.destroyHls(); this.resetVisualFft();
    this.audio.pause(); this.audio.removeAttribute("src"); this.audio.load();
    this._switching = this._buffering = false;
    this._error = null;
    this.scheduleIdleSuspend();
    if (!keepMetadata) {
      this._lastTrackKey = "";
      this.updatePlaybackState("none");
      if ("mediaSession" in navigator) {
        try { navigator.mediaSession.metadata = null; } catch { /* optional */ }
      }
    }
    this.notify(); this.notifyTime();
  }

  seek(seconds: number): void {
    if (!Number.isFinite(seconds)) return;
    if (this.embedActive) {
      const clamped = this.embedDuration > 0 ? clamp(seconds, 0, this.embedDuration) : Math.max(0, seconds);
      this.embedCurrentTime = clamped;
      if (typeof performance !== "undefined") this.embedLastTickPerfMs = performance.now();
      this.postEmbed({ action: "seek", seconds: clamped });
      this.syncPositionState(true); this.notifyTime();
      return;
    }
    const dur = this.audio.duration;
    if (!Number.isFinite(dur) || dur <= 0) return;
    this.audio.currentTime = clamp(seconds, 0, dur);
    this.syncPositionState(true); this.notifyTime();
  }

  setVolume(nextVolume: number, muted = this.muted): void {
    this.volume = clamp(nextVolume, 0, 1);
    this.muted = muted;
    const target = this.effectiveVolume();
    if (this.embedActive) {
      this.postEmbed({ action: "volume", volume: Math.round(target * 100) });
      this.postEmbed({ action: "mute", muted });
      return;
    }
    if (this.gainNode && this.ctx) {
      this.audio.volume = 1.0; this.audio.muted = false;
      this.applyParam(this.gainNode.gain, target, 0.015);
    } else {
      this.audio.volume = target; this.audio.muted = muted;
    }
  }

  setSleepFadeFactor(factor: number): void {
    this.sleepFadeFactor = clamp(factor, 0, 1);
    const target = this.effectiveVolume();
    if (this.embedActive) {
      this.postEmbed({ action: "volume", volume: Math.round(target * 100) });
      this.postEmbed({ action: "mute", muted: this.muted });
      return;
    }
    if (this.gainNode && this.ctx) {
      this.audio.volume = 1.0;
      this.audio.muted = false;
      this.applyParam(this.gainNode.gain, target, 0.08);
    } else {
      this.audio.volume = target;
      this.audio.muted = this.muted;
    }
  }

  setEq(enabled: boolean, bands: number[], preampDb?: number, autoHeadroom?: boolean): void {
    this.eqEnabled = enabled;
    this.eqBands = EQ_FREQUENCIES.map((_, idx) => clamp(Number(bands[idx] ?? 0), -12, 12, 0));
    if (typeof preampDb === "number" && Number.isFinite(preampDb)) this.preampDb = clamp(preampDb, -12, 6, 0);
    if (typeof autoHeadroom === "boolean") this.autoHeadroom = autoHeadroom;
    const needsEq = this.isEqEffectivelyActive();
    if (!this.ctx) {
      if (this._hasActiveSrc && !this.embedActive) this.ensureGraph();
      this.notify();
      return;
    }
    this.syncPreampGain();
    if (needsEq) {
      this.clearTimer("_eqDetachTimer");
      this.rewireChain();
      this.filters.forEach((node, idx) => this.applyParam(node.gain, this.eqBands[idx] ?? 0, 0.018));
    } else if (this._chainEqActive && this.filters.length === EQ_FREQUENCIES.length) {
      this.filters.forEach((node) => this.applyParam(node.gain, 0, 0.018));
      this.clearTimer("_eqDetachTimer");
      this._eqDetachTimer = window.setTimeout(() => { this._eqDetachTimer = null; this.rewireChain(); }, 120);
    }
    this.notify();
  }

  setPluginDspChain(specs: PluginDspFilterSpec[]): void {
    const sanitized: PluginDspFilterSpec[] = [];
    for (const spec of specs) {
      if (!spec || typeof spec.type !== "string" || !ALLOWED_BIQUAD_TYPES.has(spec.type)) continue;
      if (typeof spec.frequency !== "number" || !Number.isFinite(spec.frequency)) continue;
      const clean: PluginDspFilterSpec = { type: spec.type, frequency: clamp(spec.frequency, 20, 20_000, 1000) };
      if (typeof spec.Q === "number" && Number.isFinite(spec.Q)) clean.Q = clamp(spec.Q, 0.1, 24, 1);
      if (typeof spec.gain === "number" && Number.isFinite(spec.gain)) clean.gain = clamp(spec.gain, -18, 18, 0);
      sanitized.push(clean);
      if (sanitized.length >= 12) break;
    }
    const prev = this.pluginDspSpecs;
    if (
      prev.length === sanitized.length &&
      prev.every((p, i) => {
        const n = sanitized[i];
        return p.type === n.type && p.frequency === n.frequency && p.Q === n.Q && p.gain === n.gain;
      }) &&
      (!this.ctx || this.pluginDspNodes.length === sanitized.length)
    ) {
      return;
    }
    this.pluginDspSpecs = sanitized;
    if (!this.ctx) return;
    this.rebuildPluginDspNodes();
    this._chainSignature = "";
    this.rewireChain();
  }

  feedExternalFft(bins: ArrayLike<number>): void {
    const n = Math.min(this.fftData.length, bins.length);
    let any = false;
    for (let i = 0; i < n; i++) {
      const v = clamp(Math.round(bins[i] || 0), 0, 255);
      this.fftData[i] = v;
      if (v > 0) any = true;
    }
    this.fftData.fill(0, n);
    this._fftNonZero = any;
    this._externalFftTs = performance.now();
  }

  setDspOptions(opts: {
    limiter?: boolean; spatialWidth?: number; playbackRate?: number;
    preservesPitch?: boolean; crossfadeSec?: number; preampDb?: number; autoHeadroom?: boolean;
  }): void {
    if (typeof opts.preampDb === "number" && Number.isFinite(opts.preampDb)) {
      this.preampDb = clamp(opts.preampDb, DSP_LIMITS.preampMin, DSP_LIMITS.preampMax); this.syncPreampGain();
    }
    if (typeof opts.autoHeadroom === "boolean") { this.autoHeadroom = opts.autoHeadroom; this.syncPreampGain(); }
    if (typeof opts.limiter === "boolean") {
      this.limiterEnabled = opts.limiter;
      if (!this.ctx && opts.limiter && this._hasActiveSrc && !this.embedActive) this.ensureGraph();
      else if (this.ctx) {
        if (this.limiterNode) this.applyLimiterParams(this.limiterNode, opts.limiter);
        this.rewireChain();
      }
    }
    if (typeof opts.spatialWidth === "number") {
      this.spatialWidth = clamp(opts.spatialWidth, 0, 1);
      if (!this.ctx && this.spatialWidth > 0.001 && this._hasActiveSrc && !this.embedActive) this.ensureGraph();
      if (this.ctx) {
        if (this.spatialWidth > 0.001) {
          this.clearTimer("_spatialDetachTimer");
          this.rewireChain();
          this.setSpatialValues(this.spatialWidth * 0.25, 0.02);
        } else if (this._chainSpatialActive) {
          this.setSpatialValues(0, 0.02);
          this.clearTimer("_spatialDetachTimer");
          this._spatialDetachTimer = window.setTimeout(() => { this._spatialDetachTimer = null; this.rewireChain(); }, 120);
        }
      }
    }
    if (typeof opts.playbackRate === "number") {
      this.playbackRate = clamp(opts.playbackRate, DSP_LIMITS.playbackRateMin, DSP_LIMITS.playbackRateMax, 1.0);
      if (this.embedActive) this.postEmbed({ action: "rate", rate: this.playbackRate });
      else this.applyPlaybackRateToElement();
      this.syncPositionState(true);
    }
    if (typeof opts.preservesPitch === "boolean") { this.preservesPitch = opts.preservesPitch; this.applyPlaybackRateToElement(); }
    if (typeof opts.crossfadeSec === "number") this.crossfadeSec = clamp(Math.round(opts.crossfadeSec), DSP_LIMITS.crossfadeMin, DSP_LIMITS.crossfadeMax);
    this.notify();
  }

  /** Read-only snapshot of the most recent FFT frame (avoids concurrent rAF sampler races). */
  getLastAudioFrame(): AudioAnalysisFrame {
    return this._lastFrame;
  }

  getDspMode(): { mode: DspMode; note: string } {
    if (this.embedActive) {
      return { mode: "embed-unavailable", note: "Playing via YouTube IFrame Embed — browser cross-origin isolation prevents Web Audio EQ on this stream." };
    }
    if (this._dspError) return { mode: "error", note: this._dspError };
    return { mode: "web-audio", note: "10-Band Web Audio biquad DSP active" };
  }

  getSnapshot(): AudioStateSnapshot {
    const dsp = this.getDspMode();
    return {
      playing: this.isPlaying(), buffering: this._buffering, currentTime: this.getCurrentTime(),
      duration: this.getDuration(), error: this._error, dspMode: dsp.mode, dspNote: dsp.note,
      effectivePreampDb: this.computeEffectivePreampDb(),
    };
  }

  sampleAudioFrame(dtSeconds: number): AudioAnalysisFrame {
    const frame = this._lastFrame;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (this._lastSampleMs > 0 && now - this._lastSampleMs < 12 && frame.fftActive) {
      return frame;
    }
    const elapsedDt = this._lastSampleMs > 0
      ? clamp((now - this._lastSampleMs) / 1000, 0.001, 0.1, 1 / 60)
      : clamp(dtSeconds, 0.001, 0.1, 1 / 60);
    this._lastSampleMs = now;

    const playing = this.isPlaying();
    const freshExternal = this.embedActive && playing && this._externalFftTs > 0 && now - this._externalFftTs < 350;
    if (this.analyser && this._analyserConnected && playing) {
      this.analyser.getByteFrequencyData(this.fftData);
      this._fftNonZero = true;
    } else if (freshExternal) {
      this._fftNonZero = true;
    } else if (this._fftNonZero) {
      let any = false;
      const idleDecay = Math.pow(0.85, elapsedDt * 60);
      for (let i = 0; i < this.fftData.length; i++) {
        const next = Math.floor(this.fftData[i] * idleDecay);
        this.fftData[i] = next;
        if (next > 0) any = true;
      }
      this._fftNonZero = any;
    } else {
      frame.bass = frame.mid = frame.treble = frame.energy = frame.beatPulse = this.beatPulse = 0;
      this.rollingBass = 0;
      frame.fftActive = false;
      return frame;
    }

    const len = this.fftData.length || 64;
    const bassEnd = Math.max(2, Math.floor(len * 0.14));
    const midEnd = Math.max(bassEnd + 2, Math.floor(len * 0.48));
    let bassSum = 0, midSum = 0, trebleSum = 0;
    for (let i = 0; i < len; i++) {
      const v = this.fftData[i] / 255;
      if (i < bassEnd) bassSum += v;
      else if (i < midEnd) midSum += v;
      else trebleSum += v;
    }
    const bass = bassSum / bassEnd;
    const mid = midSum / (midEnd - bassEnd);
    const treble = trebleSum / Math.max(1, len - midEnd);
    const bassDecay = Math.pow(0.92, elapsedDt * 60);
    this.rollingBass = this.rollingBass * bassDecay + bass * (1 - bassDecay);
    this.beatPulse = bass > this.rollingBass * 1.24 && bass > 0.28
      ? Math.min(1.0, this.beatPulse + (bass - this.rollingBass) * 1.8)
      : Math.max(0.0, this.beatPulse - elapsedDt * 2.4);

    frame.bass = bass; frame.mid = mid; frame.treble = treble;
    frame.energy = bass * 0.48 + mid * 0.34 + treble * 0.18;
    frame.beatPulse = this.beatPulse;
    frame.fftActive = true;
    frame.fft = this.fftData;
    return frame;
  }

  getLatestAudioFrame(): AudioAnalysisFrame { return this._lastFrame; }
  subscribe(fn: () => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  subscribeTime(fn: () => void): () => void { this.timeListeners.add(fn); return () => this.timeListeners.delete(fn); }
  onEnded(fn: () => void): () => void { this.endedHandlers.add(fn); return () => this.endedHandlers.delete(fn); }
  onError(fn: (msg: string, resumeTimeSec?: number) => void): () => void { this.errorHandlers.add(fn); return () => this.errorHandlers.delete(fn); }
  private notify(): void { this.listeners.forEach((fn) => fn()); }
  private notifyTime(): void { this.timeListeners.forEach((fn) => fn()); }

  dispose(): void {
    this.cancelIdleSuspend();
    this.clearDetachTimers();
    this.stop();
    this.audioAbort?.abort();
    this.audioAbort = null;
    tryDisconnect(this.sourceNode);
    if (this.ctx) { void this.ctx.close(); this.ctx = null; }
  }
}
