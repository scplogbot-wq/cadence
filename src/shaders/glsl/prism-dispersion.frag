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
  vec2 aspect = vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
  vec2 p = (vUv - 0.5) * aspect;
  vec2 focus = (uMouse - 0.5) * aspect * 0.35;
  float t = uTime * 0.32;
  float react = uReactivity;

  float angle = 0.42 + sin(t * 0.35) * 0.18 + uMid * react * 0.14;
  float ca = cos(angle);
  float sa = sin(angle);
  vec2 d = p - focus;
  vec2 q = vec2(ca * d.x - sa * d.y, sa * d.x + ca * d.y);

  // Hoist shared wave displacement once instead of 3x trig per pixel
  float spread = 0.045 + uTreble * react * 0.055 + uBeatPulse * react * 0.02;
  float waveY = q.y + sin(q.x * 2.3 + t) * 0.12;
  float beamA = exp(-abs(waveY - spread) * 6.5);
  float beamB = exp(-abs(waveY) * 5.8);
  float beamC = exp(-abs(waveY + spread) * 6.5);

  vec3 spectral = vec3(0.0);
  spectral += uColor2 * beamA * (0.72 + uBass * react * 0.55);
  spectral += mix(uColor2, uColor3, 0.5) * beamB * (0.65 + uMid * react * 0.45);
  spectral += uColor3 * beamC * (0.72 + uTreble * react * 0.55);

  float glowBand = exp(-length(q * vec2(0.55, 2.2)) * (1.8 - uEnergy * react * 0.6));
  vec3 base = mix(uColor0, uColor1, smoothstep(-0.6, 0.7, p.x * 0.5 + p.y * 0.6));
  vec3 col = base + spectral * (uPolarity > 0.5 ? 0.55 : 0.90) + uColor3 * glowBand * 0.18;

  float readMask = mix(0.0, 0.48, uCalm);
  col = mix(col, uColor0, readMask);
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
