import Hls from "hls.js";

export interface AudioAnalysisFrame {
  bass: number;
  mid: number;
  treble: number;
  energy: number;
  beatPulse: number;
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

export interface AudioStateSnapshot {
  playing: boolean;
  buffering: boolean;
  currentTime: number;
  duration: number;
  error: string | null;
}

export class AudioEngine {
  private audio: HTMLAudioElement;
  private hls: Hls | null = null;
  private ctx: AudioContext | null = null;
  private sourceNode: MediaElementAudioSourceNode | null = null;
  private filters: BiquadFilterNode[] = [];
  private gainNode: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private fftData: Uint8Array<ArrayBuffer>;

  private eqEnabled = true;
  private eqBands: number[] = [...EQ_PRESETS.Flat];
  private volume = 0.85;
  private muted = false;
  private rollingBass = 0.1;
  private beatPulse = 0.0;

  private listeners = new Set<() => void>();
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
  private _switching = false;
  private _hasActiveSrc = false;
  private _lastFrame: AudioAnalysisFrame;

  constructor() {
    this.audio = new Audio();
    this.audio.crossOrigin = "anonymous";
    this.audio.preload = "auto";
    this.fftData = new Uint8Array(new ArrayBuffer(64));
    this._lastFrame = {
      bass: 0,
      mid: 0,
      treble: 0,
      energy: 0,
      beatPulse: 0,
      fft: this.fftData,
    };

    this.audio.addEventListener("playing", () => {
      this._buffering = false;
      this._error = null;
      this.updatePlaybackState("playing");
      this.notify();
    });
    this.audio.addEventListener("pause", () => {
      this.updatePlaybackState("paused");
      this.notify();
    });
    this.audio.addEventListener("waiting", () => {
      this._buffering = true;
      this.notify();
    });
    this.audio.addEventListener("canplay", () => {
      this._buffering = false;
      this.notify();
    });
    this.audio.addEventListener("timeupdate", () => {
      this.syncPositionState();
      this.notify();
    });
    this.audio.addEventListener("durationchange", () => {
      this.syncPositionState();
      this.notify();
    });
    this.audio.addEventListener("ended", () => {
      this._buffering = false;
      this.notify();
      this.endedHandlers.forEach((fn) => fn());
    });
    this.audio.addEventListener("error", () => {
      if (this._switching || !this._hasActiveSrc) return;
      this._buffering = false;
      const errCode = this.audio.error?.code;
      const msg =
        errCode === 4
          ? "Audio format unsupported or stream expired"
          : "Stream interrupted while buffering";
      this._error = msg;
      this.notify();
      this.errorHandlers.forEach((fn) => fn(msg));
    });
  }

  private destroyHls(): void {
    if (this.hls) {
      try {
        this.hls.destroy();
      } catch {
        // Ignore cleanup errors
      }
      this.hls = null;
    }
  }

  private ensureGraph(): void {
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

    const ctx = new AudioCtx();
    const src = ctx.createMediaElementSource(this.audio);

    const filters = EQ_FREQUENCIES.map((freq, index) => {
      const f = ctx.createBiquadFilter();
      f.type =
        index === 0
          ? "lowshelf"
          : index === EQ_FREQUENCIES.length - 1
            ? "highshelf"
            : "peaking";
      f.frequency.value = freq;
      f.Q.value = 1.35;
      f.gain.value = this.eqEnabled ? this.eqBands[index] ?? 0 : 0;
      return f;
    });

    const gain = ctx.createGain();
    gain.gain.value = this.muted ? 0 : this.volume;

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 128; // 64 frequency bins
    analyser.smoothingTimeConstant = 0.82;

    let cursor: AudioNode = src;
    for (const f of filters) {
      cursor.connect(f);
      cursor = f;
    }
    cursor.connect(gain);
    gain.connect(analyser);
    analyser.connect(ctx.destination);

    this.ctx = ctx;
    this.sourceNode = src;
    this.filters = filters;
    this.gainNode = gain;
    this.analyser = analyser;
    this.fftData = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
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
    const key = `${meta.title}|${meta.artist}|${meta.artwork ?? ""}`;
    if (key === this._lastTrackKey) return;
    this._lastTrackKey = key;
    if (!("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: meta.title,
        artist: meta.artist,
        album: meta.album || "Cadence",
        artwork: meta.artwork
          ? [{ src: meta.artwork, sizes: "512x512", type: "image/jpeg" }]
          : [],
      });
    } catch {
      // Optional
    }
  }

  private updatePlaybackState(state: MediaSessionPlaybackState): void {
    if (!("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.playbackState = state;
    } catch {
      // Optional
    }
  }

  private syncPositionState(): void {
    if (!("mediaSession" in navigator)) return;
    const dur = this.audio.duration;
    if (!Number.isFinite(dur) || dur <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: this.audio.playbackRate || 1,
        position: Math.min(this.audio.currentTime || 0, dur),
      });
    } catch {
      // Optional
    }
  }

  hasSource(): boolean {
    return this._hasActiveSrc;
  }

  /**
   * Starts playback of either a progressive stream (MP4/AAC/MP3/WebM/Live Radio)
   * or an HLS playlist (SoundCloud .m3u8) via hls.js.
   * Rejects if the media element fails to load so the caller can seamlessly try a fallback source.
   */
  async playStream(streamUrl: string, isHls = false): Promise<void> {
    this.ensureGraph();
    this._switching = true;
    this.destroyHls();
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.audio.load();

    this._hasActiveSrc = true;
    this._buffering = true;
    this._error = null;
    this.notify();

    if (isHls && Hls.isSupported()) {
      this._switching = false;
      await new Promise<void>((resolve, reject) => {
        const hls = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          backBufferLength: 60,
          maxBufferLength: 30,
        });
        this.hls = hls;

        let settled = false;
        const finishOk = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const finishErr = (msg: string) => {
          if (settled) return;
          settled = true;
          this._buffering = false;
          this._error = msg;
          this.notify();
          reject(new Error(msg));
        };

        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          this.audio
            .play()
            .then(finishOk)
            .catch((err) => {
              const message = err instanceof Error ? err.message : String(err);
              if (message.toLowerCase().includes("abort")) {
                finishOk();
              } else {
                finishErr(message);
              }
            });
        });

        hls.on(Hls.Events.ERROR, (_ev, data) => {
          if (data.fatal) {
            this.destroyHls();
            finishErr(`HLS stream error: ${data.details || data.type}`);
          }
        });

        hls.loadSource(streamUrl);
        hls.attachMedia(this.audio);
      });
      return;
    }

    this.audio.src = streamUrl;
    this.audio.currentTime = 0;
    this._switching = false;
    try {
      await this.audio.play();
    } catch (err) {
      this._buffering = false;
      const message = err instanceof Error ? err.message : String(err);
      if (!message.toLowerCase().includes("abort")) {
        this._error = message;
        this.notify();
        throw new Error(message);
      }
      this.notify();
    }
  }

  async resume(): Promise<void> {
    this.ensureGraph();
    if (!this._hasActiveSrc) return;
    try {
      await this.audio.play();
    } catch {
      // Ignore interrupted play calls
    }
  }

  pause(): void {
    this.audio.pause();
  }

  stop(): void {
    this._switching = true;
    this._hasActiveSrc = false;
    this.destroyHls();
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.audio.load();
    this._switching = false;
    this._buffering = false;
    this._error = null;
    this.updatePlaybackState("none");
    this.notify();
  }

  seek(seconds: number): void {
    const dur = this.audio.duration;
    if (!Number.isFinite(dur) || dur <= 0) return;
    this.audio.currentTime = Math.max(0, Math.min(seconds, dur));
    this.notify();
  }

  setVolume(nextVolume: number, muted = this.muted): void {
    this.volume = Math.max(0, Math.min(1, nextVolume));
    this.muted = muted;
    const target = this.muted ? 0 : this.volume;
    if (this.gainNode && this.ctx) {
      const now = this.ctx.currentTime;
      this.gainNode.gain.cancelScheduledValues(now);
      this.gainNode.gain.setTargetAtTime(target, now, 0.015);
    } else {
      this.audio.volume = target;
    }
    this.notify();
  }

  setEq(enabled: boolean, bands: number[]): void {
    this.eqEnabled = enabled;
    this.eqBands = bands.slice(0, EQ_FREQUENCIES.length);
    if (this.ctx && this.filters.length === EQ_FREQUENCIES.length) {
      const now = this.ctx.currentTime;
      this.filters.forEach((node, idx) => {
        const targetGain = enabled ? this.eqBands[idx] ?? 0 : 0;
        node.gain.setTargetAtTime(targetGain, now, 0.018);
      });
    }
  }

  getSnapshot(): AudioStateSnapshot {
    const dur = Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
    return {
      playing: !this.audio.paused && !this.audio.ended && this._hasActiveSrc,
      buffering: this._buffering,
      currentTime: this.audio.currentTime || 0,
      duration: dur,
      error: this._error,
    };
  }

  sampleAudioFrame(dtSeconds: number): AudioAnalysisFrame {
    const isPlaying = !this.audio.paused && !this.audio.ended && this._hasActiveSrc;
    if (this.analyser && isPlaying) {
      this.analyser.getByteFrequencyData(this.fftData);
    } else {
      for (let i = 0; i < this.fftData.length; i++) {
        this.fftData[i] = Math.max(0, Math.floor(this.fftData[i] * 0.88));
      }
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

    this._lastFrame = {
      bass,
      mid,
      treble,
      energy,
      beatPulse: this.beatPulse,
      fft: this.fftData,
    };
    return this._lastFrame;
  }

  getLatestAudioFrame(): AudioAnalysisFrame {
    return this._lastFrame;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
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

  dispose(): void {
    this.stop();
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
