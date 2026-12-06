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
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

vec3 fieldColor(vec2 uv, float t) {
  float fftVal = texture(uFftTex, vec2(clamp(uv.x, 0.0, 1.0), 0.5)).r;
  float react = uReactivity;
  vec2 c1 = vec2(0.32 + 0.22 * sin(t * 0.41), 0.48 + 0.18 * cos(t * 0.33));
  vec2 c2 = vec2(0.70 + 0.18 * cos(t * 0.37), 0.54 + 0.22 * sin(t * 0.29));
  float d1 = exp(-dot(uv - c1, uv - c1) * (3.2 - uBass * react * 1.4));
  float d2 = exp(-dot(uv - c2, uv - c2) * (3.6 - uMid * react * 1.3));

  vec3 base = mix(uColor0, uColor1, smoothstep(0.0, 1.0, uv.y * 0.75 + 0.15));
  base = mix(base, uColor2, clamp(d1 * (0.65 + uEnergy * react * 0.5), 0.0, 1.0));
  base = mix(base, uColor3, clamp(d2 * (0.48 + fftVal * react * 0.65), 0.0, 1.0));
  return base;
}

void main() {
  float t = uTime * 0.55;
  float flutes = mix(34.0, 48.0, clamp(uResolution.x / 1600.0, 0.0, 1.0));
  float cellX = vUv.x * flutes;
  float flutePhase = fract(cellX) * 2.0 - 1.0;

  // Cylinder refraction across architectural glass reeds
  float refractOffset = flutePhase * (0.018 + uBass * uReactivity * 0.018 + (uMouse.x - 0.5) * 0.015);
  vec2 refractedUv = vec2(clamp(vUv.x - refractOffset, 0.0, 1.0), vUv.y + sin(flutePhase * 1.57) * 0.012);

  // Subtle chromatic dispersion across reed edges
  vec3 col;
  col.r = fieldColor(refractedUv + vec2(0.004, 0.0), t).r;
  col.g = fieldColor(refractedUv, t).g;
  col.b = fieldColor(refractedUv - vec2(0.004, 0.0), t).b;

  float edgeCatch = pow(clamp(1.0 - abs(flutePhase), 0.0, 1.0), 4.0);
  float specular = smoothstep(0.45, 0.98, abs(flutePhase)) * (0.09 + uTreble * uReactivity * 0.16);
  col += mix(uColor3, vec3(1.0), 0.35) * specular * (uPolarity > 0.5 ? 0.45 : 0.75);
  col *= 1.0 - edgeCatch * 0.06;

  float readMask = mix(0.0, 0.50, uCalm);
  col = mix(col, uColor0, readMask);
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
