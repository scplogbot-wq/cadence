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
  return 1.0 - smoothstep(radius - softness, outer, sqrt(d2));
}

void main() {
  vec2 aspect = vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
  vec2 p = (vUv - 0.5) * aspect;
  float t = uTime * 0.24;
  float react = uReactivity;

  // Warm analog edge light leak washes
  float dxL = vUv.x - (0.14 + 0.08 * sin(t));
  float dxR = vUv.x - (0.88 + 0.06 * cos(t * 0.8));
  float sideWash = exp(-(dxL * dxL) * (3.6 - uBass * react * 1.4));
  float rightFlare = exp(-(dxR * dxR) * (5.0 - uMid * react * 1.6));

  vec3 col = mix(uColor0, uColor1, smoothstep(0.0, 1.0, vUv.y));
  col += uColor2 * sideWash * (0.42 + uEnergy * react * 0.42);
  col += uColor3 * rightFlare * (0.35 + uBeatPulse * react * 0.35);

  // Soft out-of-focus optical bokeh circles (squared-distance early reject)
  vec2 mOff = uMouse - 0.5;
  float bassRad = uBass * react * 0.035;
  float discGain = 0.12 + uTreble * react * 0.12;
  for (int i = 0; i < 6; i++) {
    float fi = float(i);
    vec2 center = vec2(
      sin(t * (0.45 + fi * 0.11) + fi * 2.1) * 0.55,
      cos(t * (0.38 + fi * 0.09) + fi * 1.7) * 0.34
    ) + mOff * (0.12 + fi * 0.02);
    float rad = 0.08 + fract(fi * 0.37) * 0.12 + bassRad;
    float disc = bokehDisc(p, center, rad, 0.065);
    if (disc > 0.0) {
      col += mix(uColor2, uColor3, fract(fi * 0.61)) * disc * discGain;
    }
  }

  float readMask = mix(0.0, 0.50, uCalm);
  col = mix(col, uColor0, readMask);
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
