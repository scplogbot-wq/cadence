import vertSrc from "./glsl/quad.vert?raw";
import { RgbTriple } from "../themes/themes";
import { AudioAnalysisFrame } from "../audio/AudioEngine";
import { getShaderPresetById, SHADER_PRESETS } from "./presets";

export { getAllShaderPresets, getShaderPresetById, SHADER_PRESETS } from "./presets";
export type { PerformanceMode, ShaderPreset } from "./presets";

const UNIFORM_NAMES = ["uTime", "uResolution", "uMouse", "uBass", "uMid", "uTreble", "uEnergy", "uBeatPulse", "uReactivity", "uCalm", "uPolarity", "uColor0", "uColor1", "uColor2", "uColor3", "uFftTex", "uArtTex", "uPrevArtTex", "uArtMix", "uHasArt"] as const;
type UniformMap = Record<(typeof UNIFORM_NAMES)[number], WebGLUniformLocation | null>;
interface CompiledProgram { id: string; program: WebGLProgram; uniforms: UniformMap; }

export const GLSL_COMMON_PRELUDE = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform float uTime, uBass, uMid, uTreble, uEnergy, uBeatPulse, uReactivity, uCalm, uPolarity;
uniform vec2 uResolution, uMouse;
uniform vec3 uColor0, uColor1, uColor2, uColor3;
uniform sampler2D uFftTex;
float cadenceHash21(vec2 p) { p = fract(p * vec2(127.1, 311.7)); p += dot(p, p + 34.23); return fract(p.x * p.y); }
`;

const MAX_CACHED_PROGRAMS = 12;
const BUILTIN_IDS = new Set(SHADER_PRESETS.map((p) => p.id));

export class ShaderEngine {
  static readonly ART_TEX_SIZE = 64;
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
  private targetColors: [RgbTriple, RgbTriple, RgbTriple, RgbTriple] = [[0.05, 0.04, 0.04], [0.16, 0.09, 0.05], [0.91, 0.48, 0.24], [0.95, 0.69, 0.46]];
  private currentColors: [Float32Array, Float32Array, Float32Array, Float32Array] = [new Float32Array([0.05, 0.04, 0.04]), new Float32Array([0.16, 0.09, 0.05]), new Float32Array([0.91, 0.48, 0.24]), new Float32Array([0.95, 0.69, 0.46])];
  private boundProgramId = "";
  private lastResW = 0;
  private lastResH = 0;
  private lastUniformAudioZero = false;
  private lastMouseX = -1;
  private lastMouseY = -1;
  private lastSentReact = -1;
  private lastSentCalm = -1;
  private lastSentPolarity = -1;
  private lastSentArtMix = -1;
  private lastSentArtPresence = -1;
  private boundArtTex: WebGLTexture | null = null;
  private boundPrevArtTex: WebGLTexture | null = null;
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
    this.canvas = canvas; this.fallbackHandler = onContextFailed;
    this.handleContextLost = (e) => {
      e.preventDefault(); this.contextLost = true; this.programs.clear(); this.boundProgramId = this.lastArtKey = "";
      this.vao = this.fftTex = this.artTex = this.prevArtTex = this.boundArtTex = this.boundPrevArtTex = null;
      this.hasArt = false; this.artPresence = 0;
    };
    this.handleContextRestored = () => {
      if (this.disposed) return;
      this.contextLost = false; this.failedIds.clear(); this.initContext();
      if (this.lastResizeArgs) this.resize(...this.lastResizeArgs);
      this.onDirty?.(); this.onContextRestored?.();
    };
    canvas.addEventListener("webglcontextlost", this.handleContextLost);
    canvas.addEventListener("webglcontextrestored", this.handleContextRestored);
    this.initContext();
  }

  private initContext(): void {
    const gl = this.canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: "low-power", preserveDrawingBuffer: false });
    if (!gl) { this.fallbackHandler?.(); return; }
    this.gl = gl; this.boundProgramId = ""; this.vao = gl.createVertexArray(); gl.bindVertexArray(this.vao);
    const makeTex = (internal: number, w: number, h: number, fmt: number, data: Uint8Array) => {
      const t = gl.createTexture(); if (!t) return null;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, fmt, gl.UNSIGNED_BYTE, data); return t;
    };
    this.fftTex = makeTex(gl.R8, 64, 1, gl.RED, new Uint8Array(64));
    const blank = new Uint8Array([16, 16, 20, 255]);
    this.artTex = makeTex(gl.RGBA, 1, 1, gl.RGBA, blank); this.prevArtTex = makeTex(gl.RGBA, 1, 1, gl.RGBA, blank);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.artTex);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.prevArtTex);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.fftTex);
    this.hasArt = false; this.artMix = 1; this.artPresence = 0; this.lastArtKey = "";
    this.fftClearedOnGpu = this.colorsUniformDirty = this.dirty = true;
  }

  isSupported = () => this.gl !== null;
  setOnDirty = (cb?: () => void) => { this.onDirty = cb; };
  setOnContextRestored = (cb?: () => void) => { this.onContextRestored = cb; };
  isStaticIdle = (reducedMotion: boolean) => (this.paused || reducedMotion) && !this.dirty && !this.isTransitioning();

  reportFrameDeltaMs(dtMs: number, targetFrameMs = 16.7): void {
    if (this.paused || this.contextLost || this.backbufferSuspended || !Number.isFinite(dtMs) || dtMs <= 0 || dtMs > 250) return;
    const tgt = Number.isFinite(targetFrameMs) && targetFrameMs > 4 ? targetFrameMs : 16.7;
    this.frameDeltaEmaMs = this.frameDeltaEmaMs * 0.88 + dtMs * 0.12;
    if (this.frameDeltaEmaMs > Math.max(26, tgt * 1.45)) {
      this.fastFrameStreak = 0;
      if (++this.slowFrameStreak >= 18 && this.adaptiveScale > 0.72) {
        this.adaptiveScale = Math.max(0.72, Number((this.adaptiveScale * 0.84).toFixed(2)));
        this.slowFrameStreak = 0; if (this.lastResizeArgs) this.resize(...this.lastResizeArgs);
      }
    } else if (this.frameDeltaEmaMs < Math.max(19.5, tgt * 1.15) && this.adaptiveScale < 1.0) {
      this.slowFrameStreak = 0;
      if (++this.fastFrameStreak >= 180) { this.adaptiveScale = 1.0; this.fastFrameStreak = 0; if (this.lastResizeArgs) this.resize(...this.lastResizeArgs); }
    } else this.slowFrameStreak = 0;
  }

  private compileShader(type: number, src: string): WebGLShader {
    const gl = this.gl!, s = gl.createShader(type);
    if (!s) throw new Error("Unable to allocate shader");
    gl.shaderSource(s, type === gl.FRAGMENT_SHADER && !src.trimStart().startsWith("#version") ? GLSL_COMMON_PRELUDE + src : src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { const log = gl.getShaderInfoLog(s) || "unknown error"; gl.deleteShader(s); throw new Error(log); }
    return s;
  }

  private evictProgram(id: string): void {
    const old = this.programs.get(id);
    if (old && this.gl) this.gl.deleteProgram(old.program);
    this.programs.delete(id); if (this.boundProgramId === id) this.boundProgramId = "";
  }

  syncPluginShaders(sources: Map<string, string>): void {
    for (const id of Array.from(this.sourceCache.keys())) {
      if (!BUILTIN_IDS.has(id) && !sources.has(id)) {
        this.sourceCache.delete(id); this.failedIds.delete(id); this.evictProgram(id);
        if (this.activeId === id) { this.activeId = "liquid-glass"; this.dirty = true; }
      }
    }
    for (const [id, src] of sources) {
      if (!BUILTIN_IDS.has(id) && this.sourceCache.get(id) !== src) {
        this.sourceCache.set(id, src); this.failedIds.delete(id); this.evictProgram(id);
        if (this.activeId === id) this.dirty = true;
      }
    }
    if (this.requestedShaderId && this.activeId !== this.requestedShaderId && sources.has(this.requestedShaderId)) {
      this.activeId = this.requestedShaderId; this.failedIds.delete(this.requestedShaderId);
      if (this.lastResizeArgs) this.resize(...this.lastResizeArgs);
      this.dirty = true;
    }
    if (this.dirty) this.onDirty?.();
  }

  private ensureSourceLoaded(id: string): void {
    if (this.sourceCache.has(id) || this.loadingIds.has(id) || this.failedIds.has(id)) return;
    const p = getShaderPresetById(id); if (!p) { this.failedIds.add(id); return; }
    this.loadingIds.add(id);
    p.loadSource().then((src) => { if (!this.disposed) { this.sourceCache.set(id, src); this.dirty = true; this.onDirty?.(); } })
      .catch((e) => { this.failedIds.add(id); console.error(`Shader load error (${id}):`, e); if (!this.disposed) { this.dirty = true; this.onDirty?.(); } })
      .finally(() => this.loadingIds.delete(id));
  }

  private getOrCompileProgram(id: string): CompiledProgram | null {
    if (!this.gl || this.contextLost) return null;
    if (this.failedIds.has(id)) return id !== "liquid-glass" && !this.failedIds.has("liquid-glass") ? this.getOrCompileProgram("liquid-glass") : null;
    const hit = this.programs.get(id);
    if (hit) { this.programs.delete(id); this.programs.set(id, hit); return hit; }
    const src = this.sourceCache.get(id);
    if (!src) { this.ensureSourceLoaded(id); return this.programs.get(this.lastDrawnId) ?? null; }
    const gl = this.gl;
    try {
      const vs = this.compileShader(gl.VERTEX_SHADER, vertSrc), fs = this.compileShader(gl.FRAGMENT_SHADER, src), program = gl.createProgram();
      if (!program) throw new Error("Unable to allocate program");
      gl.attachShader(program, vs); gl.attachShader(program, fs); gl.linkProgram(program);
      gl.deleteShader(vs); gl.deleteShader(fs);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) { const log = gl.getProgramInfoLog(program) || "link error"; gl.deleteProgram(program); throw new Error(log); }
      while (this.programs.size >= MAX_CACHED_PROGRAMS) { const o = this.programs.keys().next().value as string | undefined; if (!o) break; this.evictProgram(o); }
      const uniforms = {} as UniformMap;
      for (const n of UNIFORM_NAMES) uniforms[n] = gl.getUniformLocation(program, n);
      const compiled: CompiledProgram = { id, program, uniforms };
      this.programs.set(id, compiled); this.lastDrawnId = id; return compiled;
    } catch (e) {
      this.failedIds.add(id); console.error(`Shader compile error (${id}):`, e);
      return id !== "liquid-glass" && !this.failedIds.has("liquid-glass") ? this.getOrCompileProgram("liquid-glass") : null;
    }
  }

  setActiveShader(id: string): void {
    this.requestedShaderId = id;
    const res = getShaderPresetById(id) || this.sourceCache.has(id) ? id : "liquid-glass";
    const changed = this.activeId !== res; this.activeId = res; this.ensureSourceLoaded(res);
    if (changed) { if (this.lastResizeArgs) this.resize(...this.lastResizeArgs); this.dirty = true; this.onDirty?.(); }
  }

  setArtworkSource(source: TexImageSource | null, key = ""): void {
    const gl = this.gl; if (!gl || this.contextLost) return;
    if (!source) { if (this.hasArt) { this.hasArt = false; this.lastArtKey = ""; this.dirty = true; this.onDirty?.(); } return; }
    if ((key && key === this.lastArtKey && this.hasArt) || !this.artTex || !this.prevArtTex) return;
    const nextTex = this.prevArtTex, oldTex = this.artTex;
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, nextTex); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
    try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source); }
    catch { gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0); gl.bindTexture(gl.TEXTURE_2D, oldTex); return; }
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    this.artTex = nextTex; this.prevArtTex = oldTex;
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.prevArtTex);
    this.artMix = this.hasArt ? 0.0 : 1.0; this.hasArt = true; this.lastArtKey = key;
    this.dirty = true; this.onDirty?.();
  }

  setColors(colors: [RgbTriple, RgbTriple, RgbTriple, RgbTriple], polarity: "dark" | "light") { this.targetColors = colors; this.targetPolarity = polarity === "light" ? 1 : 0; this.dirty = true; this.onDirty?.(); }
  setConfig(o: { reactivity?: number; speed?: number; calm?: number; paused?: boolean }): void {
    if (typeof o.reactivity === "number" && Number.isFinite(o.reactivity)) this.reactivity = Math.max(0, Math.min(1.5, o.reactivity));
    if (typeof o.speed === "number" && Number.isFinite(o.speed)) this.speed = Math.max(0.1, Math.min(3.0, o.speed));
    if (typeof o.calm === "number" && Number.isFinite(o.calm)) this.targetCalm = Math.max(0, Math.min(1.0, o.calm));
    if (typeof o.paused === "boolean") this.paused = o.paused;
    this.dirty = true; this.onDirty?.();
  }
  setPointer(x: number, y: number) { this.targetMouse[0] = Math.max(0, Math.min(1, x)); this.targetMouse[1] = Math.max(0, Math.min(1, 1 - y)); }

  isTransitioning(): boolean {
    if (Math.abs(this.targetCalm - this.currentCalm) > 0.004 || Math.abs(this.targetPolarity - this.currentPolarity) > 0.004 || this.artMix < 0.996 || Math.abs((this.hasArt ? 1 : 0) - this.artPresence) > 0.004) return true;
    for (let i = 0; i < 4; i++) { const c = this.currentColors[i], t = this.targetColors[i]; if (Math.abs(t[0] - c[0]) > 0.003 || Math.abs(t[1] - c[1]) > 0.003 || Math.abs(t[2] - c[2]) > 0.003) return true; }
    return false;
  }

  resize(widthCss: number, heightCss: number, scaleFactor = 0.78): void {
    if (!Number.isFinite(widthCss) || !Number.isFinite(heightCss) || widthCss <= 0 || heightCss <= 0) return;
    const s = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 0.78;
    this.lastResizeArgs = [widthCss, heightCss, s];
    if (!this.gl || this.contextLost || this.backbufferSuspended) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5) * s * (getShaderPresetById(this.activeId)?.fillScale ?? 1) * this.adaptiveScale;
    const w = Math.max(2, Math.round(widthCss * dpr)), h = Math.max(2, Math.round(heightCss * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; this.dirty = true; this.onDirty?.(); }
    this.gl.viewport(0, 0, w, h);
  }

  suspendBackbuffer(): void {
    if (!this.gl || this.contextLost || this.backbufferSuspended) return;
    this.backbufferSuspended = true; this.canvas.width = this.canvas.height = 1;
    this.gl.viewport(0, 0, 1, 1); this.gl.clearColor(0, 0, 0, 1); this.gl.clear(this.gl.COLOR_BUFFER_BIT); this.gl.flush();
  }
  resumeBackbuffer(): boolean {
    if (!this.backbufferSuspended) return false;
    this.backbufferSuspended = false; if (!this.gl || this.contextLost) return false;
    if (this.lastResizeArgs) this.resize(...this.lastResizeArgs);
    this.dirty = true; this.lastResW = this.lastResH = 0; return true;
  }

  render(dtSeconds: number, audio: AudioAnalysisFrame, reducedMotion: boolean): void {
    const gl = this.gl; if (!gl || !this.vao || this.contextLost || this.backbufferSuspended) return;
    const stat = this.paused || reducedMotion, trans = this.isTransitioning();
    if (stat && !this.dirty && !trans) return;
    const compiled = this.getOrCompileProgram(this.activeId); if (!compiled) return;
    const dt = Math.min(Math.max(dtSeconds, 0), 0.1), lr = stat ? 1 : Math.min(1, dt * 5);
    if (!stat) this.time = (this.time + dt * this.speed) % 43200;
    if (trans || this.colorsUniformDirty) {
      for (let i = 0; i < 4; i++) { const c = this.currentColors[i], t = this.targetColors[i]; c[0] += (t[0] - c[0]) * lr; c[1] += (t[1] - c[1]) * lr; c[2] += (t[2] - c[2]) * lr; }
      this.currentCalm += (this.targetCalm - this.currentCalm) * (stat ? 1 : Math.min(1, dt * 6));
      this.currentPolarity += (this.targetPolarity - this.currentPolarity) * lr;
      this.colorsUniformDirty = true;
    }
    const mr = Math.min(1, dt * 5);
    if (Math.abs(this.targetMouse[0] - this.currentMouse[0]) > 0.0005 || Math.abs(this.targetMouse[1] - this.currentMouse[1]) > 0.0005) {
      this.currentMouse[0] += (this.targetMouse[0] - this.currentMouse[0]) * mr; this.currentMouse[1] += (this.targetMouse[1] - this.currentMouse[1]) * mr;
    }
    if (this.artMix < 1) this.artMix = stat ? 1 : Math.min(1, this.artMix + dt * 1.45);
    const tgtA = this.hasArt ? 1 : 0;
    if (Math.abs(tgtA - this.artPresence) > 0.001) this.artPresence = stat ? tgtA : this.artPresence + (tgtA - this.artPresence) * Math.min(1, dt * 4.5);

    const u = compiled.uniforms;
    if (this.boundProgramId !== compiled.id) {
      gl.useProgram(compiled.program); gl.bindVertexArray(this.vao);
      if (u.uFftTex) gl.uniform1i(u.uFftTex, 0); if (u.uArtTex) gl.uniform1i(u.uArtTex, 1); if (u.uPrevArtTex) gl.uniform1i(u.uPrevArtTex, 2);
      this.boundProgramId = compiled.id; this.lastResW = this.lastResH = 0; this.lastUniformAudioZero = false;
      this.lastMouseX = this.lastMouseY = this.lastSentReact = this.lastSentCalm = this.lastSentPolarity = this.lastSentArtMix = this.lastSentArtPresence = -1;
      this.colorsUniformDirty = true; this.boundArtTex = this.boundPrevArtTex = null;
    }
    if (this.fftTex && u.uFftTex && (audio.fftActive || !this.fftClearedOnGpu)) {
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.fftTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 64, 1, gl.RED, gl.UNSIGNED_BYTE, audio.fft); this.fftClearedOnGpu = !audio.fftActive;
    }
    const react = stat ? 0 : this.reactivity;
    if (u.uTime) gl.uniform1f(u.uTime, this.time);
    if (this.lastResW !== this.canvas.width || this.lastResH !== this.canvas.height) { if (u.uResolution) gl.uniform2f(u.uResolution, this.canvas.width, this.canvas.height); this.lastResW = this.canvas.width; this.lastResH = this.canvas.height; }
    if (this.lastMouseX !== this.currentMouse[0] || this.lastMouseY !== this.currentMouse[1]) { if (u.uMouse) gl.uniform2f(u.uMouse, this.currentMouse[0], this.currentMouse[1]); this.lastMouseX = this.currentMouse[0]; this.lastMouseY = this.currentMouse[1]; }
    if (audio.fftActive || !this.lastUniformAudioZero) {
      if (u.uBass) gl.uniform1f(u.uBass, audio.bass); if (u.uMid) gl.uniform1f(u.uMid, audio.mid); if (u.uTreble) gl.uniform1f(u.uTreble, audio.treble);
      if (u.uEnergy) gl.uniform1f(u.uEnergy, audio.energy); if (u.uBeatPulse) gl.uniform1f(u.uBeatPulse, audio.beatPulse);
      this.lastUniformAudioZero = !audio.fftActive;
    }
    if (this.lastSentReact !== react) { if (u.uReactivity) gl.uniform1f(u.uReactivity, react); this.lastSentReact = react; }
    if (this.lastSentCalm !== this.currentCalm) { if (u.uCalm) gl.uniform1f(u.uCalm, this.currentCalm); this.lastSentCalm = this.currentCalm; }
    if (this.lastSentPolarity !== this.currentPolarity) { if (u.uPolarity) gl.uniform1f(u.uPolarity, this.currentPolarity); this.lastSentPolarity = this.currentPolarity; }
    if (this.colorsUniformDirty) {
      if (u.uColor0) gl.uniform3fv(u.uColor0, this.currentColors[0]); if (u.uColor1) gl.uniform3fv(u.uColor1, this.currentColors[1]);
      if (u.uColor2) gl.uniform3fv(u.uColor2, this.currentColors[2]); if (u.uColor3) gl.uniform3fv(u.uColor3, this.currentColors[3]);
      this.colorsUniformDirty = trans;
    }
    if (u.uArtTex && this.artTex && this.prevArtTex) {
      if (this.boundArtTex !== this.artTex) { gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.artTex); this.boundArtTex = this.artTex; }
      if (this.boundPrevArtTex !== this.prevArtTex) { gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.prevArtTex); this.boundPrevArtTex = this.prevArtTex; }
      if (this.lastSentArtMix !== this.artMix) { if (u.uArtMix) gl.uniform1f(u.uArtMix, this.artMix); this.lastSentArtMix = this.artMix; }
      if (this.lastSentArtPresence !== this.artPresence) { if (u.uHasArt) gl.uniform1f(u.uHasArt, this.artPresence); this.lastSentArtPresence = this.artPresence; }
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3); this.dirty = false;
  }

  dispose(): void {
    this.disposed = true; this.onDirty = this.onContextRestored = this.fallbackHandler = undefined;
    this.canvas.removeEventListener("webglcontextlost", this.handleContextLost);
    this.canvas.removeEventListener("webglcontextrestored", this.handleContextRestored);
    const gl = this.gl;
    if (gl) {
      this.programs.forEach((p) => gl.deleteProgram(p.program)); this.programs.clear();
      if (this.fftTex) gl.deleteTexture(this.fftTex); if (this.artTex) gl.deleteTexture(this.artTex); if (this.prevArtTex) gl.deleteTexture(this.prevArtTex);
      if (this.vao) gl.deleteVertexArray(this.vao); this.gl = null;
    }
    this.canvas.width = this.canvas.height = 0;
  }
}
