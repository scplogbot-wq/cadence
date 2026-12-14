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
  float centerDist = abs(uv.x - 0.5) * 2.0;
  float envelope = exp(-centerDist * centerDist * 3.1);
  float fftBaseX = abs(uv.x - 0.5) * 1.9;
  float fftScale = 0.095 * react + 0.018;
  float waveBass = 1.0 + uBass * react;
  float mouseTilt = (uMouse.y - 0.5) * 0.03;
  float invLineWidth = 1.0 / (0.0038 + uBeatPulse * react * 0.0018);
  float strokeCalm = mix(0.95, 0.38, uCalm);
  float polScale = uPolarity > 0.5 ? 0.55 : 1.0;
  float wx1 = uv.x * 11.0 + t * 1.3;
  float wx2 = uv.x * 23.0 - t * 1.9;
  const int ROWS = 16;
  for (int i = 0; i < ROWS; i++) {
    float fi = float(i);
    float normRow = fi * (1.0 / 15.0);
    float rowY = 0.78 - normRow * 0.62;
    float fftSample = texture(uFftTex, vec2(min(fftBaseX + normRow * 0.12, 1.0), 0.5)).r;
    float wave = sin(wx1 + fi * 0.65) * 0.015 + cos(wx2 + fi) * 0.008;
    float lift = (fftSample * fftScale + wave * waveBass) * envelope;
    float yLine = rowY + lift + mouseTilt * (1.0 - normRow);
    float under = 1.0 - smoothstep(yLine - 0.012, yLine + 0.003, uv.y);
    col = mix(col, ridgeFill, under * 0.85);
    float dyNorm = (uv.y - yLine) * invLineWidth;
    float stroke = exp(-(dyNorm * dyNorm));
    vec3 lineHue = mix(uColor2, uColor3, normRow * 0.7 + fftSample * 0.4);
    col = uPolarity > 0.5
      ? mix(col, lineHue, clamp(stroke * strokeCalm * polScale, 0.0, 0.88))
      : col + lineHue * stroke * strokeCalm;
  }
  float readMask = mix(0.0, 0.50, uCalm);
  col = mix(col, uColor0, readMask);
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
