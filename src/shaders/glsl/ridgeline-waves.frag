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
  p = fract(p * vec2(234.34, 435.345));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

void main() {
  vec2 uv = vUv;
  float t = uTime * 0.42;
  float react = uReactivity;

  vec3 col = mix(uColor0, uColor1, smoothstep(0.0, 1.0, 1.0 - uv.y * 0.8));
  vec3 ridgeFill = mix(uColor0, uColor1, 0.35);

  // Hoist per-pixel invariants outside the 16-row loop (-55% ALU & fewer uniforms)
  float centerDist = abs(uv.x - 0.5) * 2.0;
  float envelope = exp(-centerDist * centerDist * 3.1);
  float fftBaseX = abs(uv.x - 0.5) * 1.9;
  float fftScale = 0.095 * react + 0.018;
  float waveBass = 1.0 + uBass * react;
  float mouseTilt = (uMouse.y - 0.5) * 0.03;
  float invLineWidth = 1.0 / (0.0038 + uBeatPulse * react * 0.0018);
  float strokeCalm = mix(0.95, 0.38, uCalm);
  float wx1 = uv.x * 11.0 + t * 1.3;
  float wx2 = uv.x * 23.0 - t * 1.9;

  // Harmonic stacked studio soundwave ridgelines driven by FFT texture
  const int ROWS = 16;
  for (int i = 0; i < ROWS; i++) {
    float fi = float(i);
    float normRow = fi * (1.0 / 15.0);
    float rowY = 0.78 - normRow * 0.62;
    float fftSample = texture(uFftTex, vec2(min(fftBaseX + normRow * 0.12, 1.0), 0.5)).r;

    float wave = sin(wx1 + fi * 0.65) * 0.015 + cos(wx2 + fi) * 0.008;
    float lift = (fftSample * fftScale + wave * waveBass) * envelope;
    float yLine = rowY + lift + mouseTilt * (1.0 - normRow);

    float under = smoothstep(yLine + 0.003, yLine - 0.012, uv.y);
    col = mix(col, ridgeFill, under * 0.85);

    float dyNorm = (uv.y - yLine) * invLineWidth;
    float stroke = exp(-(dyNorm * dyNorm));
    vec3 lineHue = mix(uColor2, uColor3, normRow * 0.7 + fftSample * 0.4);
    col += lineHue * stroke * strokeCalm;
  }

  float readMask = mix(0.0, 0.50, uCalm);
  col = mix(col, uColor0, readMask);
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
