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

void main() {
  vec2 uv = vUv;
  float t = uTime * 0.42;
  float react = uReactivity;

  vec3 col = mix(uColor0, uColor1, smoothstep(0.0, 1.0, 1.0 - uv.y * 0.8));

  // Harmonic stacked Joy-Division / studio soundwave ridgelines driven by FFT texture
  const int ROWS = 16;
  for (int i = 0; i < ROWS; i++) {
    float fi = float(i);
    float normRow = fi / float(ROWS - 1);
    float rowY = 0.78 - normRow * 0.62;

    float centerDist = abs(uv.x - 0.5) * 2.0;
    float envelope = exp(-centerDist * centerDist * 3.1);
    float fftSample = texture(uFftTex, vec2(clamp(abs(uv.x - 0.5) * 1.9 + normRow * 0.12, 0.0, 1.0), 0.5)).r;

    float wave = sin(uv.x * 11.0 + t * 1.3 + fi * 0.65) * 0.015
               + cos(uv.x * 23.0 - t * 1.9 + fi) * 0.008;
    float lift = (fftSample * (0.095 * react + 0.018) + wave * (1.0 + uBass * react)) * envelope;
    float yLine = rowY + lift + (uMouse.y - 0.5) * 0.03 * (1.0 - normRow);

    // Occlude lines behind foreground ridges for crisp depth
    float under = smoothstep(yLine + 0.003, yLine - 0.012, uv.y);
    col = mix(col, mix(uColor0, uColor1, 0.35), under * 0.85);

    float lineWidth = 0.0038 + uBeatPulse * react * 0.0018;
    float stroke = exp(-pow((uv.y - yLine) / lineWidth, 2.0));
    vec3 lineHue = mix(uColor2, uColor3, normRow * 0.7 + fftSample * 0.4);
    col += lineHue * stroke * mix(0.95, 0.38, uCalm);
  }

  float readMask = mix(0.0, 0.50, uCalm);
  col = mix(col, uColor0, readMask);
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
