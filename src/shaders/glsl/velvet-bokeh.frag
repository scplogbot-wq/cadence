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

float bokehDisc(vec2 p, vec2 center, float radius, float softness) {
  vec2 dp = p - center;
  float outer = radius + softness;
  float d2 = dot(dp, dp);
  if (d2 >= outer * outer) return 0.0;
  float d = sqrt(d2);
  float fill = smoothstep(outer, radius - softness, d);
  float rim = smoothstep(radius + softness * 0.5, radius, d)
            * smoothstep(radius - softness * 1.4, radius - softness * 0.2, d);
  return fill * 0.55 + rim * 0.65;
}

void main() {
  vec2 aspect = vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
  vec2 p = (vUv - 0.5) * aspect;
  vec2 ptr = (uMouse - 0.5) * aspect * 0.22;

  float t = uTime * 0.26;
  float react = uReactivity;
  float beatBoost = uBeatPulse * react * 0.025;
  float polScale = uPolarity > 0.5 ? 0.52 : 0.85;

  // Soft studio gradient foundation
  vec3 col = mix(uColor0, uColor1, smoothstep(-0.65, 0.75, p.y * 0.7 + p.x * 0.35 + 0.15));

  // 7 depth-layered translucent glass bokeh orbs synced to FFT slices
  for (int i = 0; i < 7; i++) {
    float fi = float(i);
    float fftSample = texture(uFftTex, vec2((fi + 0.5) * 0.125, 0.5)).r * react;
    float angle = fi * 1.18 + t * (0.45 + 0.08 * fi);
    vec2 drift = vec2(
      cos(angle) * (0.28 + 0.08 * mod(fi, 3.0)),
      sin(angle * 0.82 + fi) * (0.22 + 0.05 * mod(fi + 1.0, 3.0))
    );
    vec2 center = drift + ptr * (0.4 + 0.12 * fi);
    float radius = 0.14 + 0.035 * mod(fi, 4.0) + fftSample * 0.09 + beatBoost;
    float softness = 0.055 + 0.025 * mod(fi, 3.0);
    float b = bokehDisc(p, center, radius, softness);
    if (b > 0.0) {
      vec3 orbCol = mix(uColor2, uColor3, fi * (1.0 / 6.0));
      col += orbCol * b * (0.18 + fftSample * 0.22) * polScale;
    }
  }

  // Gentle studio bloom horizon
  float glow = exp(-length(p - ptr * 0.5) * (1.85 - uBass * react * 0.45));
  col += mix(uColor1, uColor2, 0.5) * glow * (uPolarity > 0.5 ? 0.14 : 0.24);

  float readMask = mix(0.0, 0.48, uCalm);
  col = mix(col, uColor0, readMask);
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
