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
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float sphereMap(vec3 pos, float t, float react) {
  float angle = atan(pos.y, pos.x);
  float fftVal = texture(uFftTex, vec2(fract(angle / 6.2831853 + 0.5), 0.5)).r;
  float ripple = sin(pos.x * 4.0 + t * 1.4) * sin(pos.y * 4.0 - t * 1.1) * sin(pos.z * 4.0 + t * 0.9);
  float disp = ripple * (0.045 + uBass * react * 0.095) + fftVal * react * 0.05;
  float radius = 0.72 + uBeatPulse * react * 0.06;
  return length(pos) - (radius + disp);
}

vec3 calcNormal(vec3 pos, float t, float react) {
  vec2 e = vec2(0.004, 0.0);
  return normalize(vec3(
    sphereMap(pos + e.xyy, t, react) - sphereMap(pos - e.xyy, t, react),
    sphereMap(pos + e.yxy, t, react) - sphereMap(pos - e.yxy, t, react),
    sphereMap(pos + e.yyx, t, react) - sphereMap(pos - e.yyx, t, react)
  ));
}

void main() {
  vec2 aspect = vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
  vec2 p = (vUv - 0.5) * aspect;
  vec2 shift = (uMouse - 0.5) * 0.22;
  float t = uTime * 0.45;
  float react = uReactivity;

  vec3 ro = vec3(shift.x, shift.y, 2.35);
  vec3 rd = normalize(vec3(p, -1.35));

  float dist = 0.0;
  bool hit = false;
  for (int i = 0; i < 36; i++) {
    vec3 pos = ro + rd * dist;
    float d = sphereMap(pos, t, react);
    if (d < 0.003) {
      hit = true;
      break;
    }
    dist += d * 0.85;
    if (dist > 4.5) break;
  }

  // Atmospheric studio background
  float bgHalo = exp(-dot(p - shift * 0.4, p - shift * 0.4) * (1.8 - uEnergy * react * 0.5));
  vec3 col = mix(uColor0, uColor1, bgHalo * 0.85);
  col += uColor2 * exp(-length(p) * 2.1) * (0.16 + uBass * react * 0.25);

  if (hit) {
    vec3 pos = ro + rd * dist;
    vec3 nrm = calcNormal(pos, t, react);
    vec3 lightDir = normalize(vec3(0.6, 0.75, 0.9));
    float diff = max(dot(nrm, lightDir), 0.0);
    float fresnel = pow(clamp(1.0 - max(dot(nrm, -rd), 0.0), 0.0, 1.0), 2.4);
    float spec = pow(max(dot(reflect(-lightDir, nrm), -rd), 0.0), 24.0);

    vec3 orbCol = mix(uColor1, uColor2, diff * 0.72 + 0.15);
    orbCol += uColor3 * fresnel * (0.85 + uTreble * react * 0.65);
    orbCol += vec3(1.0) * spec * 0.28;
    col = mix(col, orbCol, mix(0.92, 0.55, uCalm));
  }

  float readMask = mix(0.0, 0.46, uCalm);
  col = mix(col, uColor0, readMask);
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
