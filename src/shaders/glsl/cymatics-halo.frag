float hash21(vec2 p) {
  p = fract(p * vec2(234.34, 435.345));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}
void main() {
  vec2 aspect = vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
  vec2 p = (vUv - 0.5) * aspect - (uMouse - 0.5) * 0.12;
  float t = uTime * 0.45;
  float react = uReactivity;
  float r = length(p);
  float theta = r > 1e-5 ? atan(p.y, p.x) : 0.0;
  float fftAngle = texture(uFftTex, vec2(abs(theta) * 0.31830989, 0.5)).r;
  float nVal = 3.0 + uMid * react * 3.0;
  float mVal = 5.0 + uBass * react * 3.0;
  float n0 = floor(nVal), m0 = floor(mVal);
  float nf = smoothstep(0.15, 0.85, fract(nVal));
  float mf = smoothstep(0.15, 0.85, fract(mVal));
  float rScaled = r * 6.5;
  float c00 = cos(n0 * theta + t * 0.6) * sin(m0 * rScaled - t * 1.4)
            - sin(m0 * theta - t * 0.5) * cos(n0 * rScaled + t);
  float c10 = cos((n0 + 1.0) * theta + t * 0.6) * sin(m0 * rScaled - t * 1.4)
            - sin(m0 * theta - t * 0.5) * cos((n0 + 1.0) * rScaled + t);
  float c01 = cos(n0 * theta + t * 0.6) * sin((m0 + 1.0) * rScaled - t * 1.4)
            - sin((m0 + 1.0) * theta - t * 0.5) * cos(n0 * rScaled + t);
  float c11 = cos((n0 + 1.0) * theta + t * 0.6) * sin((m0 + 1.0) * rScaled - t * 1.4)
            - sin((m0 + 1.0) * theta - t * 0.5) * cos((n0 + 1.0) * rScaled + t);
  float chladni = mix(mix(c00, c10, nf), mix(c01, c11, nf), mf);
  float nodalLines = exp(-abs(chladni) * (8.5 - uEnergy * react * 3.5));
  float haloD = (r - (0.36 + fftAngle * react * 0.12 + uBeatPulse * react * 0.04)) * 9.0;
  float haloRing = exp(-(haloD * haloD));
  float outerFade = exp(-r * 1.85);
  vec3 col = mix(uColor0, uColor1, outerFade * 0.9);
  col += uColor2 * nodalLines * outerFade * (0.48 + uEnergy * react * 0.52);
  col += uColor3 * haloRing * (0.52 + uTreble * react * 0.45);
  float readMask = mix(0.0, 0.54, uCalm);
  col = mix(col, uColor0, readMask);
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
