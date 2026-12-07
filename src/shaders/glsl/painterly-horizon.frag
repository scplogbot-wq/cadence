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

float ridgeNoise(float x, float seed) {
  float a = sin(x * 1.8 + seed) * 0.5;
  float b = sin(x * 3.7 - seed * 1.3) * 0.28;
  float c = sin(x * 7.3 + seed * 2.1) * 0.12;
  return a + b + c;
}

void main() {
  vec2 uv = vUv;
  float t = uTime * 0.18;
  float react = uReactivity;

  // Sky dome with subtle solar/lunar luminance glow
  vec2 sunPos = vec2(0.5 + (uMouse.x - 0.5) * 0.25, 0.68 + uBass * react * 0.06);
  float sunGlow = exp(-dot(uv - sunPos, uv - sunPos) * (4.5 - uEnergy * react * 1.4));
  vec3 col = mix(uColor1, uColor0, smoothstep(0.15, 0.95, uv.y));
  col += uColor3 * sunGlow * (0.45 + uBeatPulse * react * 0.35);

  // Hoist single FFT sample outside the 5-layer hill loop
  float fftVal = texture(uFftTex, vec2(clamp(uv.x, 0.0, 1.0), 0.5)).r;
  float fftBoost = fftVal * react * 0.035;

  // 5 layered atmospheric hills
  for (int i = 0; i < 5; i++) {
    float fi = float(i);
    float depth = fi / 4.0;
    float baseH = 0.56 - fi * 0.10;
    float drift = t * (0.4 + depth * 0.9);
    float h = baseH + ridgeNoise(uv.x * (1.8 + fi * 0.65) + drift, fi * 4.2) * (0.065 + uMid * react * 0.03);
    h += fftBoost * (1.0 - depth * 0.6);

    float edge = smoothstep(h + 0.008, h - 0.008, uv.y);
    float mist = exp(-abs(uv.y - h) * 14.0) * (0.20 + uTreble * react * 0.22);

    vec3 ridgeHue = mix(uColor2, uColor0, 0.35 + depth * 0.58);
    col = mix(col, ridgeHue, edge);
    col += uColor3 * mist * (1.0 - depth * 0.55);
  }

  float readMask = mix(0.0, 0.52, uCalm);
  col = mix(col, uColor0, readMask);
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
