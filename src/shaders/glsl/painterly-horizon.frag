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
  vec2 sunPos = vec2(0.5 + (uMouse.x - 0.5) * 0.25, 0.68 + uBass * react * 0.06);
  float sunGlow = exp(-dot(uv - sunPos, uv - sunPos) * (4.5 - uEnergy * react * 1.4));
  float polScale = uPolarity > 0.5 ? 0.42 : 1.0;
  vec3 col = mix(uColor1, uColor0, smoothstep(0.15, 0.95, uv.y));
  col += uColor3 * sunGlow * (0.45 + uBeatPulse * react * 0.35) * polScale;
  float fftVal = texture(uFftTex, vec2(clamp(uv.x, 0.0, 1.0), 0.5)).r;
  float fftBoost = fftVal * react * 0.035;
  for (int i = 0; i < 5; i++) {
    float fi = float(i);
    float depth = fi / 4.0;
    float baseH = 0.56 - fi * 0.10;
    float drift = t * (0.4 + depth * 0.9);
    float h = baseH + ridgeNoise(uv.x * (1.8 + fi * 0.65) + drift, fi * 4.2) * (0.065 + uMid * react * 0.03);
    h += fftBoost * (1.0 - depth * 0.6);
    float edge = 1.0 - smoothstep(h - 0.008, h + 0.008, uv.y);
    float mist = exp(-abs(uv.y - h) * 14.0) * (0.20 + uTreble * react * 0.22);
    vec3 ridgeHue = mix(uColor2, uColor0, 0.35 + depth * 0.58);
    col = mix(col, ridgeHue, edge);
    col += uColor3 * mist * (1.0 - depth * 0.55) * polScale;
  }
  float readMask = mix(0.0, 0.52, uCalm);
  col = mix(col, uColor0, readMask);
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
