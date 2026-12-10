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
  vec2 p = (vUv - 0.5) * aspect - (uMouse - 0.5) * 0.12;
  float t = uTime * 0.45;
  float react = uReactivity;

  float r = length(p);
  float theta = r > 1e-5 ? atan(p.y, p.x) : 0.0;
  float fftAngle = texture(uFftTex, vec2(abs(theta) * 0.31830989, 0.5)).r;

  // Chladni radial standing-wave interference nodes
  float nMode = 3.0 + floor(uMid * react * 3.0);
  float mMode = 5.0 + floor(uBass * react * 3.0);
  float rScaled = r * 6.5;
  float chladni = cos(nMode * theta + t * 0.6) * sin(mMode * rScaled - t * 1.4)
                - sin(mMode * theta - t * 0.5) * cos(nMode * rScaled + t);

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
