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
  vec2 ptr = (uMouse - 0.5) * aspect * 0.14;
  vec2 p = (vUv - 0.5) * aspect - ptr;

  float t = uTime * 0.34;
  float react = uReactivity;

  // Subtle orbital tilt for relativistic accretion disc
  const float ca = 0.985;
  const float sa = -0.174;
  vec2 q = vec2(ca * p.x - sa * p.y, sa * p.x + ca * p.y);

  float r = length(q);
  float theta = r > 1e-5 ? atan(q.y, q.x) : 0.0;
  float fftVal = texture(uFftTex, vec2(abs(theta) * 0.31830989, 0.5)).r * react;

  float rs = 0.175 + uBass * react * 0.022 + uBeatPulse * react * 0.014;

  // Gravitational Einstein halo curving light above and below the shadow
  float einsteinR = rs * (1.28 + 0.08 * sin(theta * 2.0 - t * 0.7));
  float photonD = (r - rs * 1.07) * 32.0;
  float haloD = (r - einsteinR) * 7.2;
  float photonRing = exp(-(photonD * photonD));
  float lensedHalo = exp(-(haloD * haloD)) * (0.45 + 0.55 * abs(sin(theta)));

  // Equatorial relativistic accretion band with Doppler beaming
  vec2 discUv = vec2(q.x, q.y * 5.6);
  float discR = length(discUv);
  float spiral = 0.55 + 0.45 * sin(discR * 26.0 - t * 2.8 + theta * 2.0);
  float discMask = exp(-abs(q.y) * (13.5 - uMid * react * 2.5))
                 * smoothstep(rs * 0.85, rs * 1.25, discR)
                 * exp(-max(discR - rs * 1.35, 0.0) * (2.6 - uEnergy * react * 0.65));
  float doppler = 0.72 + 0.42 * smoothstep(-0.45, 0.55, q.x);
  float disc = discMask * spiral * doppler * (0.85 + fftVal * 0.75 + uBeatPulse * react * 0.35);

  // Event horizon shadow masks rear lensing cleanly
  float horizonMask = smoothstep(rs * 0.96, rs * 1.04, r);
  float frontArc = smoothstep(-0.04, 0.02, -q.y);

  // Subtle background nebula + starlight dust
  vec3 bg = mix(uColor0, uColor1, exp(-r * 1.55) * 0.82);
  vec2 starCell = floor(vUv * vec2(84.0, 48.0));
  float starSeed = hash21(starCell);
  float star = step(0.992, starSeed) * (0.35 + 0.65 * sin(t * 2.5 + starSeed * 62.0)) * (0.55 + uTreble * react * 0.8);
  bg += uColor3 * star * smoothstep(rs * 1.3, rs * 2.6, r) * (uPolarity > 0.5 ? 0.25 : 0.75);

  vec3 warmCore = mix(uColor2, uColor3, 0.58 + 0.22 * doppler);
  vec3 col = bg * horizonMask;
  col += uColor2 * lensedHalo * horizonMask * (0.58 + uEnergy * react * 0.45);
  col += warmCore * photonRing * (0.88 + uBeatPulse * react * 0.55);
  col += mix(uColor2, uColor3, 0.35 + 0.5 * spiral) * disc * mix(horizonMask, 1.0, frontArc);

  float readMask = mix(0.0, 0.48, uCalm);
  col = mix(col, uColor0, readMask);
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
