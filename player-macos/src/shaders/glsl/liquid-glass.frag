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
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

float smin(float a, float b, float k) {
  float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}

// Evaluates pre-hoisted droplet centers without redundant trig per normal sample
float evalHeight(
  vec2 p, vec2 c1, vec2 c2, vec2 c3, vec2 c4,
  float r1, float r2, float r3, float t, float rippleAmp
) {
  float d1 = length(p - c1) - r1;
  float d2 = length(p - c2) - r2;
  float d3 = length(p - c3) - r3;
  float d4 = length(p - c4) - 0.22;
  float field = smin(smin(d1, d2, 0.42), smin(d3, d4, 0.38), 0.45);
  return field + sin(p.x * 4.2 + t * 0.9) * cos(p.y * 3.8 - t * 0.7) * rippleAmp;
}

void main() {
  vec2 aspect = vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
  vec2 p = (vUv - 0.5) * aspect;
  vec2 ptr = (uMouse - 0.5) * aspect;

  float react = uReactivity;
  float t = uTime * 0.45;

  // Hoist all droplet positions and radii ONCE per pixel (cuts sin/cos by 66%)
  vec2 c1 = vec2(sin(t * 0.42) * 0.42, cos(t * 0.35) * 0.28) + ptr * 0.18;
  vec2 c2 = vec2(cos(t * 0.31 + 1.4) * 0.48, sin(t * 0.47) * 0.32) - ptr * 0.12;
  vec2 c3 = vec2(sin(t * 0.25 + 2.8) * 0.36, cos(t * 0.29 + 1.9) * 0.34);
  vec2 c4 = ptr * 0.45 + vec2(cos(t * 0.5) * 0.14, sin(t * 0.4) * 0.12);
  float r1 = 0.34 + uBass * react * 0.10;
  float r2 = 0.30 + uMid * react * 0.08;
  float r3 = 0.28 + uBeatPulse * react * 0.06;
  float rippleAmp = 0.025 + uTreble * react * 0.025;

  const float eps = 0.012;
  float h0 = evalHeight(p, c1, c2, c3, c4, r1, r2, r3, t, rippleAmp);
  float hx = evalHeight(p + vec2(eps, 0.0), c1, c2, c3, c4, r1, r2, r3, t, rippleAmp) - h0;
  float hy = evalHeight(p + vec2(0.0, eps), c1, c2, c3, c4, r1, r2, r3, t, rippleAmp) - h0;
  vec3 n = normalize(vec3(-hx * 16.0, -hy * 16.0, 1.0));

  float phaseBase = (p.x + n.x * 0.14) * 2.4 + (p.y + n.y * 0.14) * 1.9 + t * 0.6;
  vec3 bands = 0.5 + 0.5 * sin(vec3(phaseBase, phaseBase + 0.16, phaseBase + 0.32));

  vec3 base = mix(uColor0, uColor1, smoothstep(-0.7, 0.7, p.x * 0.6 - p.y * 0.5 + h0 * 0.5));
  vec3 refracted = mix(uColor1, uColor2, bands * 0.72 + 0.14);

  float oneMinusNz = 1.0 - max(n.z, 0.0);
  float fresnel = oneMinusNz * oneMinusNz * sqrt(max(oneMinusNz, 0.0));
  vec3 lightDir1 = normalize(vec3(0.45 + ptr.x * 0.5, 0.65 + ptr.y * 0.4, 0.75));
  vec3 lightDir2 = normalize(vec3(-0.6, -0.35, 0.65));
  float spec1 = pow(max(dot(n, lightDir1), 1e-4), 26.0);
  float spec2 = pow(max(dot(n, lightDir2), 1e-4), 14.0);

  float lensMask = smoothstep(0.32, -0.18, h0);
  vec3 col = mix(base, refracted, lensMask * (0.62 + uEnergy * react * 0.25));

  float rimGlow = fresnel * (0.58 + uBass * react * 0.45);
  col = mix(col, uColor2, clamp(rimGlow * 0.55, 0.0, 0.75));
  col += uColor3 * (spec1 * (0.75 + uBeatPulse * react * 0.45) + spec2 * 0.28 + fresnel * 0.32)
       * (uPolarity > 0.5 ? 0.52 : 0.85);

  float readMask = uCalm * 0.46 * (1.0 - 0.2 * length(p));
  col = mix(col, uColor0, clamp(readMask, 0.0, 0.56));
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
