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
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

// 3-octave FBM for smooth domain warp fields, 4-octave for final satin ridge detail
float fbm3(vec2 p) {
  float acc = 0.0;
  float amp = 0.5;
  const mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 3; i++) {
    acc += amp * vnoise(p);
    p = rot * p * 2.02 + vec2(13.1, 7.7);
    amp *= 0.5;
  }
  return acc;
}

float fbm4(vec2 p) {
  float acc = 0.0;
  float amp = 0.5;
  const mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 4; i++) {
    acc += amp * vnoise(p);
    p = rot * p * 2.02 + vec2(13.1, 7.7);
    amp *= 0.5;
  }
  return acc;
}

void main() {
  vec2 aspect = vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
  vec2 p = (vUv - 0.5) * aspect;
  vec2 ptr = (uMouse - 0.5) * aspect;

  float react = uReactivity;
  float t = uTime * 0.22;
  float bassSwell = uBass * react * 0.45 + uBeatPulse * react * 0.16;

  vec2 q = vec2(
    fbm3(p * 1.45 + vec2(t * 0.55, -t * 0.35) + ptr * 0.28),
    fbm3(p * 1.45 + vec2(-t * 0.40, t * 0.50) + vec2(4.2, 1.9))
  );
  vec2 r = vec2(
    fbm3(p * 1.9 + q * (1.8 + bassSwell) + vec2(t * 0.3, 0.0)),
    fbm3(p * 1.9 + q * (1.6 + uMid * react * 0.4) + vec2(0.0, -t * 0.35))
  );

  float fold = fbm4(p * 1.3 + r * 1.7);
  float ridge = pow(clamp(1.0 - abs(fold * 2.0 - 1.0), 1e-4, 1.0), 1.75);
  float specular = smoothstep(0.55, 0.96, ridge) * (0.45 + uEnergy * react * 0.75);

  vec3 col = mix(uColor0, uColor1, smoothstep(0.18, 0.72, fold));
  col = mix(col, uColor2, ridge * (0.48 + uBass * react * 0.38));
  col += uColor3 * specular * (uPolarity > 0.5 ? 0.35 : 0.62);

  float readMask = uCalm * 0.52 * (1.0 - 0.22 * length(p));
  col = mix(col, uColor0, clamp(readMask, 0.0, 0.62));
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
