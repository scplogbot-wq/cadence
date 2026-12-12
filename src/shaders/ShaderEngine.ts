import vertSrc from "./glsl/quad.vert?raw";
import { RgbTriple } from "../themes/themes";
import { AudioAnalysisFrame } from "../audio/AudioEngine";
import { getAllShaderPresets, SHADER_PRESETS } from "./presets";

export { getAllShaderPresets, SHADER_PRESETS } from "./presets";
export type { PerformanceMode, ShaderPreset } from "./presets";

interface UniformMap {
  uTime: WebGLUniformLocation | null;
  uResolution: WebGLUniformLocation | null;
  uMouse: WebGLUniformLocation | null;
  uBass: WebGLUniformLocation | null;
  uMid: WebGLUniformLocation | null;
  uTreble: WebGLUniformLocation | null;
  uEnergy: WebGLUniformLocation | null;
  uBeatPulse: WebGLUniformLocation | null;
  uReactivity: WebGLUniformLocation | null;
  uCalm: WebGLUniformLocation | null;
  uPolarity: WebGLUniformLocation | null;
  uColor0: WebGLUniformLocation | null;
  uColor1: WebGLUniformLocation | null;
  uColor2: WebGLUniformLocation | null;
  uColor3: WebGLUniformLocation | null;
  uFftTex: WebGLUniformLocation | null;
  uArtTex: WebGLUniformLocation | null;
  uPrevArtTex: WebGLUniformLocation | null;
  uArtMix: WebGLUniformLocation | null;
  uHasArt: WebGLUniformLocation | null;
}

interface CompiledProgram {
  id: string;
  program: WebGLProgram;
  uniforms: UniformMap;
}

const MAX_CACHED_PROGRAMS = 2;
const ART_TEX_DIM = 64;

export class ShaderEngine {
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
    [0.05, 0.04, 0.04],
    [0.16, 0.09, 0.05],
    [0.91, 0.48, 0.24],
    [0.95, 0.69, 0.46],
  ];
  // Pre-allocated Float32Array views prevent per-frame JS array -> native WebGL copy overhead
  private currentColors: [Float32Array, Float32Array, Float32Array, Float32Array] = [
    new Float32Array([0.05, 0.04, 0.04]),
    new Float32Array([0.16, 0.09, 0.05]),
    new Float32Array([0.91, 0.48, 0.24]),
    new Float32Array([0.95, 0.69, 0.46]),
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
      this.boundProgramId = "";
      this.vao = null;
      this.fftTex = null;
      this.artTex = null;
      this.prevArtTex = null;
      this.hasArt = false;
      this.artPresence = 0;
      this.lastArtKey = "";
    };
    this.handleContextRestored = () => {
      if (this.disposed) return;
      this.contextLost = false;
      this.failedIds.clear();
      this.initContext();
      if (this.lastResizeArgs) {
        const [w, h, s] = this.lastResizeArgs;
        this.resize(w, h, s);
      }
      this.onDirty?.();
      this.onContextRestored?.();
    };
    this.canvas.addEventListener("webglcontextlost", this.handleContextLost);
    this.canvas.addEventListener("webglcontextrestored", this.handleContextRestored);
    this.initContext();
  }

  private initContext(): void {
    const gl = this.canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "low-power",
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      this.fallbackHandler?.();
      return;
    }

    this.gl = gl;
    this.boundProgramId = "";
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);

    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const empty = new Uint8Array(64);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 64, 1, 0, gl.RED, gl.UNSIGNED_BYTE, empty);
    this.fftTex = tex;

    const makeArtTex = (): WebGLTexture | null => {
      const t = gl.createTexture();
      if (!t) return null;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const blank = new Uint8Array([16, 16, 20, 255]);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, blank);
      return t;
    };
    this.artTex = makeArtTex();
    this.prevArtTex = makeArtTex();
    this.hasArt = false;
    this.artMix = 1.0;
    this.artPresence = 0.0;
    this.lastArtKey = "";

    this.fftClearedOnGpu = true;
    this.colorsUniformDirty = true;
    this.dirty = true;
  }

  isSupported(): boolean {
    return this.gl !== null;
  }

  setOnDirty(cb?: () => void): void {
    this.onDirty = cb;
  }

  setOnContextRestored(cb?: () => void): void {
    this.onContextRestored = cb;
  }

  /**
   * Feeds actual rAF inter-frame delta (ms) from uncapped render loops so the adaptive
   * fill-rate governor reacts to real GPU presentation stalls rather than synchronous JS submit time.
   */
  reportFrameDeltaMs(dtMs: number): void {
    if (this.paused || this.contextLost || this.backbufferSuspended) return;
    if (!Number.isFinite(dtMs) || dtMs <= 0 || dtMs > 250) return;
    this.frameDeltaEmaMs = this.frameDeltaEmaMs * 0.88 + dtMs * 0.12;
    if (this.frameDeltaEmaMs > 26) {
      this.fastFrameStreak = 0;
      this.slowFrameStreak += 1;
      if (this.slowFrameStreak >= 18 && this.adaptiveScale > 0.72) {
        this.adaptiveScale = Math.max(0.72, Number((this.adaptiveScale * 0.84).toFixed(2)));
        this.slowFrameStreak = 0;
        if (this.lastResizeArgs) {
          const [w, h, s] = this.lastResizeArgs;
          this.resize(w, h, s);
        }
      }
    } else if (this.frameDeltaEmaMs < 19.5 && this.adaptiveScale < 1.0) {
      this.slowFrameStreak = 0;
      this.fastFrameStreak += 1;
      if (this.fastFrameStreak >= 180) {
        this.adaptiveScale = 1.0;
        this.fastFrameStreak = 0;
        if (this.lastResizeArgs) {
          const [w, h, s] = this.lastResizeArgs;
          this.resize(w, h, s);
        }
      }
    } else {
      this.slowFrameStreak = 0;
    }
  }

  isStaticIdle(reducedMotion: boolean): boolean {
    return (this.paused || reducedMotion) && !this.dirty && !this.isTransitioning();
  }

  private compileShader(type: number, source: string): WebGLShader {
    const gl = this.gl!;
    const shader = gl.createShader(type);
    if (!shader) throw new Error("Unable to allocate shader");
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) || "unknown error";
      gl.deleteShader(shader);
      throw new Error(log);
    }
    return shader;
  }

  syncPluginShaders(sources: Map<string, string>): void {
    // Evict removed plugin shaders cleanly and seed new/updated plugin GLSL sources
    for (const id of Array.from(this.sourceCache.keys())) {
      if (!SHADER_PRESETS.some((p) => p.id === id) && !sources.has(id)) {
        this.sourceCache.delete(id);
        this.failedIds.delete(id);
        const prog = this.programs.get(id);
        if (prog && this.gl) {
          this.gl.deleteProgram(prog.program);
        }
        this.programs.delete(id);
        if (this.activeId === id) {
          this.activeId = "liquid-glass";
          this.dirty = true;
        }
      }
    }
    for (const [id, src] of sources) {
      if (this.sourceCache.get(id) !== src) {
        this.sourceCache.set(id, src);
        this.failedIds.delete(id);
        const old = this.programs.get(id);
        if (old && this.gl) {
          this.gl.deleteProgram(old.program);
        }
        this.programs.delete(id);
        if (this.activeId === id) this.dirty = true;
      }
    }
    if (this.dirty) this.onDirty?.();
  }

  private ensureSourceLoaded(id: string): void {
    if (this.sourceCache.has(id) || this.loadingIds.has(id) || this.failedIds.has(id)) return;
    const preset = getAllShaderPresets().find((p) => p.id === id);
    if (!preset) {
      this.failedIds.add(id);
      return;
    }
    this.loadingIds.add(id);
    preset
      .loadSource()
      .then((src) => {
        if (this.disposed) return;
        this.sourceCache.set(id, src);
        this.dirty = true;
        this.onDirty?.();
      })
      .catch((err) => {
        this.failedIds.add(id);
        console.error(`Shader load error (${id}):`, err);
        if (!this.disposed) {
          this.dirty = true;
          this.onDirty?.();
        }
      })
      .finally(() => {
        this.loadingIds.delete(id);
      });
  }

  private getOrCompileProgram(id: string): CompiledProgram | null {
    if (!this.gl || this.contextLost) return null;
    if (this.failedIds.has(id)) {
      if (id !== "liquid-glass" && !this.failedIds.has("liquid-glass")) {
        return this.getOrCompileProgram("liquid-glass");
      }
      return null;
    }
    const cached = this.programs.get(id);
    if (cached) {
      // Refresh LRU insertion order
      this.programs.delete(id);
      this.programs.set(id, cached);
      return cached;
    }

    const src = this.sourceCache.get(id);
    if (!src) {
      this.ensureSourceLoaded(id);
      return this.programs.get(this.lastDrawnId) ?? null;
    }

    const gl = this.gl;
    try {
      const vs = this.compileShader(gl.VERTEX_SHADER, vertSrc);
      const fs = this.compileShader(gl.FRAGMENT_SHADER, src);
      const program = gl.createProgram();
      if (!program) throw new Error("Unable to allocate program");
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);

      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const log = gl.getProgramInfoLog(program) || "link error";
        gl.deleteProgram(program);
        throw new Error(log);
      }

      // Evict oldest compiled WebGLProgram to cap GPU VRAM usage
      while (this.programs.size >= MAX_CACHED_PROGRAMS) {
        const oldestKey = this.programs.keys().next().value as string | undefined;
        if (!oldestKey) break;
        const old = this.programs.get(oldestKey);
        if (old) gl.deleteProgram(old.program);
        this.programs.delete(oldestKey);
      }

      const compiled: CompiledProgram = {
        id,
        program,
        uniforms: {
          uTime: gl.getUniformLocation(program, "uTime"),
          uResolution: gl.getUniformLocation(program, "uResolution"),
          uMouse: gl.getUniformLocation(program, "uMouse"),
          uBass: gl.getUniformLocation(program, "uBass"),
          uMid: gl.getUniformLocation(program, "uMid"),
          uTreble: gl.getUniformLocation(program, "uTreble"),
          uEnergy: gl.getUniformLocation(program, "uEnergy"),
          uBeatPulse: gl.getUniformLocation(program, "uBeatPulse"),
          uReactivity: gl.getUniformLocation(program, "uReactivity"),
          uCalm: gl.getUniformLocation(program, "uCalm"),
          uPolarity: gl.getUniformLocation(program, "uPolarity"),
          uColor0: gl.getUniformLocation(program, "uColor0"),
          uColor1: gl.getUniformLocation(program, "uColor1"),
          uColor2: gl.getUniformLocation(program, "uColor2"),
          uColor3: gl.getUniformLocation(program, "uColor3"),
          uFftTex: gl.getUniformLocation(program, "uFftTex"),
          uArtTex: gl.getUniformLocation(program, "uArtTex"),
          uPrevArtTex: gl.getUniformLocation(program, "uPrevArtTex"),
          uArtMix: gl.getUniformLocation(program, "uArtMix"),
          uHasArt: gl.getUniformLocation(program, "uHasArt"),
        },
      };
      this.programs.set(id, compiled);
      this.lastDrawnId = id;
      return compiled;
    } catch (err) {
      this.failedIds.add(id);
      console.error(`Shader compile error (${id}):`, err);
      return id !== "liquid-glass" && !this.failedIds.has("liquid-glass")
        ? this.getOrCompileProgram("liquid-glass")
        : null;
    }
  }

  private getActiveFillScale(): number {
    const preset = getAllShaderPresets().find((p) => p.id === this.activeId);
    return preset?.fillScale ?? 1.0;
  }

  setActiveShader(id: string): void {
    const all = getAllShaderPresets();
    const resolved = all.some((p) => p.id === id) ? id : SHADER_PRESETS[0].id;
    const changed = this.activeId !== resolved;
    this.activeId = resolved;
    this.ensureSourceLoaded(resolved);
    if (changed) {
      if (this.lastResizeArgs) {
        const [w, h, s] = this.lastResizeArgs;
        this.resize(w, h, s);
      }
      this.dirty = true;
      this.onDirty?.();
    }
  }

  /**
   * Uploads a compact 64x64 cover texture into the shared WebGL2 context (<16 KB VRAM)
   * and triggers a smooth crossfade from the prior cover inside `album-mesh.frag`.
   */
  setArtworkSource(source: TexImageSource | null, key = ""): void {
    const gl = this.gl;
    if (!gl || this.contextLost) return;
    if (!source) {
      if (this.hasArt) {
        this.hasArt = false;
        this.lastArtKey = "";
        this.dirty = true;
        this.onDirty?.();
      }
      return;
    }
    if (key && key === this.lastArtKey && this.hasArt) return;
    if (!this.artTex || !this.prevArtTex) return;

    // Swap texture handles so previous artwork becomes uPrevArtTex with zero GPU copy
    const oldCurrent = this.artTex;
    this.artTex = this.prevArtTex;
    this.prevArtTex = oldCurrent;

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.artTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    } catch {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      return;
    }
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.prevArtTex);

    const hadArt = this.hasArt;
    this.hasArt = true;
    this.lastArtKey = key;
    this.artMix = hadArt ? 0.0 : 1.0;
    this.dirty = true;
    this.onDirty?.();
  }

  static readonly ART_TEX_SIZE = ART_TEX_DIM;

  setColors(colors: [RgbTriple, RgbTriple, RgbTriple, RgbTriple], polarity: "dark" | "light"): void {
    this.targetColors = colors;
    this.targetPolarity = polarity === "light" ? 1.0 : 0.0;
    this.dirty = true;
    this.onDirty?.();
  }

  setConfig(opts: { reactivity?: number; speed?: number; calm?: number; paused?: boolean }): void {
    if (typeof opts.reactivity === "number") this.reactivity = opts.reactivity;
    if (typeof opts.speed === "number") this.speed = opts.speed;
    if (typeof opts.calm === "number") this.targetCalm = opts.calm;
    if (typeof opts.paused === "boolean") this.paused = opts.paused;
    this.dirty = true;
    this.onDirty?.();
  }

  setPointer(normX: number, normY: number): void {
    this.targetMouse[0] = Math.max(0, Math.min(1, normX));
    this.targetMouse[1] = Math.max(0, Math.min(1, 1.0 - normY));
  }

  isTransitioning(): boolean {
    if (Math.abs(this.targetCalm - this.currentCalm) > 0.004) return true;
    if (Math.abs(this.targetPolarity - this.currentPolarity) > 0.004) return true;
    if (this.artMix < 0.996) return true;
    const targetArtPresence = this.hasArt ? 1.0 : 0.0;
    if (Math.abs(targetArtPresence - this.artPresence) > 0.004) return true;
    for (let i = 0; i < 4; i++) {
      const c = this.currentColors[i];
      const t = this.targetColors[i];
      if (
        Math.abs(t[0] - c[0]) > 0.003 ||
        Math.abs(t[1] - c[1]) > 0.003 ||
        Math.abs(t[2] - c[2]) > 0.003
      ) {
        return true;
      }
    }
    return false;
  }

  resize(widthCss: number, heightCss: number, scaleFactor = 0.78): void {
    this.lastResizeArgs = [widthCss, heightCss, scaleFactor];
    if (!this.gl || this.contextLost || this.backbufferSuspended) return;
    const fill = this.getActiveFillScale();
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5) * scaleFactor * fill * this.adaptiveScale;
    const w = Math.max(2, Math.round(widthCss * dpr));
    const h = Math.max(2, Math.round(heightCss * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.gl.viewport(0, 0, w, h);
      this.dirty = true;
      this.onDirty?.();
    } else {
      this.gl.viewport(0, 0, w, h);
    }
  }

  /**
   * Shrinks the WebGL2 drawing buffer to 1x1 while hidden in the system tray so ANGLE/D3D11
   * releases full-window swapchain backbuffers (~15-40 MB GPU/shared RAM) with zero context loss.
   */
  suspendBackbuffer(): void {
    if (!this.gl || this.contextLost || this.backbufferSuspended) return;
    this.backbufferSuspended = true;
    this.canvas.width = 1;
    this.canvas.height = 1;
    this.gl.viewport(0, 0, 1, 1);
    this.gl.clearColor(0, 0, 0, 1);
    this.gl.clear(this.gl.COLOR_BUFFER_BIT);
    this.gl.flush();
  }

  /**
   * Restores exact full resolution immediately on window reveal so the first visible paint is crisp.
   */
  resumeBackbuffer(): boolean {
    if (!this.backbufferSuspended) return false;
    this.backbufferSuspended = false;
    if (!this.gl || this.contextLost) return false;
    if (this.lastResizeArgs) {
      const [w, h, s] = this.lastResizeArgs;
      const dpr =
        Math.min(window.devicePixelRatio || 1, 1.5) * s * this.getActiveFillScale() * this.adaptiveScale;
      const pw = Math.max(2, Math.round(w * dpr));
      const ph = Math.max(2, Math.round(h * dpr));
      this.canvas.width = pw;
      this.canvas.height = ph;
      this.gl.viewport(0, 0, pw, ph);
    }
    this.dirty = true;
    this.lastResW = 0;
    this.lastResH = 0;
    return true;
  }

  render(dtSeconds: number, audio: AudioAnalysisFrame, reducedMotion: boolean): void {
    const gl = this.gl;
    if (!gl || !this.vao || this.contextLost || this.backbufferSuspended) return;

    const staticMode = this.paused || reducedMotion;
    const transitioning = this.isTransitioning();
    if (staticMode && !this.dirty && !transitioning) {
      // Zero GPU draws when shader motion is paused and transitions have settled
      return;
    }

    const compiled = this.getOrCompileProgram(this.activeId);
    if (!compiled) return;

    const clampedDt = Math.min(Math.max(dtSeconds, 0), 0.1);
    if (!staticMode) {
      this.time += clampedDt * this.speed;
    }

    // In-place palette, calm, and pointer interpolation (zero per-frame heap allocations)
    const lerpRate = staticMode ? 1.0 : Math.min(1, clampedDt * 5.0);
    if (transitioning || this.colorsUniformDirty) {
      for (let i = 0; i < 4; i++) {
        const cur = this.currentColors[i];
        const tgt = this.targetColors[i];
        cur[0] += (tgt[0] - cur[0]) * lerpRate;
        cur[1] += (tgt[1] - cur[1]) * lerpRate;
        cur[2] += (tgt[2] - cur[2]) * lerpRate;
      }
      const calmRate = staticMode ? 1.0 : Math.min(1, clampedDt * 6.0);
      this.currentCalm += (this.targetCalm - this.currentCalm) * calmRate;
      this.currentPolarity += (this.targetPolarity - this.currentPolarity) * lerpRate;
      this.colorsUniformDirty = true;
    }
    const mouseRate = Math.min(1, clampedDt * 5.0);
    if (
      Math.abs(this.targetMouse[0] - this.currentMouse[0]) > 0.0005 ||
      Math.abs(this.targetMouse[1] - this.currentMouse[1]) > 0.0005
    ) {
      this.currentMouse[0] += (this.targetMouse[0] - this.currentMouse[0]) * mouseRate;
      this.currentMouse[1] += (this.targetMouse[1] - this.currentMouse[1]) * mouseRate;
    }

    if (this.artMix < 1.0) {
      this.artMix = staticMode ? 1.0 : Math.min(1.0, this.artMix + clampedDt * 1.45);
    }
    const targetArtPresence = this.hasArt ? 1.0 : 0.0;
    if (Math.abs(targetArtPresence - this.artPresence) > 0.001) {
      this.artPresence = staticMode
        ? targetArtPresence
        : this.artPresence + (targetArtPresence - this.artPresence) * Math.min(1, clampedDt * 4.5);
    }

    const switchedProgram = this.boundProgramId !== compiled.id;
    if (switchedProgram) {
      gl.useProgram(compiled.program);
      gl.bindVertexArray(this.vao);
      if (compiled.uniforms.uFftTex !== null) {
        gl.uniform1i(compiled.uniforms.uFftTex, 0);
      }
      if (compiled.uniforms.uArtTex !== null) {
        gl.uniform1i(compiled.uniforms.uArtTex, 1);
      }
      if (compiled.uniforms.uPrevArtTex !== null) {
        gl.uniform1i(compiled.uniforms.uPrevArtTex, 2);
      }
      this.boundProgramId = compiled.id;
      this.lastResW = 0;
      this.lastResH = 0;
      this.lastUniformAudioZero = false;
      this.lastMouseX = -1;
      this.lastMouseY = -1;
      this.lastSentReact = -1;
      this.lastSentCalm = -1;
      this.lastSentPolarity = -1;
      this.colorsUniformDirty = true;
    }

    // Only upload 64x1 FFT texture when the active shader actually samples uFftTex
    if (
      this.fftTex &&
      compiled.uniforms.uFftTex !== null &&
      (audio.fftActive || !this.fftClearedOnGpu)
    ) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.fftTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 64, 1, gl.RED, gl.UNSIGNED_BYTE, audio.fft);
      this.fftClearedOnGpu = !audio.fftActive;
    }

    const effectiveReact = staticMode ? 0.0 : this.reactivity;
    if (compiled.uniforms.uTime !== null) {
      gl.uniform1f(compiled.uniforms.uTime, this.time);
    }
    if (this.lastResW !== this.canvas.width || this.lastResH !== this.canvas.height) {
      if (compiled.uniforms.uResolution !== null) {
        gl.uniform2f(compiled.uniforms.uResolution, this.canvas.width, this.canvas.height);
      }
      this.lastResW = this.canvas.width;
      this.lastResH = this.canvas.height;
    }
    if (this.lastMouseX !== this.currentMouse[0] || this.lastMouseY !== this.currentMouse[1]) {
      if (compiled.uniforms.uMouse !== null) {
        gl.uniform2f(compiled.uniforms.uMouse, this.currentMouse[0], this.currentMouse[1]);
      }
      this.lastMouseX = this.currentMouse[0];
      this.lastMouseY = this.currentMouse[1];
    }
    if (audio.fftActive || !this.lastUniformAudioZero) {
      if (compiled.uniforms.uBass !== null) gl.uniform1f(compiled.uniforms.uBass, audio.bass);
      if (compiled.uniforms.uMid !== null) gl.uniform1f(compiled.uniforms.uMid, audio.mid);
      if (compiled.uniforms.uTreble !== null) gl.uniform1f(compiled.uniforms.uTreble, audio.treble);
      if (compiled.uniforms.uEnergy !== null) gl.uniform1f(compiled.uniforms.uEnergy, audio.energy);
      if (compiled.uniforms.uBeatPulse !== null) {
        gl.uniform1f(compiled.uniforms.uBeatPulse, audio.beatPulse);
      }
      this.lastUniformAudioZero = !audio.fftActive;
    }
    if (this.lastSentReact !== effectiveReact) {
      if (compiled.uniforms.uReactivity !== null) {
        gl.uniform1f(compiled.uniforms.uReactivity, effectiveReact);
      }
      this.lastSentReact = effectiveReact;
    }
    if (this.lastSentCalm !== this.currentCalm) {
      if (compiled.uniforms.uCalm !== null) {
        gl.uniform1f(compiled.uniforms.uCalm, this.currentCalm);
      }
      this.lastSentCalm = this.currentCalm;
    }
    if (this.lastSentPolarity !== this.currentPolarity) {
      if (compiled.uniforms.uPolarity !== null) {
        gl.uniform1f(compiled.uniforms.uPolarity, this.currentPolarity);
      }
      this.lastSentPolarity = this.currentPolarity;
    }
    if (this.colorsUniformDirty) {
      if (compiled.uniforms.uColor0 !== null) gl.uniform3fv(compiled.uniforms.uColor0, this.currentColors[0]);
      if (compiled.uniforms.uColor1 !== null) gl.uniform3fv(compiled.uniforms.uColor1, this.currentColors[1]);
      if (compiled.uniforms.uColor2 !== null) gl.uniform3fv(compiled.uniforms.uColor2, this.currentColors[2]);
      if (compiled.uniforms.uColor3 !== null) gl.uniform3fv(compiled.uniforms.uColor3, this.currentColors[3]);
      this.colorsUniformDirty = transitioning;
    }

    if (compiled.uniforms.uArtTex !== null && this.artTex && this.prevArtTex) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.artTex);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.prevArtTex);
      if (compiled.uniforms.uArtMix !== null) {
        gl.uniform1f(compiled.uniforms.uArtMix, this.artMix);
      }
      if (compiled.uniforms.uHasArt !== null) {
        gl.uniform1f(compiled.uniforms.uHasArt, this.artPresence);
      }
    }

    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.dirty = false;
  }

  dispose(): void {
    this.disposed = true;
    this.canvas.removeEventListener("webglcontextlost", this.handleContextLost);
    this.canvas.removeEventListener("webglcontextrestored", this.handleContextRestored);
    const gl = this.gl;
    if (!gl) return;
    this.programs.forEach((p) => gl.deleteProgram(p.program));
    this.programs.clear();
    if (this.fftTex) gl.deleteTexture(this.fftTex);
    if (this.artTex) gl.deleteTexture(this.artTex);
    if (this.prevArtTex) gl.deleteTexture(this.prevArtTex);
    if (this.vao) gl.deleteVertexArray(this.vao);
    this.gl = null;
  }
}
