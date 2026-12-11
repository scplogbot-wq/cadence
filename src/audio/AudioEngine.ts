import type HlsType from "hls.js";
import { IS_ANDROID, stopNativePlaybackService, syncNativePlayback } from "../utils/platform";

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

const PLAY_START_TIMEOUT_MS = 24_000;

export interface AudioStateSnapshot {
  playing: boolean;
  buffering: boolean;
  currentTime: number;
  duration: number;
  error: string | null;
}

export class AudioEngine {
  private audio!: HTMLAudioElement;
  private audioAbort: AbortController | null = null;
  private hls: HlsType | null = null;
  private ctx: AudioContext | null = null;
  private sourceNode: MediaElementAudioSourceNode | null = null;
  private filters: BiquadFilterNode[] = [];
  private limiterNode: DynamicsCompressorNode | null = null;
  private stereoBus: GainNode | null = null;
  private splitterNode: ChannelSplitterNode | null = null;
  private mergerNode: ChannelMergerNode | null = null;
  private spatialDirectL: GainNode | null = null;
  private spatialDirectR: GainNode | null = null;
  private spatialCrossLR: GainNode | null = null;
  private spatialCrossRL: GainNode | null = null;
  private gainNode: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private fftData: Uint8Array<ArrayBuffer>;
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
  private limiterEnabled = !IS_ANDROID;
  private spatialWidth = 0;
  private playbackRate = 1.0;
  private preservesPitch = true;
  private crossfadeSec = 0;
  private sleepFadeFactor = 1.0;
  private duckFactor = 1.0;
  private volume = IS_ANDROID ? 1.0 : 0.85;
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
  private embedCurrentTime = 0;
  private embedDuration = 0;
  private embedMsgHandler: ((ev: MessageEvent) => void) | null = null;

  private listeners = new Set<() => void>();
  private timeListeners = new Set<() => void>();
  private endedHandlers = new Set<() => void>();
  private errorHandlers = new Set<(msg: string) => void>();
  private mediaActionHandlers: {
    onPlay?: () => void;
    onPause?: () => void;
    onNext?: () => void;
    onPrev?: () => void;
  } = {};

  private _buffering = false;
  private _error: string | null = null;
  private _lastTrackKey = "";
  private _meta: { title: string; artist: string; album: string; artwork: string } = {
    title: "",
    artist: "",
    album: "Cadence Beta",
    artwork: "",
  };
  private _switching = false;
  private _loadingStream = false;
  private _hasActiveSrc = false;
  private _suspendTimer: number | null = null;
  private _lastFrame: AudioAnalysisFrame;

  constructor() {
    this.fftData = new Uint8Array(new ArrayBuffer(64));
    this._lastFrame = {
      bass: 0,
      mid: 0,
      treble: 0,
      energy: 0,
      beatPulse: 0,
      fftActive: false,
      fft: this.fftData,
    };
    this.createAudioElement();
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
        if (this.crossfadeSec > 0 && this.gainNode && this.ctx) {
          const now = this.ctx.currentTime;
          const target = this.effectiveVolume();
          this.gainNode.gain.cancelScheduledValues(now);
          this.gainNode.gain.setValueAtTime(Math.min(0.02, target), now);
          this.gainNode.gain.linearRampToValueAtTime(
            target,
            now + Math.min(this.crossfadeSec, 6) * 0.45,
          );
        }
      }
      this.updatePlaybackState("playing");
      this.syncPositionState(true);
      this.notify();
    }, { signal });
    el.addEventListener("loadedmetadata", () => {
      this.applyPlaybackRateToElement();
    }, { signal });
    el.addEventListener("pause", () => {
      if (this._switching || !this._hasActiveSrc) return;
      if (!this._buffering) {
        this.scheduleIdleSuspend();
      }
      this.updatePlaybackState("paused");
      this.syncPositionState(true);
      this.notify();
    }, { signal });
    el.addEventListener("waiting", () => {
      this.cancelIdleSuspend();
      this._buffering = true;
      this.notify();
    }, { signal });
    el.addEventListener("canplay", () => {
      this.cancelIdleSuspend();
      this._buffering = false;
      this.notify();
    }, { signal });
    el.addEventListener("canplaythrough", () => {
      this.cancelIdleSuspend();
      if (this._buffering) {
        this._buffering = false;
        this.notify();
      }
    }, { signal });
    // High-frequency clock ticks only wake time subscribers (scrub bar & lyrics), never the whole app tree
    el.addEventListener("timeupdate", () => {
      if (this._buffering && !this.audio.paused && this.audio.currentTime > 0) {
        this._buffering = false;
        this.notify();
      }
      this.syncPositionState(false);
      this.notifyTime();
    }, { signal });
    el.addEventListener("durationchange", () => {
      this.syncPositionState(true);
      this.notify();
      this.notifyTime();
    }, { signal });
    el.addEventListener("ended", () => {
      this.scheduleIdleSuspend();
      this._buffering = false;
      this.notify();
      this.endedHandlers.forEach((fn) => fn());
    }, { signal });
    el.addEventListener("error", () => {
      if (this._switching || this._loadingStream || !this._hasActiveSrc) return;
      this._buffering = false;
      const errCode = this.audio.error?.code;
      const msg =
        errCode === 4
          ? "Audio format unsupported or stream expired"
          : errCode === 3
            ? "Audio decode error on this stream"
            : "Stream interrupted while buffering";
      this._error = msg;
      this.notify();
      this.errorHandlers.forEach((fn) => fn(msg));
    }, { signal });
  }

  private needsWebAudioGraph(): boolean {
    return (
      this.isEqEffectivelyActive() ||
      this.spatialWidth > 0.001 ||
      this.limiterEnabled ||
      (!IS_ANDROID && this._visualsActive) ||
      this.crossfadeSec > 0
    );
  }

  /**
   * Closes an unused Web Audio context and swaps to a clean HTMLAudioElement so
   * Chromium tears down the Web Audio render thread and native buffers when no DSP/FFT is active.
   */
  private releaseGraph(): void {
    if (!this.ctx) return;
    this.cancelIdleSuspend();
    if (this._eqDetachTimer !== null) {
      window.clearTimeout(this._eqDetachTimer);
      this._eqDetachTimer = null;
    }
    if (this._spatialDetachTimer !== null) {
      window.clearTimeout(this._spatialDetachTimer);
      this._spatialDetachTimer = null;
    }
    try {
      this.sourceNode?.disconnect();
    } catch {
      // Ignore
    }
    void this.ctx.close();
    this.ctx = null;
    this.sourceNode = null;
    this.filters = [];
    this.limiterNode = null;
    this.stereoBus = null;
    this.splitterNode = null;
    this.mergerNode = null;
    this.spatialDirectL = null;
    this.spatialDirectR = null;
    this.spatialCrossLR = null;
    this.spatialCrossRL = null;
    this.gainNode = null;
    this.analyser = null;
    this._chainSignature = "";
    this._chainEqActive = false;
    this._chainSpatialActive = false;
    this._analyserConnected = false;

    const old = this.audio;
    old.pause();
    old.removeAttribute("src");
    old.load();
    this.createAudioElement();
  }

  private cancelIdleSuspend(): void {
    if (this._suspendTimer !== null) {
      window.clearTimeout(this._suspendTimer);
      this._suspendTimer = null;
    }
  }

  // Suspend Web Audio graph after 2s of silence so the OS audio thread burns 0% CPU when paused
  private scheduleIdleSuspend(): void {
    this.cancelIdleSuspend();
    this._suspendTimer = window.setTimeout(() => {
      this._suspendTimer = null;
      if (this.ctx && this.ctx.state === "running" && !this.isPlaying()) {
        void this.ctx.suspend();
      }
    }, 2000);
  }

  private destroyHls(): void {
    if (this._abortPendingHls) {
      const abort = this._abortPendingHls;
      this._abortPendingHls = null;
      abort();
    }
    if (this.hls) {
      try {
        this.hls.destroy();
      } catch {
        // Ignore cleanup errors
      }
      this.hls = null;
    }
  }

  private abortPendingPlay(): void {
    if (this._abortPendingPlay) {
      const abort = this._abortPendingPlay;
      this._abortPendingPlay = null;
      abort();
    }
    if (this._abortPendingEmbed) {
      const abort = this._abortPendingEmbed;
      this._abortPendingEmbed = null;
      abort();
    }
  }

  private destroyEmbed(): void {
    if (this.embedMsgHandler) {
      window.removeEventListener("message", this.embedMsgHandler);
      this.embedMsgHandler = null;
    }
    if (this.embedFrame) {
      try {
        this.embedFrame.remove();
      } catch {
        // Ignore
      }
      this.embedFrame = null;
    }
    this.embedOrigin = "";
    this.embedActive = false;
    this.embedPlaying = false;
    this.embedCurrentTime = 0;
    this.embedDuration = 0;
  }

  private postEmbed(msg: Record<string, unknown>): void {
    const win = this.embedFrame?.contentWindow;
    if (!win || !this.embedActive) return;
    try {
      win.postMessage({ target: "cadence-yt-embed", ...msg }, this.embedOrigin || "*");
    } catch {
      // Ignore cross-origin postMessage failures during iframe teardown
    }
  }

  abortActiveLoad(keepService = false): void {
    this.stop(keepService);
  }

  private async ensureContextRunning(timeoutMs = 450): Promise<boolean> {
    if (!this.ctx) return true;
    if (this.ctx.state === "running") return true;
    if (this.ctx.state === "suspended") {
      let timer: number | null = null;
      try {
        await Promise.race([
          this.ctx.resume().catch(() => undefined),
          new Promise<void>((resolve) => {
            timer = window.setTimeout(resolve, timeoutMs);
          }),
        ]);
      } catch {
        // Ignore resume failure
      } finally {
        if (timer !== null) window.clearTimeout(timer);
      }
    }
    return (this.ctx?.state as AudioContextState | undefined) === "running";
  }

  primeFromUserGesture(): void {
    if (this.embedActive) return;
    if (this.needsWebAudioGraph()) {
      this.ensureGraph();
    }
    if (this.ctx && this.ctx.state === "suspended") {
      void this.ctx.resume().catch(() => undefined);
    }
  }

  private ensureGraph(): void {
    if (this.embedActive) return;
    this.cancelIdleSuspend();
    if (this.ctx && this.ctx.state === "closed") {
      this.ctx = null;
    }
    if (this.ctx) {
      if (this.ctx.state === "suspended") {
        void this.ctx.resume();
      }
      return;
    }
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    // Reset element volume to unity so gainNode is the sole volume authority (avoids squared volume or permanent mute)
    this.audio.volume = 1.0;
    this.audio.muted = false;

    // Request larger OS playback buffer (~40ms vs ~10ms interactive) to cut WASAPI thread wakeups ~3-4x
    let ctx: AudioContext;
    try {
      ctx = new AudioCtx({ latencyHint: "playback" });
    } catch {
      try {
        ctx = new AudioCtx();
      } catch {
        this.audio.volume = this.effectiveVolume();
        this.audio.muted = this.muted;
        return;
      }
    }
    let src: MediaElementAudioSourceNode;
    try {
      src = ctx.createMediaElementSource(this.audio);
    } catch {
      this.audio.volume = this.effectiveVolume();
      this.audio.muted = this.muted;
      void ctx.close();
      return;
    }
    this.ctx = ctx;
    this.sourceNode = src;
    this._chainSignature = "";
    this._chainEqActive = false;
    this._chainSpatialActive = false;
    this._analyserConnected = false;

    try {
      // Explicit stereo speaker upmix on gainNode guarantees identical mono->stereo upmix even when M/S matrix is inactive
      const gain = ctx.createGain();
      gain.channelCount = 2;
      gain.channelCountMode = "explicit";
      gain.channelInterpretation = "speakers";
      gain.gain.value = this.effectiveVolume();
      gain.connect(ctx.destination);
      this.gainNode = gain;

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 128; // 64 frequency bins
      analyser.smoothingTimeConstant = 0.82;
      this.analyser = analyser;
      this.fftData = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
      this._lastFrame.fft = this.fftData;

      this.rewireChain(true);
      this.syncAnalyserTap();
    } catch {
      try {
        src.disconnect();
      } catch {
        // Ignore partial graph disconnect errors
      }
      const gain = ctx.createGain();
      gain.gain.value = this.effectiveVolume();
      src.connect(gain);
      gain.connect(ctx.destination);
      this.gainNode = gain;
    }
    if (ctx.state === "suspended") {
      void ctx.resume();
    }
  }

  private isEqEffectivelyActive(): boolean {
    return this.eqEnabled && this.eqBands.some((g) => Math.abs(g) > 0.001);
  }

  private ensureEqNodes(): BiquadFilterNode[] {
    if (this.filters.length === EQ_FREQUENCIES.length) return this.filters;
    const ctx = this.ctx!;
    this.filters = EQ_FREQUENCIES.map((freq, index) => {
      const f = ctx.createBiquadFilter();
      f.type =
        index === 0
          ? "lowshelf"
          : index === EQ_FREQUENCIES.length - 1
            ? "highshelf"
            : "peaking";
      f.frequency.value = freq;
      f.Q.value = 1.35;
      f.gain.value = 0;
      return f;
    });
    for (let i = 0; i < this.filters.length - 1; i++) {
      this.filters[i].connect(this.filters[i + 1]);
    }
    return this.filters;
  }

  private ensureLimiterNode(): DynamicsCompressorNode {
    if (this.limiterNode) return this.limiterNode;
    const limiter = this.ctx!.createDynamicsCompressor();
    this.applyLimiterParams(limiter, this.limiterEnabled);
    this.limiterNode = limiter;
    return limiter;
  }

  private ensureSpatialNodes(): void {
    if (this.stereoBus && this.splitterNode && this.mergerNode) return;
    const ctx = this.ctx!;
    const stereoBus = ctx.createGain();
    stereoBus.channelCount = 2;
    stereoBus.channelCountMode = "explicit";
    stereoBus.channelInterpretation = "speakers";

    const splitter = ctx.createChannelSplitter(2);
    const merger = ctx.createChannelMerger(2);
    const directL = ctx.createGain();
    const directR = ctx.createGain();
    const crossLR = ctx.createGain();
    const crossRL = ctx.createGain();
    directL.gain.value = 1;
    directR.gain.value = 1;
    crossLR.gain.value = 0;
    crossRL.gain.value = 0;

    stereoBus.connect(splitter);
    splitter.connect(directL, 0);
    splitter.connect(crossLR, 0);
    splitter.connect(directR, 1);
    splitter.connect(crossRL, 1);
    directL.connect(merger, 0, 0);
    crossRL.connect(merger, 0, 0);
    directR.connect(merger, 0, 1);
    crossLR.connect(merger, 0, 1);

    this.stereoBus = stereoBus;
    this.splitterNode = splitter;
    this.mergerNode = merger;
    this.spatialDirectL = directL;
    this.spatialDirectR = directR;
    this.spatialCrossLR = crossLR;
    this.spatialCrossRL = crossRL;
  }

  private rewireChain(initial = false): void {
    if (!this.ctx || !this.sourceNode || !this.gainNode) return;

    const wantEq = this.isEqEffectivelyActive() || this._eqDetachTimer !== null;
    const wantLimiter = this.limiterEnabled;
    const wantSpatial = this.spatialWidth > 0.001 || this._spatialDetachTimer !== null;
    const sig = `${wantEq ? 1 : 0}${wantLimiter ? 1 : 0}${wantSpatial ? 1 : 0}`;
    if (!initial && sig === this._chainSignature) return;

    // Disconnect only upstream links (gainNode -> destination stays permanently connected)
    try {
      this.sourceNode.disconnect();
    } catch {
      // Ignore
    }
    if (this.filters.length === EQ_FREQUENCIES.length) {
      try {
        this.filters[this.filters.length - 1].disconnect();
      } catch {
        // Ignore
      }
    }
    if (this.limiterNode) {
      try {
        this.limiterNode.disconnect();
      } catch {
        // Ignore
      }
    }
    if (this.mergerNode) {
      try {
        this.mergerNode.disconnect();
      } catch {
        // Ignore
      }
    }

    let cursor: AudioNode = this.sourceNode;

    if (wantEq) {
      const filters = this.ensureEqNodes();
      if (initial) {
        for (let i = 0; i < filters.length; i++) {
          filters[i].gain.value = this.eqEnabled ? this.eqBands[i] ?? 0 : 0;
        }
      }
      cursor.connect(filters[0]);
      cursor = filters[filters.length - 1];
    }

    if (wantLimiter) {
      const limiter = this.ensureLimiterNode();
      this.applyLimiterParams(limiter, true);
      cursor.connect(limiter);
      cursor = limiter;
    }

    if (wantSpatial) {
      this.ensureSpatialNodes();
      if (
        initial &&
        this.spatialDirectL &&
        this.spatialDirectR &&
        this.spatialCrossLR &&
        this.spatialCrossRL
      ) {
        const w = this.spatialWidth * 0.25;
        this.spatialDirectL.gain.value = 1 + w;
        this.spatialDirectR.gain.value = 1 + w;
        this.spatialCrossLR.gain.value = -w;
        this.spatialCrossRL.gain.value = -w;
      }
      cursor.connect(this.stereoBus!);
      cursor = this.mergerNode!;
    }

    cursor.connect(this.gainNode);
    this._chainSignature = sig;
    this._chainEqActive = wantEq;
    this._chainSpatialActive = wantSpatial;
  }

  private syncAnalyserTap(): void {
    if (!this.gainNode || !this.analyser) return;
    if (this._visualsActive && !this._analyserConnected) {
      try {
        this.gainNode.connect(this.analyser);
        this._analyserConnected = true;
      } catch {
        // Ignore
      }
    } else if (!this._visualsActive && this._analyserConnected) {
      try {
        this.gainNode.disconnect(this.analyser);
      } catch {
        // Ignore
      }
      this._analyserConnected = false;
    }
  }

  setVisualsActive(active: boolean): void {
    if (this._visualsActive === active) return;
    this._visualsActive = active;
    if (active && this._hasActiveSrc && !this.ctx && this.needsWebAudioGraph()) {
      this.ensureGraph();
    } else {
      this.syncAnalyserTap();
    }
  }

  private effectiveVolume(): number {
    return (this.muted ? 0 : this.volume) * this.sleepFadeFactor * this.duckFactor;
  }

  setDuckFactor(factor: number): void {
    this.duckFactor = Math.max(0.1, Math.min(1, factor));
    const target = this.effectiveVolume();
    if (this.embedActive) {
      this.postEmbed({ action: "volume", volume: Math.round(target * 100) });
      return;
    }
    if (this.gainNode && this.ctx) {
      this.audio.volume = 1.0;
      const now = this.ctx.currentTime;
      this.gainNode.gain.cancelScheduledValues(now);
      this.gainNode.gain.setTargetAtTime(target, now, 0.04);
    } else {
      this.audio.volume = target;
    }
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
    const el = this.audio as HTMLAudioElement & {
      preservesPitch?: boolean;
      webkitPreservesPitch?: boolean;
    };
    if ("preservesPitch" in el) el.preservesPitch = this.preservesPitch;
    if ("webkitPreservesPitch" in el) el.webkitPreservesPitch = this.preservesPitch;
  }

  setMediaHandlers(handlers: {
    onPlay?: () => void;
    onPause?: () => void;
    onNext?: () => void;
    onPrev?: () => void;
  }): void {
    this.mediaActionHandlers = handlers;
    if (!("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.setActionHandler("play", () => {
        if (this.mediaActionHandlers.onPlay) this.mediaActionHandlers.onPlay();
        else void this.resume();
      });
      navigator.mediaSession.setActionHandler("pause", () => {
        if (this.mediaActionHandlers.onPause) this.mediaActionHandlers.onPause();
        else this.pause();
      });
      navigator.mediaSession.setActionHandler("previoustrack", () => {
        this.mediaActionHandlers.onPrev?.();
      });
      navigator.mediaSession.setActionHandler("nexttrack", () => {
        this.mediaActionHandlers.onNext?.();
      });
      navigator.mediaSession.setActionHandler("seekto", (details) => {
        if (typeof details.seekTime === "number") {
          this.seek(details.seekTime);
        }
      });
      navigator.mediaSession.setActionHandler("seekbackward", (details) => {
        this.seek(Math.max(0, this.audio.currentTime - (details.seekOffset ?? 10)));
      });
      navigator.mediaSession.setActionHandler("seekforward", (details) => {
        this.seek(this.audio.currentTime + (details.seekOffset ?? 10));
      });
    } catch {
      // Optional
    }
  }

  setMetadata(meta: { title: string; artist: string; album?: string; artwork?: string }): void {
    this._meta = {
      title: meta.title,
      artist: meta.artist,
      album: meta.album || "Cadence Beta",
      artwork: meta.artwork || "",
    };
    const key = `${meta.title}|${meta.artist}|${meta.artwork ?? ""}`;
    if (key === this._lastTrackKey) return;
    this._lastTrackKey = key;
    this.pushNativePlayback(this.isPlaying());
    if (!("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: meta.title,
        artist: meta.artist,
        album: meta.album || "Cadence Beta",
        artwork: meta.artwork
          ? [{ src: meta.artwork, sizes: "512x512", type: "image/jpeg" }]
          : [],
      });
    } catch {
      // Optional
    }
  }

  private pushNativePlayback(playing: boolean): void {
    if (!this._meta.title) return;
    const rawDur = this.embedActive ? this.embedDuration : this.audio.duration;
    const rawPos = this.embedActive ? this.embedCurrentTime : this.audio.currentTime;
    const dur = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0;
    const pos = Number.isFinite(rawPos) && rawPos > 0 ? rawPos : 0;
    const rate = this.embedActive ? this.playbackRate : this.audio.playbackRate || this.playbackRate || 1;
    syncNativePlayback({
      title: this._meta.title,
      artist: this._meta.artist,
      album: this._meta.album,
      artworkUrl: this._meta.artwork,
      playing,
      positionMs: pos * 1000,
      durationMs: dur * 1000,
      playbackRate: rate,
    });
  }

  private updatePlaybackState(state: MediaSessionPlaybackState): void {
    if (state === "none") {
      stopNativePlaybackService();
    } else {
      this.pushNativePlayback(state === "playing");
    }
    if (!("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.playbackState = state;
    } catch {
      // Optional
    }
  }

  private syncPositionState(force = false): void {
    const now = performance.now();
    if (!force && now - this._lastPosSyncMs < 10_000) return;
    const dur = this.embedActive ? this.embedDuration : this.audio.duration;
    const pos = this.embedActive ? this.embedCurrentTime : this.audio.currentTime;
    if (!Number.isFinite(dur) || dur <= 0) return;
    this._lastPosSyncMs = now;
    if (force && this._meta.title && this._hasActiveSrc) {
      this.pushNativePlayback(this.isPlaying());
    }
    if (!("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: this.embedActive ? this.playbackRate : this.audio.playbackRate || 1,
        position: Math.min(pos || 0, dur),
      });
    } catch {
      // Optional
    }
  }

  hasSource(): boolean {
    return this._hasActiveSrc;
  }

  isPlaying(): boolean {
    if (!this._hasActiveSrc) return false;
    if (this.embedActive) return this.embedPlaying;
    return !this.audio.paused && !this.audio.ended;
  }

  getCurrentTime(): number {
    if (this.embedActive) return this.embedCurrentTime || 0;
    return this.audio.currentTime || 0;
  }

  getDuration(): number {
    const d = this.embedActive ? this.embedDuration : this.audio.duration;
    return Number.isFinite(d) && d > 0 ? d : 0;
  }

  /**
   * Starts playback of a progressive stream, an HLS playlist (via lazily loaded hls.js),
   * or a loopback YouTube IFrame Embed stream (isEmbed = true).
   */
  async playStream(streamUrl: string, isHls = false, seekToSec = 0, isEmbed = false): Promise<void> {
    const seq = ++this._playSeq;
    this._switching = true;
    this._loadingStream = true;
    const hadHls = this.hls !== null;
    this.abortPendingPlay();
    this.destroyHls();
    this.destroyEmbed();
    this.audio.pause();
    this.cancelIdleSuspend();
    if (!isEmbed && this.needsWebAudioGraph()) {
      this.ensureGraph();
    } else {
      this.releaseGraph();
      this.audio.volume = this.effectiveVolume();
      this.audio.muted = this.muted;
    }
    if (!isEmbed && this.ctx) {
      const running = await this.ensureContextRunning(450);
      if (seq !== this._playSeq) return;
      if (!running && this.ctx && this.ctx.state !== "running") {
        this.releaseGraph();
        this.audio.volume = this.effectiveVolume();
        this.audio.muted = this.muted;
      }
    }
    this._pendingFadeIn = !isEmbed && this.crossfadeSec > 0;
    // Skip redundant synchronous load() reset before progressive src swap to cut pipeline teardown stutter
    if (isHls || hadHls || isEmbed) {
      this.audio.removeAttribute("src");
      this.audio.load();
    }
    this.applyPlaybackRateToElement();

    this._hasActiveSrc = true;
    this._buffering = true;
    this._error = null;
    this.notify();
    this.notifyTime();

    if (isEmbed) {
      try {
        if (typeof document === "undefined") {
          throw new Error("Embed playback unavailable in headless context");
        }
        let targetOrigin = "*";
        try {
          targetOrigin = new URL(streamUrl).origin;
        } catch {
          targetOrigin = "*";
        }
        this.embedOrigin = targetOrigin;
        this.embedActive = true;
        this.embedPlaying = false;
        this.embedCurrentTime = seekToSec > 0 ? seekToSec : 0;
        this.embedDuration = 0;
        this._switching = false;

        await new Promise<void>((resolve, reject) => {
          let settled = false;
          let watchdog: number | null = null;
          const clearWatchdog = () => {
            if (watchdog !== null) {
              window.clearTimeout(watchdog);
              watchdog = null;
            }
          };
          const finishOk = () => {
            if (settled) return;
            settled = true;
            clearWatchdog();
            if (this._abortPendingEmbed === finishOk) this._abortPendingEmbed = null;
            resolve();
          };
          const finishErr = (msg: string) => {
            if (settled) return;
            settled = true;
            clearWatchdog();
            if (this._abortPendingEmbed === finishOk) this._abortPendingEmbed = null;
            this.destroyEmbed();
            this._hasActiveSrc = false;
            this._buffering = false;
            this._error = msg;
            this.notify();
            reject(new Error(msg));
          };
          this._abortPendingEmbed = finishOk;

          watchdog = window.setTimeout(() => {
            if (seq !== this._playSeq) {
              finishOk();
              return;
            }
            finishErr(`YouTube embed timed out after ${Math.round(PLAY_START_TIMEOUT_MS / 1000)}s`);
          }, PLAY_START_TIMEOUT_MS);

          const onMessage = (ev: MessageEvent) => {
            if (seq !== this._playSeq || !this.embedActive) return;
            if (this.embedOrigin !== "*" && ev.origin !== this.embedOrigin) return;
            const data = ev.data as {
              source?: string;
              kind?: string;
              currentTime?: number;
              duration?: number;
              playing?: boolean;
              buffering?: boolean;
              code?: number;
            } | null;
            if (!data || data.source !== "cadence-yt-embed") return;

            if (typeof data.duration === "number" && Number.isFinite(data.duration) && data.duration > 0) {
              this.embedDuration = data.duration;
            }
            if (typeof data.currentTime === "number" && Number.isFinite(data.currentTime) && data.currentTime >= 0) {
              this.embedCurrentTime = data.currentTime;
            }

            if (data.kind === "ready") {
              this.postEmbed({ action: "volume", volume: Math.round(this.effectiveVolume() * 100) });
              this.postEmbed({ action: "mute", muted: this.muted });
              if (Math.abs(this.playbackRate - 1) > 0.01) {
                this.postEmbed({ action: "rate", rate: this.playbackRate });
              }
              if (seekToSec > 1 && Number.isFinite(seekToSec)) {
                this.postEmbed({ action: "seek", seconds: seekToSec });
              }
              this.postEmbed({ action: "play" });
              this._buffering = false;
              this.embedPlaying = true;
              this.updatePlaybackState("playing");
              this.syncPositionState(true);
              this.notify();
              this.notifyTime();
              finishOk();
            } else if (data.kind === "state") {
              this.embedPlaying = Boolean(data.playing);
              this._buffering = Boolean(data.buffering);
              if (this.embedPlaying) {
                this._error = null;
                this.updatePlaybackState("playing");
                finishOk();
              } else if (!this._buffering) {
                this.updatePlaybackState("paused");
              }
              this.syncPositionState(true);
              this.notify();
              this.notifyTime();
            } else if (data.kind === "time") {
              this.syncPositionState(false);
              this.notifyTime();
            } else if (data.kind === "ended") {
              this.embedPlaying = false;
              this._buffering = false;
              this.updatePlaybackState("paused");
              this.notify();
              this.notifyTime();
              this.endedHandlers.forEach((fn) => fn());
            } else if (data.kind === "error") {
              const code = typeof data.code === "number" ? data.code : -1;
              const msg =
                code === 101 || code === 150 || code === 153
                  ? "YouTube embed blocked by video owner"
                  : `YouTube embed error (${code})`;
              if (!settled) {
                finishErr(msg);
              } else {
                this.destroyEmbed();
                this._hasActiveSrc = false;
                this._buffering = false;
                this._error = msg;
                this.notify();
                this.errorHandlers.forEach((fn) => fn(msg));
              }
            }
          };

          this.embedMsgHandler = onMessage;
          window.addEventListener("message", onMessage);

          const iframe = document.createElement("iframe");
          iframe.src = streamUrl;
          iframe.allow = "autoplay; encrypted-media";
          iframe.referrerPolicy = "strict-origin-when-cross-origin";
          iframe.setAttribute("aria-hidden", "true");
          iframe.tabIndex = -1;
          iframe.style.cssText =
            "position:fixed;width:240px;height:135px;opacity:0.001;pointer-events:none;left:0;top:0;z-index:-1;border:0;";
          this.embedFrame = iframe;
          document.body.appendChild(iframe);
        });
      } finally {
        if (seq === this._playSeq) {
          this._loadingStream = false;
        }
      }
      return;
    }

    const applyInitialSeek = () => {
      if (seekToSec > 1 && Number.isFinite(seekToSec)) {
        try {
          const dur = this.audio.duration;
          const clamped = Number.isFinite(dur) && dur > 2 ? Math.min(seekToSec, dur - 1) : seekToSec;
          this.audio.currentTime = Math.max(0, clamped);
        } catch {
          // Ignore seek before seekable range ready
        }
      }
    };

    try {
    if (isHls) {
      // Lazy-load hls.js/light only when an HLS stream is requested (-223 KB JS & zero V8 worker isolate)
      let Hls: typeof HlsType;
      try {
        ({ default: Hls } = await import("hls.js/light"));
      } catch (err) {
        if (seq === this._playSeq) {
          this._switching = false;
          this._buffering = false;
          const message = err instanceof Error ? err.message : String(err);
          this._error = `HLS player failed to load: ${message}`;
          this.notify();
        }
        throw err;
      }
      if (seq !== this._playSeq) return;
      if (Hls.isSupported()) {
        this._switching = false;
        try {
          await new Promise<void>((resolve, reject) => {
            const hls = new Hls({
              enableWorker: false,
              lowLatencyMode: false,
              backBufferLength: 4,
              maxBufferLength: 10,
              maxMaxBufferLength: 16,
              maxBufferSize: 4 * 1024 * 1024,
              startPosition: seekToSec > 1 ? seekToSec : -1,
              manifestLoadingTimeOut: 20_000,
              levelLoadingTimeOut: 20_000,
              fragLoadingTimeOut: 24_000,
              manifestLoadingMaxRetry: 3,
              fragLoadingMaxRetry: 3,
            });
            this.hls = hls;

            let settled = false;
            let mediaRecoveryAttempts = 0;
            let netRecoveryAttempts = 0;
            let watchdog: number | null = null;
            const onHlsMeta = () => {
              if (seq === this._playSeq && seekToSec > 1 && this.audio.currentTime < 1) {
                applyInitialSeek();
              }
            };
            if (seekToSec > 1) {
              this.audio.addEventListener("loadedmetadata", onHlsMeta, { once: true });
            }
            const clearWatchdog = () => {
              if (watchdog !== null) {
                window.clearTimeout(watchdog);
                watchdog = null;
              }
              if (seekToSec > 1) {
                this.audio.removeEventListener("loadedmetadata", onHlsMeta);
              }
            };
            const finishOk = () => {
              if (settled) return;
              settled = true;
              clearWatchdog();
              if (this._abortPendingHls === finishOk) this._abortPendingHls = null;
              resolve();
            };
            const finishErr = (msg: string) => {
              if (settled) return;
              settled = true;
              clearWatchdog();
              if (this._abortPendingHls === finishOk) this._abortPendingHls = null;
              this._buffering = false;
              this._error = msg;
              this.notify();
              reject(new Error(msg));
            };
            this._abortPendingHls = finishOk;

            watchdog = window.setTimeout(() => {
              if (settled) return;
              if (seq !== this._playSeq) {
                finishOk();
                return;
              }
              if (this._abortPendingHls === finishOk) this._abortPendingHls = null;
              this._switching = true;
              this._hasActiveSrc = false;
              this.destroyHls();
              this.audio.pause();
              this.audio.removeAttribute("src");
              this.audio.load();
              this._switching = false;
              finishErr(`HLS playback timed out after ${Math.round(PLAY_START_TIMEOUT_MS / 1000)}s`);
            }, PLAY_START_TIMEOUT_MS);

            hls.on(Hls.Events.MANIFEST_PARSED, () => {
              if (seq !== this._playSeq) {
                finishOk();
                return;
              }
              this.applyPlaybackRateToElement();
              if (this.audio.readyState >= 1 && Number.isFinite(this.audio.duration)) {
                applyInitialSeek();
              }
              void this.ensureContextRunning().then(() => {
                if (seq !== this._playSeq) {
                  finishOk();
                  return;
                }
                return this.audio
                  .play()
                  .then(finishOk)
                  .catch((err) => {
                    if (seq !== this._playSeq) {
                      finishOk();
                      return;
                    }
                    const message = err instanceof Error ? err.message : String(err);
                    if (message.toLowerCase().includes("abort") && !this.audio.paused) {
                      finishOk();
                    } else {
                      if (this._abortPendingHls === finishOk) this._abortPendingHls = null;
                      this.destroyHls();
                      finishErr(message);
                    }
                  });
              });
            });

            hls.on(Hls.Events.ERROR, (_ev, data) => {
              if (seq !== this._playSeq) {
                finishOk();
                return;
              }
              if (!data.fatal) return;

              if (!settled) {
                if (this._abortPendingHls === finishOk) this._abortPendingHls = null;
                this.destroyHls();
                finishErr(`HLS stream error: ${data.details || data.type}`);
                return;
              }

              // Post-startup fatal HLS error: attempt in-place hls.js recovery before escalating
              if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveryAttempts < 1) {
                mediaRecoveryAttempts += 1;
                hls.recoverMediaError();
                return;
              }
              if (data.type === Hls.ErrorTypes.NETWORK_ERROR && netRecoveryAttempts < 1) {
                netRecoveryAttempts += 1;
                hls.startLoad();
                return;
              }

              const msg = `HLS stream interrupted: ${data.details || data.type}`;
              this.destroyHls();
              this._buffering = false;
              this._error = msg;
              this.notify();
              this.errorHandlers.forEach((fn) => fn(msg));
            });

            hls.loadSource(streamUrl);
            hls.attachMedia(this.audio);
          });
          return;
        } catch (hlsErr) {
          if (seq !== this._playSeq) return;
          const supportsNativeHls =
            this.audio.canPlayType("application/vnd.apple.mpegurl") !== "" ||
            this.audio.canPlayType("application/x-mpegURL") !== "";
          if (!supportsNativeHls) {
            throw hlsErr;
          }
          // Fall back to native Android/WebKit HLS when hls.js fails startup
          this.destroyHls();
          this._switching = true;
          this.audio.pause();
          this.audio.removeAttribute("src");
          this.audio.load();
          this._error = null;
          this._buffering = true;
          this._hasActiveSrc = true;
          this.notify();
        }
      }
    }

    if (seq !== this._playSeq) return;
    this.audio.src = streamUrl;
    this.applyPlaybackRateToElement();
    this._switching = false;
    try {
      await new Promise<void>((resolve, reject) => {
        let done = false;
        let watchdog: number | null = null;
        const onMeta = () => {
          if (seq === this._playSeq) applyInitialSeek();
        };
        if (seekToSec > 1) {
          this.audio.addEventListener("loadedmetadata", onMeta, { once: true });
        }
        const clearWatchdog = () => {
          if (watchdog !== null) {
            window.clearTimeout(watchdog);
            watchdog = null;
          }
          if (seekToSec > 1) {
            this.audio.removeEventListener("loadedmetadata", onMeta);
          }
        };
        const ok = () => {
          if (done) return;
          done = true;
          clearWatchdog();
          if (this._abortPendingPlay === ok) this._abortPendingPlay = null;
          resolve();
        };
        const fail = (err: Error) => {
          if (done) return;
          done = true;
          clearWatchdog();
          if (this._abortPendingPlay === ok) this._abortPendingPlay = null;
          reject(err);
        };
        this._abortPendingPlay = ok;
        watchdog = window.setTimeout(() => {
          if (seq !== this._playSeq) {
            ok();
            return;
          }
          this._switching = true;
          this._hasActiveSrc = false;
          this.audio.pause();
          this.audio.removeAttribute("src");
          this.audio.load();
          this._switching = false;
          fail(new Error(`Stream playback timed out after ${Math.round(PLAY_START_TIMEOUT_MS / 1000)}s`));
        }, PLAY_START_TIMEOUT_MS);

        void this.ensureContextRunning().then(() => {
          if (seq !== this._playSeq) {
            ok();
            return;
          }
          return this.audio
            .play()
            .then(ok)
            .catch((err) => fail(err instanceof Error ? err : new Error(String(err))));
        });
      });
    } catch (err) {
      if (seq !== this._playSeq) return;
      this._buffering = false;
      const message = err instanceof Error ? err.message : String(err);
      if (!message.toLowerCase().includes("abort") || this.audio.paused) {
        this._error = message;
        this.notify();
        throw new Error(message);
      }
      this.notify();
    }
    } finally {
      if (seq === this._playSeq) {
        this._loadingStream = false;
      }
    }
  }

  async resume(): Promise<boolean> {
    if (this.embedActive && this._hasActiveSrc) {
      this.postEmbed({ action: "play" });
      this.embedPlaying = true;
      this.updatePlaybackState("playing");
      this.notify();
      return true;
    }
    if (this.needsWebAudioGraph()) {
      this.ensureGraph();
    }
    await this.ensureContextRunning();
    if (!this._hasActiveSrc) return false;
    this.applyPlaybackRateToElement();
    try {
      await this.audio.play();
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.toLowerCase().includes("abort")) {
        return true;
      }
      this._error = "Stream expired while paused";
      this.notify();
      this.errorHandlers.forEach((fn) => fn("Stream expired while paused"));
      return false;
    }
  }

  pause(): void {
    if (this.embedActive) {
      this.postEmbed({ action: "pause" });
      this.embedPlaying = false;
      this.updatePlaybackState("paused");
      this.notify();
      return;
    }
    this.audio.pause();
  }

  stop(keepService = false): void {
    ++this._playSeq;
    this._switching = true;
    this._loadingStream = false;
    this._pendingFadeIn = false;
    this._hasActiveSrc = false;
    this.abortPendingPlay();
    this.destroyHls();
    this.destroyEmbed();
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.audio.load();
    this._switching = false;
    this._buffering = false;
    this._error = null;
    if (!keepService) {
      this._lastTrackKey = "";
      this.updatePlaybackState("none");
    }
    this.notify();
    this.notifyTime();
  }

  seek(seconds: number): void {
    if (this.embedActive) {
      const dur = this.embedDuration;
      const clamped = Number.isFinite(dur) && dur > 0 ? Math.max(0, Math.min(seconds, dur)) : Math.max(0, seconds);
      this.embedCurrentTime = clamped;
      this.postEmbed({ action: "seek", seconds: clamped });
      this.syncPositionState(true);
      this.notifyTime();
      return;
    }
    const dur = this.audio.duration;
    if (!Number.isFinite(dur) || dur <= 0) return;
    this.audio.currentTime = Math.max(0, Math.min(seconds, dur));
    this.syncPositionState(true);
    this.notifyTime();
  }

  setVolume(nextVolume: number, muted = this.muted): void {
    this.volume = Math.max(0, Math.min(1, nextVolume));
    this.muted = muted;
    const target = this.effectiveVolume();
    if (this.embedActive) {
      this.postEmbed({ action: "volume", volume: Math.round(target * 100) });
      this.postEmbed({ action: "mute", muted });
      return;
    }
    if (this.gainNode && this.ctx) {
      this.audio.volume = 1.0;
      this.audio.muted = false;
      const now = this.ctx.currentTime;
      this.gainNode.gain.cancelScheduledValues(now);
      this.gainNode.gain.setTargetAtTime(target, now, 0.015);
    } else {
      this.audio.volume = target;
      this.audio.muted = muted;
    }
  }

  setSleepFadeFactor(factor: number): void {
    this.sleepFadeFactor = Math.max(0, Math.min(1, factor));
    const target = this.effectiveVolume();
    if (this.embedActive) {
      this.postEmbed({ action: "volume", volume: Math.round(target * 100) });
      return;
    }
    if (this.gainNode && this.ctx) {
      this.audio.volume = 1.0;
      const now = this.ctx.currentTime;
      this.gainNode.gain.cancelScheduledValues(now);
      this.gainNode.gain.setTargetAtTime(target, now, 0.08);
    } else {
      this.audio.volume = target;
    }
  }

  setEq(enabled: boolean, bands: number[]): void {
    this.eqEnabled = enabled;
    this.eqBands = bands.slice(0, EQ_FREQUENCIES.length);
    const needsEq = this.isEqEffectivelyActive();
    if (!this.ctx) {
      if (needsEq && this._hasActiveSrc) this.ensureGraph();
      return;
    }
    if (needsEq) {
      if (this._eqDetachTimer !== null) {
        window.clearTimeout(this._eqDetachTimer);
        this._eqDetachTimer = null;
      }
      this.rewireChain();
      const now = this.ctx.currentTime;
      this.filters.forEach((node, idx) => {
        node.gain.setTargetAtTime(this.eqBands[idx] ?? 0, now, 0.018);
      });
    } else if (this._chainEqActive && this.filters.length === EQ_FREQUENCIES.length) {
      const now = this.ctx.currentTime;
      this.filters.forEach((node) => {
        node.gain.setTargetAtTime(0, now, 0.018);
      });
      if (this._eqDetachTimer !== null) window.clearTimeout(this._eqDetachTimer);
      this._eqDetachTimer = window.setTimeout(() => {
        this._eqDetachTimer = null;
        this.rewireChain();
      }, 120);
    }
  }

  setDspOptions(opts: {
    limiter?: boolean;
    spatialWidth?: number;
    playbackRate?: number;
    preservesPitch?: boolean;
    crossfadeSec?: number;
  }): void {
    if (typeof opts.limiter === "boolean") {
      this.limiterEnabled = opts.limiter;
      if (!this.ctx && opts.limiter && this._hasActiveSrc) {
        this.ensureGraph();
      } else if (this.ctx) {
        if (this.limiterNode) this.applyLimiterParams(this.limiterNode, opts.limiter);
        this.rewireChain();
      }
    }
    if (typeof opts.spatialWidth === "number") {
      this.spatialWidth = Math.max(0, Math.min(1, opts.spatialWidth));
      if (!this.ctx && this.spatialWidth > 0.001 && this._hasActiveSrc) {
        this.ensureGraph();
      }
      if (this.ctx) {
        const needsSpatial = this.spatialWidth > 0.001;
        if (needsSpatial) {
          if (this._spatialDetachTimer !== null) {
            window.clearTimeout(this._spatialDetachTimer);
            this._spatialDetachTimer = null;
          }
          this.rewireChain();
          if (
            this.spatialDirectL &&
            this.spatialDirectR &&
            this.spatialCrossLR &&
            this.spatialCrossRL
          ) {
            const now = this.ctx.currentTime;
            const w = this.spatialWidth * 0.25;
            this.spatialDirectL.gain.setTargetAtTime(1 + w, now, 0.02);
            this.spatialDirectR.gain.setTargetAtTime(1 + w, now, 0.02);
            this.spatialCrossLR.gain.setTargetAtTime(-w, now, 0.02);
            this.spatialCrossRL.gain.setTargetAtTime(-w, now, 0.02);
          }
        } else if (
          this._chainSpatialActive &&
          this.spatialDirectL &&
          this.spatialDirectR &&
          this.spatialCrossLR &&
          this.spatialCrossRL
        ) {
          const now = this.ctx.currentTime;
          this.spatialDirectL.gain.setTargetAtTime(1, now, 0.02);
          this.spatialDirectR.gain.setTargetAtTime(1, now, 0.02);
          this.spatialCrossLR.gain.setTargetAtTime(0, now, 0.02);
          this.spatialCrossRL.gain.setTargetAtTime(0, now, 0.02);
          if (this._spatialDetachTimer !== null) window.clearTimeout(this._spatialDetachTimer);
          this._spatialDetachTimer = window.setTimeout(() => {
            this._spatialDetachTimer = null;
            this.rewireChain();
          }, 120);
        }
      }
    }
    if (typeof opts.playbackRate === "number") {
      this.playbackRate = Math.max(0.65, Math.min(1.5, opts.playbackRate));
      if (this.embedActive) {
        this.postEmbed({ action: "rate", rate: this.playbackRate });
      }
      this.applyPlaybackRateToElement();
      this.syncPositionState(true);
    }
    if (typeof opts.preservesPitch === "boolean") {
      this.preservesPitch = opts.preservesPitch;
      this.applyPlaybackRateToElement();
    }
    if (typeof opts.crossfadeSec === "number") {
      this.crossfadeSec = Math.max(0, Math.min(6, Math.round(opts.crossfadeSec)));
    }
  }

  getSnapshot(): AudioStateSnapshot {
    const rawDur = this.embedActive ? this.embedDuration : this.audio.duration;
    const dur = Number.isFinite(rawDur) ? rawDur : 0;
    return {
      playing: this.isPlaying(),
      buffering: this._buffering,
      currentTime: this.getCurrentTime(),
      duration: dur,
      error: this._error,
    };
  }

  sampleAudioFrame(dtSeconds: number): AudioAnalysisFrame {
    const frame = this._lastFrame;
    const isPlaying = this.isPlaying();

    if (this.analyser && this._analyserConnected && isPlaying) {
      this.analyser.getByteFrequencyData(this.fftData);
      this._fftNonZero = true;
    } else if (this._fftNonZero) {
      let any = false;
      for (let i = 0; i < this.fftData.length; i++) {
        const next = Math.floor(this.fftData[i] * 0.85);
        this.fftData[i] = next;
        if (next > 0) any = true;
      }
      this._fftNonZero = any;
    } else {
      // Fully idle: zero allocations and zero FFT scan
      frame.bass = 0;
      frame.mid = 0;
      frame.treble = 0;
      frame.energy = 0;
      frame.beatPulse = 0;
      frame.fftActive = false;
      this.beatPulse = 0;
      return frame;
    }

    const len = this.fftData.length || 64;
    let bassSum = 0;
    let midSum = 0;
    let trebleSum = 0;
    const bassEnd = Math.max(2, Math.floor(len * 0.14));
    const midEnd = Math.max(bassEnd + 2, Math.floor(len * 0.48));

    for (let i = 0; i < len; i++) {
      const v = this.fftData[i] / 255;
      if (i < bassEnd) bassSum += v;
      else if (i < midEnd) midSum += v;
      else trebleSum += v;
    }

    const bass = bassSum / bassEnd;
    const mid = midSum / (midEnd - bassEnd);
    const treble = trebleSum / Math.max(1, len - midEnd);
    const energy = bass * 0.48 + mid * 0.34 + treble * 0.18;

    this.rollingBass = this.rollingBass * 0.92 + bass * 0.08;
    if (bass > this.rollingBass * 1.24 && bass > 0.28) {
      this.beatPulse = Math.min(1.0, this.beatPulse + (bass - this.rollingBass) * 1.8);
    } else {
      this.beatPulse = Math.max(0.0, this.beatPulse - dtSeconds * 2.4);
    }

    // Mutate in place to avoid per-frame object allocations
    frame.bass = bass;
    frame.mid = mid;
    frame.treble = treble;
    frame.energy = energy;
    frame.beatPulse = this.beatPulse;
    frame.fftActive = true;
    frame.fft = this.fftData;
    return frame;
  }

  getLatestAudioFrame(): AudioAnalysisFrame {
    return this._lastFrame;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeTime(listener: () => void): () => void {
    this.timeListeners.add(listener);
    return () => this.timeListeners.delete(listener);
  }

  onEnded(handler: () => void): () => void {
    this.endedHandlers.add(handler);
    return () => this.endedHandlers.delete(handler);
  }

  onError(handler: (msg: string) => void): () => void {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }

  private notify(): void {
    this.listeners.forEach((fn) => fn());
  }

  private notifyTime(): void {
    this.timeListeners.forEach((fn) => fn());
  }

  dispose(): void {
    this.cancelIdleSuspend();
    if (this._eqDetachTimer !== null) {
      window.clearTimeout(this._eqDetachTimer);
      this._eqDetachTimer = null;
    }
    if (this._spatialDetachTimer !== null) {
      window.clearTimeout(this._spatialDetachTimer);
      this._spatialDetachTimer = null;
    }
    this.stop();
    this.audioAbort?.abort();
    this.audioAbort = null;
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // Ignore
      }
    }
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }
}
