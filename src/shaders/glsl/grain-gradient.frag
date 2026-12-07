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
  p = fract(p * vec2(443.897, 441.423));
  p += dot(p, p.yx + 19.19);
  return fract((p.x + p.y) * p.x);
}

void main() {
  vec2 aspect = vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
  vec2 p = (vUv - 0.5) * aspect;
  float t = uTime * 0.20;
  float react = uReactivity;

  float invSwell = 1.0 / (1.0 + uBass * react * 0.42 + uBeatPulse * react * 0.18);
  vec2 orbA = vec2(sin(t * 0.8) * 0.25, cos(t * 0.6) * 0.18) + (uMouse - 0.5) * 0.18;
  vec2 orbB = vec2(cos(t * 0.5) * -0.28, sin(t * 0.7) * -0.15);

  vec2 dA = p - orbA;
  vec2 dB = p - orbB;
  float gA = exp(-dot(dA, dA) * (2.4 * invSwell));
  float gB = exp(-dot(dB, dB) * (2.8 * invSwell));

  vec3 col = mix(uColor0, uColor1, smoothstep(-0.5, 0.5, vUv.y - 0.1 * sin(vUv.x * 2.5 + t)));
  col = mix(col, uColor2, clamp(gA * (0.65 + uEnergy * react * 0.4), 0.0, 0.92));
  col = mix(col, uColor3, clamp(gB * (0.45 + uMid * react * 0.35), 0.0, 0.85));

  // Analog 35mm fine grain texture
  float grain = (hash21(gl_FragCoord.xy * 0.5 + floor(uTime * 18.0)) - 0.5) * (0.045 + uTreble * react * 0.025);
  col += grain * (uPolarity > 0.5 ? 0.55 : 0.85);

  float readMask = mix(0.0, 0.48, uCalm);
  col = mix(col, uColor0, readMask);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
