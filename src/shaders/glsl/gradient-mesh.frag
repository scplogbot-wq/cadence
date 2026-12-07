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
  vec2 p = vUv * aspect;
  float t = uTime * 0.28;
  float react = uReactivity;
  float invRadBoost = 1.0 / (1.0 + uBass * react * 0.48 + uBeatPulse * react * 0.22);

  vec2 n0 = vec2(0.22, 0.25) * aspect + 0.12 * vec2(sin(t * 0.7), cos(t * 0.5));
  vec2 n1 = vec2(0.78, 0.28) * aspect + 0.14 * vec2(cos(t * 0.6), sin(t * 0.8));
  vec2 n2 = vec2(0.68, 0.76) * aspect + 0.13 * vec2(sin(t * 0.9), cos(t * 0.4)) + (uMouse - 0.5) * 0.15;
  vec2 n3 = vec2(0.25, 0.74) * aspect + 0.11 * vec2(cos(t * 0.5), sin(t * 0.7));

  vec2 d0 = p - n0;
  vec2 d1 = p - n1;
  vec2 d2 = p - n2;
  vec2 d3 = p - n3;
  float w0 = exp(-dot(d0, d0) * (2.2 * invRadBoost));
  float w1 = exp(-dot(d1, d1) * (2.4 * invRadBoost));
  float w2 = exp(-dot(d2, d2) * (2.1 * invRadBoost));
  float w3 = exp(-dot(d3, d3) * (2.5 * invRadBoost));
  float wSum = max(w0 + w1 + w2 + w3 + 0.35, 0.001);

  vec3 col = (uColor0 * (w0 + 0.35) + uColor1 * w1 + uColor2 * w2 + uColor3 * w3) / wSum;
  col = mix(col, uColor2, uEnergy * react * 0.16 * w2);

  float readMask = mix(0.0, 0.48, uCalm);
  col = mix(col, uColor0, readMask);
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
