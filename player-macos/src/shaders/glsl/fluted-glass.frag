#version 300 es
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

float hash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

// Hoisted single-pass color evaluation with cheap per-channel dispersion
vec3 evalField(vec2 uv, vec2 c1, vec2 c2, float k1, float k2, float eGain, float fftGain) {
  vec2 v1 = uv - c1;
  vec2 v2 = uv - c2;
  float d1 = exp(-dot(v1, v1) * k1);
  float d2 = exp(-dot(v2, v2) * k2);
  vec3 base = mix(uColor0, uColor1, clamp(uv.y * 0.75 + 0.15, 0.0, 1.0));
  base = mix(base, uColor2, clamp(d1 * eGain, 0.0, 1.0));
  return mix(base, uColor3, clamp(d2 * fftGain, 0.0, 1.0));
}

void main() {
  float t = uTime * 0.55;
  float react = uReactivity;
  float flutes = mix(34.0, 48.0, clamp(uResolution.x / 1600.0, 0.0, 1.0));
  float flutePhase = fract(vUv.x * flutes) * 2.0 - 1.0;

  float refractOffset = flutePhase * (0.018 + uBass * react * 0.018 + (uMouse.x - 0.5) * 0.015);
  vec2 refractedUv = vec2(clamp(vUv.x - refractOffset, 0.0, 1.0), vUv.y + sin(flutePhase * 1.57) * 0.012);

  // Compute field centers and FFT sample ONCE instead of 3x per pixel
  vec2 c1 = vec2(0.32 + 0.22 * sin(t * 0.41), 0.48 + 0.18 * cos(t * 0.33));
  vec2 c2 = vec2(0.70 + 0.18 * cos(t * 0.37), 0.54 + 0.22 * sin(t * 0.29));
  float k1 = 3.2 - uBass * react * 1.4;
  float k2 = 3.6 - uMid * react * 1.3;
  float fftVal = texture(uFftTex, vec2(refractedUv.x, 0.5)).r;
  float eGain = 0.65 + uEnergy * react * 0.5;
  float fftGain = 0.48 + fftVal * react * 0.65;

  vec3 col;
  col.r = evalField(refractedUv + vec2(0.004, 0.0), c1, c2, k1, k2, eGain, fftGain).r;
  col.g = evalField(refractedUv, c1, c2, k1, k2, eGain, fftGain).g;
  col.b = evalField(refractedUv - vec2(0.004, 0.0), c1, c2, k1, k2, eGain, fftGain).b;

  float absPhase = abs(flutePhase);
  float inv = clamp(1.0 - absPhase, 0.0, 1.0);
  float edgeCatch = inv * inv * inv * inv;
  float specular = smoothstep(0.45, 0.98, absPhase) * (0.09 + uTreble * react * 0.16);
  col += mix(uColor3, vec3(1.0), 0.35) * specular * (uPolarity > 0.5 ? 0.45 : 0.75);
  col *= 1.0 - edgeCatch * 0.06;

  col = mix(col, uColor0, uCalm * 0.50);
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
