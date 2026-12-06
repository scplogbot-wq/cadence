import vertSrc from "./glsl/quad.vert?raw";
import silkFoldsSrc from "./glsl/silk-folds.frag?raw";
import flutedGlassSrc from "./glsl/fluted-glass.frag?raw";
import waterCausticsSrc from "./glsl/water-caustics.frag?raw";
import auroraCurtainsSrc from "./glsl/aurora-curtains.frag?raw";
import prismDispersionSrc from "./glsl/prism-dispersion.frag?raw";
import gradientMeshSrc from "./glsl/gradient-mesh.frag?raw";
import grainGradientSrc from "./glsl/grain-gradient.frag?raw";
import orbSphereSrc from "./glsl/orb-sphere.frag?raw";
import painterlyHorizonSrc from "./glsl/painterly-horizon.frag?raw";
import ridgelineWavesSrc from "./glsl/ridgeline-waves.frag?raw";
import filmLightLeakSrc from "./glsl/film-light-leak.frag?raw";
import cymaticsHaloSrc from "./glsl/cymatics-halo.frag?raw";
import { RgbTriple } from "../themes/themes";
import { AudioAnalysisFrame } from "../audio/AudioEngine";

export interface ShaderPreset {
  id: string;
  name: string;
  description: string;
  source: string;
}

export const SHADER_PRESETS: ShaderPreset[] = [
  {
    id: "silk-folds",
    name: "Silk Folds",
    description: "Domain-warped liquid satin folds breathing on bass swells",
    source: silkFoldsSrc,
  },
  {
    id: "fluted-glass",
    name: "Fluted Glass",
    description: "Reeded architectural glass refracting moving color columns",
    source: flutedGlassSrc,
  },
  {
    id: "water-caustics",
    name: "Water Caustics",
    description: "Dual-layer refractive caustic lattice pulsing on beats",
    source: waterCausticsSrc,
  },
  {
    id: "aurora-curtains",
    name: "Aurora Curtains",
    description: "S-curve northern light curtains shimmering to treble detail",
    source: auroraCurtainsSrc,
  },
  {
    id: "prism-dispersion",
    name: "Prism Dispersion",
    description: "Spectral chromatic dispersion bands refracting across the deck",
    source: prismDispersionSrc,
  },
  {
    id: "gradient-mesh",
    name: "Gradient Mesh",
    description: "Organic 5-node fluid color mesh with filmic anti-band dithering",
    source: gradientMeshSrc,
  },
  {
    id: "grain-gradient",
    name: "Grain Gradient",
    description: "Luminous slow-breathing studio washes with 35mm analog grain",
    source: grainGradientSrc,
  },
  {
    id: "orb-sphere",
    name: "Resonant Orb",
    description: "Raymarched translucent SDF sphere with audio-modulated Fresnel rim",
    source: orbSphereSrc,
  },
  {
    id: "painterly-horizon",
    name: "Painterly Horizon",
    description: "Layered atmospheric ridges shifting luminance with track energy",
    source: painterlyHorizonSrc,
  },
  {
    id: "ridgeline-waves",
    name: "Harmonic Ridgelines",
    description: "Stacked studio spectrum ridgelines driven live by 64 FFT bins",
    source: ridgelineWavesSrc,
  },
  {
    id: "film-light-leak",
    name: "Film Light Leak",
    description: "Warm optical lens flares and soft bokeh discs drifting smoothly",
    source: filmLightLeakSrc,
  },
  {
    id: "cymatics-halo",
    name: "Cymatics Halo",
    description: "Chladni radial standing-wave interference tuned to harmonics",
    source: cymaticsHaloSrc,
  },
];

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
}

interface CompiledProgram {
  program: WebGLProgram;
  uniforms: UniformMap;
}

export class ShaderEngine {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private programs = new Map<string, CompiledProgram>();
  private vao: WebGLVertexArrayObject | null = null;
  private fftTex: WebGLTexture | null = null;

  private activeId = SHADER_PRESETS[0].id;
  private time = 0;
  private paused = false;
  private reactivity = 0.85;
  private speed = 1.0;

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
  private currentColors: [RgbTriple, RgbTriple, RgbTriple, RgbTriple] = [
    [0.05, 0.04, 0.04],
    [0.16, 0.09, 0.05],
    [0.91, 0.48, 0.24],
    [0.95, 0.69, 0.46],
  ];

  private fallbackHandler?: () => void;

  constructor(canvas: HTMLCanvasElement, onContextFailed?: () => void) {
    this.canvas = canvas;
    this.fallbackHandler = onContextFailed;
    this.initContext();
  }

  private initContext(): void {
    const gl = this.canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "high-performance",
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      this.fallbackHandler?.();
      return;
    }

    this.gl = gl;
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

    this.canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      this.programs.clear();
    });
    this.canvas.addEventListener("webglcontextrestored", () => {
      this.initContext();
    });
  }

  isSupported(): boolean {
    return this.gl !== null;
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

  private getOrCompileProgram(id: string): CompiledProgram | null {
    if (!this.gl) return null;
    const cached = this.programs.get(id);
    if (cached) return cached;

    const preset = SHADER_PRESETS.find((p) => p.id === id) ?? SHADER_PRESETS[0];
    const gl = this.gl;
    try {
      const vs = this.compileShader(gl.VERTEX_SHADER, vertSrc);
      const fs = this.compileShader(gl.FRAGMENT_SHADER, preset.source);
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

      const compiled: CompiledProgram = {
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
        },
      };
      this.programs.set(preset.id, compiled);
      return compiled;
    } catch (err) {
      console.error(`Shader compile error (${preset.id}):`, err);
      return null;
    }
  }

  /**
   * Pre-compile every shader in the catalog and return any failure diagnostics.
   */
  verifyAllShaders(): { total: number; failures: Array<{ id: string; error: string }> } {
    const failures: Array<{ id: string; error: string }> = [];
    if (!this.gl) {
      return { total: SHADER_PRESETS.length, failures: [{ id: "webgl2", error: "Context unavailable" }] };
    }
    const gl = this.gl;
    for (const preset of SHADER_PRESETS) {
      try {
        const vs = this.compileShader(gl.VERTEX_SHADER, vertSrc);
        const fs = this.compileShader(gl.FRAGMENT_SHADER, preset.source);
        const prog = gl.createProgram();
        if (!prog) throw new Error("Program allocation failed");
        gl.attachShader(prog, vs);
        gl.attachShader(prog, fs);
        gl.linkProgram(prog);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
          const msg = gl.getProgramInfoLog(prog) || "Link failed";
          gl.deleteProgram(prog);
          throw new Error(msg);
        }
        gl.deleteProgram(prog);
      } catch (err) {
        failures.push({ id: preset.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { total: SHADER_PRESETS.length, failures };
  }

  setActiveShader(id: string): void {
    this.activeId = id;
  }

  setColors(colors: [RgbTriple, RgbTriple, RgbTriple, RgbTriple], polarity: "dark" | "light"): void {
    this.targetColors = colors;
    this.targetPolarity = polarity === "light" ? 1.0 : 0.0;
  }

  setConfig(opts: { reactivity?: number; speed?: number; calm?: number; paused?: boolean }): void {
    if (typeof opts.reactivity === "number") this.reactivity = opts.reactivity;
    if (typeof opts.speed === "number") this.speed = opts.speed;
    if (typeof opts.calm === "number") this.targetCalm = opts.calm;
    if (typeof opts.paused === "boolean") this.paused = opts.paused;
  }

  setPointer(normX: number, normY: number): void {
    this.targetMouse = [
      Math.max(0, Math.min(1, normX)),
      Math.max(0, Math.min(1, 1.0 - normY)),
    ];
  }

  resize(widthCss: number, heightCss: number, scaleFactor = 0.85): void {
    if (!this.gl) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5) * scaleFactor;
    const w = Math.max(2, Math.round(widthCss * dpr));
    const h = Math.max(2, Math.round(heightCss * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.gl.viewport(0, 0, w, h);
    }
  }

  render(dtSeconds: number, audio: AudioAnalysisFrame, reducedMotion: boolean): void {
    const gl = this.gl;
    if (!gl || !this.vao) return;

    const compiled = this.getOrCompileProgram(this.activeId);
    if (!compiled) return;

    const clampedDt = Math.min(Math.max(dtSeconds, 0), 0.05);
    if (!this.paused && !reducedMotion) {
      this.time += clampedDt * this.speed;
    }

    // Smooth palette, calm, and pointer transitions
    const lerpRate = Math.min(1, clampedDt * 4.5);
    for (let i = 0; i < 4; i++) {
      this.currentColors[i] = [
        this.currentColors[i][0] + (this.targetColors[i][0] - this.currentColors[i][0]) * lerpRate,
        this.currentColors[i][1] + (this.targetColors[i][1] - this.currentColors[i][1]) * lerpRate,
        this.currentColors[i][2] + (this.targetColors[i][2] - this.currentColors[i][2]) * lerpRate,
      ];
    }
    this.currentCalm += (this.targetCalm - this.currentCalm) * Math.min(1, clampedDt * 6.0);
    this.currentPolarity += (this.targetPolarity - this.currentPolarity) * lerpRate;
    this.currentMouse[0] += (this.targetMouse[0] - this.currentMouse[0]) * Math.min(1, clampedDt * 5.0);
    this.currentMouse[1] += (this.targetMouse[1] - this.currentMouse[1]) * Math.min(1, clampedDt * 5.0);

    gl.useProgram(compiled.program);
    gl.bindVertexArray(this.vao);

    if (this.fftTex) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.fftTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 64, 1, gl.RED, gl.UNSIGNED_BYTE, audio.fft);
      gl.uniform1i(compiled.uniforms.uFftTex, 0);
    }

    const effectiveReact = this.paused || reducedMotion ? 0.0 : this.reactivity;
    gl.uniform1f(compiled.uniforms.uTime, this.time);
    gl.uniform2f(compiled.uniforms.uResolution, this.canvas.width, this.canvas.height);
    gl.uniform2f(compiled.uniforms.uMouse, this.currentMouse[0], this.currentMouse[1]);
    gl.uniform1f(compiled.uniforms.uBass, audio.bass);
    gl.uniform1f(compiled.uniforms.uMid, audio.mid);
    gl.uniform1f(compiled.uniforms.uTreble, audio.treble);
    gl.uniform1f(compiled.uniforms.uEnergy, audio.energy);
    gl.uniform1f(compiled.uniforms.uBeatPulse, audio.beatPulse);
    gl.uniform1f(compiled.uniforms.uReactivity, effectiveReact);
    gl.uniform1f(compiled.uniforms.uCalm, this.currentCalm);
    gl.uniform1f(compiled.uniforms.uPolarity, this.currentPolarity);
    gl.uniform3fv(compiled.uniforms.uColor0, this.currentColors[0]);
    gl.uniform3fv(compiled.uniforms.uColor1, this.currentColors[1]);
    gl.uniform3fv(compiled.uniforms.uColor2, this.currentColors[2]);
    gl.uniform3fv(compiled.uniforms.uColor3, this.currentColors[3]);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  dispose(): void {
    const gl = this.gl;
    if (!gl) return;
    this.programs.forEach((p) => gl.deleteProgram(p.program));
    this.programs.clear();
    if (this.fftTex) gl.deleteTexture(this.fftTex);
    if (this.vao) gl.deleteVertexArray(this.vao);
    this.gl = null;
  }
}
