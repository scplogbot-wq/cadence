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
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float noise1d(float x) {
  float i = floor(x);
  float f = fract(x);
  float u = f * f * (3.0 - 2.0 * f);
  return mix(hash21(vec2(i, 1.0)), hash21(vec2(i + 1.0, 1.0)), u);
}

void main() {
  vec2 uv = vUv;
  float react = uReactivity;
  float t = uTime * 0.25;

  vec3 col = mix(uColor0, uColor1, smoothstep(0.0, 0.9, 1.0 - uv.y));
  float fftVal = texture(uFftTex, vec2(uv.x, 0.5)).r;

  for (int i = 0; i < 3; i++) {
    float fi = float(i);
    float freq = 2.4 + fi * 1.1;
    float sway = sin(uv.x * freq + t * (0.9 + fi * 0.25) + uMouse.x * 1.5) * 0.11;
    float harmonic = sin(uv.x * (freq * 2.1) - t * 0.7 + fi) * (0.04 + uMid * react * 0.045);
    float bandY = 0.42 + fi * 0.14 + sway + harmonic;

    float dy = uv.y - bandY;
    float hem = exp(-abs(dy) * mix(16.0, 10.0, uEnergy * react));
    float upwardRays = smoothstep(-0.04, 0.34, dy) * exp(-max(dy, 0.0) * (3.8 - fftVal * react * 1.6));
    float rayShimmer = 0.65 + 0.35 * noise1d(uv.x * 24.0 + t * 2.2 + fi * 9.0);
    float curtain = (hem * 0.85 + upwardRays * 0.9) * rayShimmer;

    vec3 bandHue = mix(uColor2, uColor3, fi * 0.42 + uTreble * react * 0.25);
    col += bandHue * curtain * (0.45 + uBass * react * 0.35);
  }

  float readMask = mix(0.0, 0.52, uCalm);
  col = mix(col, uColor0, readMask);
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
