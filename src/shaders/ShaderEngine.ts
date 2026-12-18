import vertSrc from "./glsl/quad.vert?raw";
import { RgbTriple } from "../themes/themes";
import { AudioAnalysisFrame } from "../audio/AudioEngine";
import { getShaderPresetById, SHADER_PRESETS } from "./presets";

export { getAllShaderPresets, getShaderPresetById, SHADER_PRESETS } from "./presets";
export type { PerformanceMode, ShaderPreset } from "./presets";

const UNIFORM_NAMES = [
  "uTime", "uResolution", "uMouse", "uBass", "uMid", "uTreble", "uEnergy", "uBeatPulse",
  "uReactivity", "uCalm", "uPolarity", "uColor0", "uColor1", "uColor2", "uColor3",
  "uFftTex", "uArtTex", "uPrevArtTex", "uArtMix", "uHasArt",
] as const;
type UniformMap = Record<(typeof UNIFORM_NAMES)[number], WebGLUniformLocation | null>;
interface CompiledProgram { id: string; program: WebGLProgram; uniforms: UniformMap; }

export const GLSL_COMMON_PRELUDE = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform float uTime;
uniform vec2 uResolution;
uniform vec2 uMouse;
uniform float uBass;
uniform float uMid;
uniform float uTreble;
uniform float uEnergy;
uniform float uBeatPulse;
uniform float uReactivity;
uniform float uCalm;
uniform float uPolarity;
uniform vec3 uColor0;
uniform vec3 uColor1;
uniform vec3 uColor2;
uniform vec3 uColor3;
uniform sampler2D uFftTex;
`;

const MAX_CACHED_PROGRAMS = 12;
const ART_TEX_DIM = 64;
const BUILTIN_IDS = new Set(SHADER_PRESETS.map((p) => p.id));

export class ShaderEngine {
  static readonly ART_TEX_SIZE = ART_TEX_DIM;
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private programs = new Map<string, CompiledProgram>();
  private sourceCache = new Map<string, string>();
  private loadingIds = new Set<string>();
  private failedIds = new Set<string>();
  private vao: WebGLVertexArrayObject | null = null;
  private fftTex: WebGLTexture | null = null;
  private artTex: WebGLTexture | null = null;
  private prevArtTex: WebGLTexture | null = null;
  private hasArt = false;
  private artMix = 1.0;
  private artPresence = 0.0;
  private lastArtKey = "";
  private fftClearedOnGpu = true;
  private contextLost = false;
  private backbufferSuspended = false;
  private disposed = false;
  private lastResizeArgs: [number, number, number] | null = null;

  private activeId = "liquid-glass";
  private requestedShaderId = "liquid-glass";
  private lastDrawnId = "liquid-glass";
  private time = 0;
  private paused = false;
  private reactivity = 0.85;
  private speed = 1.0;
  private dirty = true;
  private targetCalm = 0.72;
  private currentCalm = 0.72;
  private targetPolarity = 0.0;
  private currentPolarity = 0.0;
  private targetMouse: [number, number] = [0.5, 0.5];
  private currentMouse: [number, number] = [0.5, 0.5];
  private targetColors: [RgbTriple, RgbTriple, RgbTriple, RgbTriple] = [
    [0.05, 0.04, 0.04], [0.16, 0.09, 0.05], [0.91, 0.48, 0.24], [0.95, 0.69, 0.46],
  ];
  private currentColors: [Float32Array, Float32Array, Float32Array, Float32Array] = [
    new Float32Array([0.05, 0.04, 0.04]), new Float32Array([0.16, 0.09, 0.05]),
    new Float32Array([0.91, 0.48, 0.24]), new Float32Array([0.95, 0.69, 0.46]),
  ];
  private boundProgramId = "";
  private lastResW = 0;
  private lastResH = 0;
  private lastUniformAudioZero = false;
  private lastMouseX = -1;
  private lastMouseY = -1;
  private lastSentReact = -1;
  private lastSentCalm = -1;
  private lastSentPolarity = -1;
  private colorsUniformDirty = true;
  private slowFrameStreak = 0;
  private fastFrameStreak = 0;
  private frameDeltaEmaMs = 16.7;
  private adaptiveScale = 1.0;
  private onDirty?: () => void;
  private onContextRestored?: () => void;
  private fallbackHandler?: () => void;
  private handleContextLost: (e: Event) => void;
  private handleContextRestored: () => void;

  constructor(canvas: HTMLCanvasElement, onContextFailed?: () => void) {
    this.canvas = canvas;
    this.fallbackHandler = onContextFailed;
    this.handleContextLost = (e: Event) => {
      e.preventDefault();
      this.contextLost = true;
      this.programs.clear();
      this.boundProgramId = this.lastArtKey = "";
      this.vao = this.fftTex = this.artTex = this.prevArtTex = null;
      this.hasArt = false; this.artPresence = 0;
    };
    this.handleContextRestored = () => {
      if (this.disposed) return;
      this.contextLost = false;
      this.failedIds.clear();
      this.initContext();
      if (this.lastResizeArgs) this.resize(...this.lastResizeArgs);
      this.onDirty?.();
      this.onContextRestored?.();
    };
    canvas.addEventListener("webglcontextlost", this.handleContextLost);
    canvas.addEventListener("webglcontextrestored", this.handleContextRestored);
    this.initContext();
  }

  private initContext(): void {
    const gl = this.canvas.getContext("webgl2", {
      alpha: false, antialias: false, depth: false, stencil: false,
      powerPreference: "low-power", preserveDrawingBuffer: false,
    });
    if (!gl) { this.fallbackHandler?.(); return; }
    this.gl = gl;
    this.boundProgramId = "";
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);

    const makeTex = (internal: number, w: number, h: number, fmt: number, data: Uint8Array) => {
      const t = gl.createTexture();
      if (!t) return null;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, fmt, gl.UNSIGNED_BYTE, data);
      return t;
    };
    this.fftTex = makeTex(gl.R8, 64, 1, gl.RED, new Uint8Array(64));
    const blank = new Uint8Array([16, 16, 20, 255]);
    this.artTex = makeTex(gl.RGBA, 1, 1, gl.RGBA, blank);
    this.prevArtTex = makeTex(gl.RGBA, 1, 1, gl.RGBA, blank);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.artTex);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.prevArtTex);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.fftTex);
    this.hasArt = false; this.artMix = 1.0; this.artPresence = 0.0; this.lastArtKey = "";
    this.fftClearedOnGpu = this.colorsUniformDirty = this.dirty = true;
  }

  isSupported(): boolean { return this.gl !== null; }
  setOnDirty(cb?: () => void): void { this.onDirty = cb; }
  setOnContextRestored(cb?: () => void): void { this.onContextRestored = cb; }

  reportFrameDeltaMs(dtMs: number, targetFrameMs = 16.7): void {
    if (this.paused || this.contextLost || this.backbufferSuspended) return;
    if (!Number.isFinite(dtMs) || dtMs <= 0 || dtMs > 250) return;
    const safeTarget = Number.isFinite(targetFrameMs) && targetFrameMs > 4 ? targetFrameMs : 16.7;
    const slowThreshold = Math.max(26, safeTarget * 1.45);
    const recoverThreshold = Math.max(19.5, safeTarget * 1.15);
    this.frameDeltaEmaMs = this.frameDeltaEmaMs * 0.88 + dtMs * 0.12;
    if (this.frameDeltaEmaMs > slowThreshold) {
      this.fastFrameStreak = 0;
      if (++this.slowFrameStreak >= 18 && this.adaptiveScale > 0.72) {
        this.adaptiveScale = Math.max(0.72, Number((this.adaptiveScale * 0.84).toFixed(2)));
        this.slowFrameStreak = 0;
        if (this.lastResizeArgs) this.resize(...this.lastResizeArgs);
      }
    } else if (this.frameDeltaEmaMs < recoverThreshold && this.adaptiveScale < 1.0) {
      this.slowFrameStreak = 0;
      if (++this.fastFrameStreak >= 180) {
        this.adaptiveScale = 1.0; this.fastFrameStreak = 0;
        if (this.lastResizeArgs) this.resize(...this.lastResizeArgs);
      }
    } else this.slowFrameStreak = 0;
  }

  isStaticIdle(reducedMotion: boolean): boolean {
    return (this.paused || reducedMotion) && !this.dirty && !this.isTransitioning();
  }

  private compileShader(type: number, source: string): WebGLShader {
    const gl = this.gl!;
    const shader = gl.createShader(type);
    if (!shader) throw new Error("Unable to allocate shader");
    const fullSrc = type === gl.FRAGMENT_SHADER && !source.trimStart().startsWith("#version")
      ? GLSL_COMMON_PRELUDE + source : source;
    gl.shaderSource(shader, fullSrc);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) || "unknown error";
      gl.deleteShader(shader);
      throw new Error(log);
    }
    return shader;
  }

  private evictProgram(id: string): void {
    const old = this.programs.get(id);
    if (old && this.gl) this.gl.deleteProgram(old.program);
    this.programs.delete(id);
    if (this.boundProgramId === id) this.boundProgramId = "";
  }

  syncPluginShaders(sources: Map<string, string>): void {
    for (const id of Array.from(this.sourceCache.keys())) {
      if (!BUILTIN_IDS.has(id) && !sources.has(id)) {
        this.sourceCache.delete(id); this.failedIds.delete(id); this.evictProgram(id);
        if (this.activeId === id) { this.activeId = "liquid-glass"; this.dirty = true; }
      }
    }
    for (const [id, src] of sources) {
      if (BUILTIN_IDS.has(id)) continue;
      if (this.sourceCache.get(id) !== src) {
        this.sourceCache.set(id, src); this.failedIds.delete(id); this.evictProgram(id);
        if (this.activeId === id) this.dirty = true;
      }
    }
    // Promote pending requested plugin shader once its GLSL source finishes hydrating.
    if (this.requestedShaderId && this.activeId !== this.requestedShaderId && sources.has(this.requestedShaderId)) {
      this.activeId = this.requestedShaderId;
      this.failedIds.delete(this.requestedShaderId);
      if (this.lastResizeArgs) this.resize(...this.lastResizeArgs);
      this.dirty = true;
    }
    if (this.dirty) this.onDirty?.();
  }

  private ensureSourceLoaded(id: string): void {
    if (this.sourceCache.has(id) || this.loadingIds.has(id) || this.failedIds.has(id)) return;
    const preset = getShaderPresetById(id);
    if (!preset) { this.failedIds.add(id); return; }
    this.loadingIds.add(id);
    preset.loadSource()
      .then((src) => { if (!this.disposed) { this.sourceCache.set(id, src); this.dirty = true; this.onDirty?.(); } })
      .catch((err) => {
        this.failedIds.add(id); console.error(`Shader load error (${id}):`, err);
        if (!this.disposed) { this.dirty = true; this.onDirty?.(); }
      })
      .finally(() => this.loadingIds.delete(id));
  }

  private getOrCompileProgram(id: string): CompiledProgram | null {
    if (!this.gl || this.contextLost) return null;
    if (this.failedIds.has(id)) {
      return id !== "liquid-glass" && !this.failedIds.has("liquid-glass") ? this.getOrCompileProgram("liquid-glass") : null;
    }
    const cached = this.programs.get(id);
    if (cached) { this.programs.delete(id); this.programs.set(id, cached); return cached; }
    const src = this.sourceCache.get(id);
    if (!src) { this.ensureSourceLoaded(id); return this.programs.get(this.lastDrawnId) ?? null; }

    const gl = this.gl;
    try {
      const vs = this.compileShader(gl.VERTEX_SHADER, vertSrc);
      const fs = this.compileShader(gl.FRAGMENT_SHADER, src);
      const program = gl.createProgram();
      if (!program) throw new Error("Unable to allocate program");
      gl.attachShader(program, vs); gl.attachShader(program, fs); gl.linkProgram(program);
      gl.deleteShader(vs); gl.deleteShader(fs);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const log = gl.getProgramInfoLog(program) || "link error";
        gl.deleteProgram(program);
        throw new Error(log);
      }
      while (this.programs.size >= MAX_CACHED_PROGRAMS) {
        const oldest = this.programs.keys().next().value as string | undefined;
        if (!oldest) break;
        this.evictProgram(oldest);
      }
      const uniforms = {} as UniformMap;
      for (const name of UNIFORM_NAMES) uniforms[name] = gl.getUniformLocation(program, name);
      const compiled: CompiledProgram = { id, program, uniforms };
      this.programs.set(id, compiled);
      this.lastDrawnId = id;
      return compiled;
    } catch (err) {
      this.failedIds.add(id); console.error(`Shader compile error (${id}):`, err);
      return id !== "liquid-glass" && !this.failedIds.has("liquid-glass") ? this.getOrCompileProgram("liquid-glass") : null;
    }
  }

  private getActiveFillScale(): number {
    return getShaderPresetById(this.activeId)?.fillScale ?? 1.0;
  }

  setActiveShader(id: string): void {
    this.requestedShaderId = id;
    const resolved = (getShaderPresetById(id) || this.sourceCache.has(id)) ? id : "liquid-glass";
    const changed = this.activeId !== resolved;
    this.activeId = resolved;
    this.ensureSourceLoaded(resolved);
    if (changed) {
      if (this.lastResizeArgs) this.resize(...this.lastResizeArgs);
      this.dirty = true; this.onDirty?.();
    }
  }

  setArtworkSource(source: TexImageSource | null, key = ""): void {
    const gl = this.gl;
    if (!gl || this.contextLost) return;
    if (!source) {
      if (this.hasArt) { this.hasArt = false; this.lastArtKey = ""; this.dirty = true; this.onDirty?.(); }
      return;
    }
    if ((key && key === this.lastArtKey && this.hasArt) || !this.artTex || !this.prevArtTex) return;
    const nextTex = this.prevArtTex;
    const oldTex = this.artTex;
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, nextTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
    try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source); }
    catch {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.bindTexture(gl.TEXTURE_2D, oldTex);
      return;
    }
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    this.artTex = nextTex;
    this.prevArtTex = oldTex;
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.prevArtTex);
    const hadArt = this.hasArt;
    this.hasArt = true; this.lastArtKey = key; this.artMix = hadArt ? 0.0 : 1.0;
    this.dirty = true; this.onDirty?.();
  }

  setColors(colors: [RgbTriple, RgbTriple, RgbTriple, RgbTriple], polarity: "dark" | "light"): void {
    this.targetColors = colors; this.targetPolarity = polarity === "light" ? 1.0 : 0.0;
    this.dirty = true; this.onDirty?.();
  }

  setConfig(opts: { reactivity?: number; speed?: number; calm?: number; paused?: boolean }): void {
    if (typeof opts.reactivity === "number" && Number.isFinite(opts.reactivity)) {
      this.reactivity = Math.max(0, Math.min(1.5, opts.reactivity));
    }
    if (typeof opts.speed === "number" && Number.isFinite(opts.speed)) {
      this.speed = Math.max(0.1, Math.min(3.0, opts.speed));
    }
    if (typeof opts.calm === "number" && Number.isFinite(opts.calm)) {
      this.targetCalm = Math.max(0, Math.min(1.0, opts.calm));
    }
    if (typeof opts.paused === "boolean") this.paused = opts.paused;
    this.dirty = true; this.onDirty?.();
  }

  setPointer(normX: number, normY: number): void {
    this.targetMouse[0] = Math.max(0, Math.min(1, normX));
    this.targetMouse[1] = Math.max(0, Math.min(1, 1.0 - normY));
  }

  isTransitioning(): boolean {
    if (Math.abs(this.targetCalm - this.currentCalm) > 0.004 || Math.abs(this.targetPolarity - this.currentPolarity) > 0.004) return true;
    if (this.artMix < 0.996 || Math.abs((this.hasArt ? 1.0 : 0.0) - this.artPresence) > 0.004) return true;
    for (let i = 0; i < 4; i++) {
      const c = this.currentColors[i], t = this.targetColors[i];
      if (Math.abs(t[0] - c[0]) > 0.003 || Math.abs(t[1] - c[1]) > 0.003 || Math.abs(t[2] - c[2]) > 0.003) return true;
    }
    return false;
  }

  resize(widthCss: number, heightCss: number, scaleFactor = 0.78): void {
    if (!Number.isFinite(widthCss) || !Number.isFinite(heightCss) || widthCss <= 0 || heightCss <= 0) return;
    const safeScale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 0.78;
    this.lastResizeArgs = [widthCss, heightCss, safeScale];
    if (!this.gl || this.contextLost || this.backbufferSuspended) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5) * safeScale * this.getActiveFillScale() * this.adaptiveScale;
    const w = Math.max(2, Math.round(widthCss * dpr)), h = Math.max(2, Math.round(heightCss * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w; this.canvas.height = h;
      this.dirty = true; this.onDirty?.();
    }
    this.gl.viewport(0, 0, w, h);
  }

  suspendBackbuffer(): void {
    if (!this.gl || this.contextLost || this.backbufferSuspended) return;
    this.backbufferSuspended = true;
    this.canvas.width = this.canvas.height = 1;
    this.gl.viewport(0, 0, 1, 1); this.gl.clearColor(0, 0, 0, 1);
    this.gl.clear(this.gl.COLOR_BUFFER_BIT); this.gl.flush();
  }

  resumeBackbuffer(): boolean {
    if (!this.backbufferSuspended) return false;
    this.backbufferSuspended = false;
    if (!this.gl || this.contextLost) return false;
    if (this.lastResizeArgs) this.resize(...this.lastResizeArgs);
    this.dirty = true; this.lastResW = this.lastResH = 0;
    return true;
  }

  render(dtSeconds: number, audio: AudioAnalysisFrame, reducedMotion: boolean): void {
    const gl = this.gl;
    if (!gl || !this.vao || this.contextLost || this.backbufferSuspended) return;
    const staticMode = this.paused || reducedMotion;
    const transitioning = this.isTransitioning();
    if (staticMode && !this.dirty && !transitioning) return;
    const compiled = this.getOrCompileProgram(this.activeId);
    if (!compiled) return;

    const dt = Math.min(Math.max(dtSeconds, 0), 0.1);
    if (!staticMode) this.time = (this.time + dt * this.speed) % 43200.0;
    const lerpRate = staticMode ? 1.0 : Math.min(1, dt * 5.0);
    if (transitioning || this.colorsUniformDirty) {
      for (let i = 0; i < 4; i++) {
        const cur = this.currentColors[i], tgt = this.targetColors[i];
        cur[0] += (tgt[0] - cur[0]) * lerpRate; cur[1] += (tgt[1] - cur[1]) * lerpRate; cur[2] += (tgt[2] - cur[2]) * lerpRate;
      }
      this.currentCalm += (this.targetCalm - this.currentCalm) * (staticMode ? 1.0 : Math.min(1, dt * 6.0));
      this.currentPolarity += (this.targetPolarity - this.currentPolarity) * lerpRate;
      this.colorsUniformDirty = true;
    }
    const mouseRate = Math.min(1, dt * 5.0);
    if (Math.abs(this.targetMouse[0] - this.currentMouse[0]) > 0.0005 || Math.abs(this.targetMouse[1] - this.currentMouse[1]) > 0.0005) {
      this.currentMouse[0] += (this.targetMouse[0] - this.currentMouse[0]) * mouseRate;
      this.currentMouse[1] += (this.targetMouse[1] - this.currentMouse[1]) * mouseRate;
    }
    if (this.artMix < 1.0) this.artMix = staticMode ? 1.0 : Math.min(1.0, this.artMix + dt * 1.45);
    const tgtArt = this.hasArt ? 1.0 : 0.0;
    if (Math.abs(tgtArt - this.artPresence) > 0.001) {
      this.artPresence = staticMode ? tgtArt : this.artPresence + (tgtArt - this.artPresence) * Math.min(1, dt * 4.5);
    }

    const u = compiled.uniforms;
    if (this.boundProgramId !== compiled.id) {
      gl.useProgram(compiled.program); gl.bindVertexArray(this.vao);
      if (u.uFftTex !== null) gl.uniform1i(u.uFftTex, 0);
      if (u.uArtTex !== null) gl.uniform1i(u.uArtTex, 1);
      if (u.uPrevArtTex !== null) gl.uniform1i(u.uPrevArtTex, 2);
      this.boundProgramId = compiled.id;
      this.lastResW = this.lastResH = 0; this.lastUniformAudioZero = false;
      this.lastMouseX = this.lastMouseY = this.lastSentReact = this.lastSentCalm = this.lastSentPolarity = -1;
      this.colorsUniformDirty = true;
    }
    if (this.fftTex && u.uFftTex !== null && (audio.fftActive || !this.fftClearedOnGpu)) {
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.fftTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 64, 1, gl.RED, gl.UNSIGNED_BYTE, audio.fft);
      this.fftClearedOnGpu = !audio.fftActive;
    }
    const react = staticMode ? 0.0 : this.reactivity;
    if (u.uTime !== null) gl.uniform1f(u.uTime, this.time);
    if (this.lastResW !== this.canvas.width || this.lastResH !== this.canvas.height) {
      if (u.uResolution !== null) gl.uniform2f(u.uResolution, this.canvas.width, this.canvas.height);
      this.lastResW = this.canvas.width; this.lastResH = this.canvas.height;
    }
    if (this.lastMouseX !== this.currentMouse[0] || this.lastMouseY !== this.currentMouse[1]) {
      if (u.uMouse !== null) gl.uniform2f(u.uMouse, this.currentMouse[0], this.currentMouse[1]);
      this.lastMouseX = this.currentMouse[0]; this.lastMouseY = this.currentMouse[1];
    }
    if (audio.fftActive || !this.lastUniformAudioZero) {
      if (u.uBass !== null) gl.uniform1f(u.uBass, audio.bass);
      if (u.uMid !== null) gl.uniform1f(u.uMid, audio.mid);
      if (u.uTreble !== null) gl.uniform1f(u.uTreble, audio.treble);
      if (u.uEnergy !== null) gl.uniform1f(u.uEnergy, audio.energy);
      if (u.uBeatPulse !== null) gl.uniform1f(u.uBeatPulse, audio.beatPulse);
      this.lastUniformAudioZero = !audio.fftActive;
    }
    if (this.lastSentReact !== react) { if (u.uReactivity !== null) gl.uniform1f(u.uReactivity, react); this.lastSentReact = react; }
    if (this.lastSentCalm !== this.currentCalm) { if (u.uCalm !== null) gl.uniform1f(u.uCalm, this.currentCalm); this.lastSentCalm = this.currentCalm; }
    if (this.lastSentPolarity !== this.currentPolarity) { if (u.uPolarity !== null) gl.uniform1f(u.uPolarity, this.currentPolarity); this.lastSentPolarity = this.currentPolarity; }
    if (this.colorsUniformDirty) {
      if (u.uColor0 !== null) gl.uniform3fv(u.uColor0, this.currentColors[0]);
      if (u.uColor1 !== null) gl.uniform3fv(u.uColor1, this.currentColors[1]);
      if (u.uColor2 !== null) gl.uniform3fv(u.uColor2, this.currentColors[2]);
      if (u.uColor3 !== null) gl.uniform3fv(u.uColor3, this.currentColors[3]);
      this.colorsUniformDirty = transitioning;
    }
    if (u.uArtTex !== null && this.artTex && this.prevArtTex) {
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.artTex);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.prevArtTex);
      if (u.uArtMix !== null) gl.uniform1f(u.uArtMix, this.artMix);
      if (u.uHasArt !== null) gl.uniform1f(u.uHasArt, this.artPresence);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.dirty = false;
  }

  dispose(): void {
    this.disposed = true;
    this.onDirty = undefined;
    this.onContextRestored = undefined;
    this.fallbackHandler = undefined;
    this.canvas.removeEventListener("webglcontextlost", this.handleContextLost);
    this.canvas.removeEventListener("webglcontextrestored", this.handleContextRestored);
    const gl = this.gl;
    if (gl) {
      this.programs.forEach((p) => gl.deleteProgram(p.program));
      this.programs.clear();
      if (this.fftTex) gl.deleteTexture(this.fftTex);
      if (this.artTex) gl.deleteTexture(this.artTex);
      if (this.prevArtTex) gl.deleteTexture(this.prevArtTex);
      if (this.vao) gl.deleteVertexArray(this.vao);
      this.gl = null;
    }
    this.canvas.width = 0;
    this.canvas.height = 0;
  }
}
