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

float sphereMap(vec3 pos, float t, float react, float fftDisp, float baseRad) {
  float ripple = sin(pos.x * 4.0 + t * 1.4) * sin(pos.y * 4.0 - t * 1.1) * sin(pos.z * 4.0 + t * 0.9);
  float disp = ripple * (0.045 + uBass * react * 0.095) + fftDisp;
  return length(pos) - (baseRad + disp);
}

// 4-tap tetrahedral SDF normal (33% fewer evaluations than 6-tap central difference)
vec3 calcNormal(vec3 pos, float t, float react, float fftDisp, float baseRad) {
  const vec2 k = vec2(1.0, -1.0);
  const float e = 0.004;
  return normalize(
    k.xyy * sphereMap(pos + k.xyy * e, t, react, fftDisp, baseRad) +
    k.yyx * sphereMap(pos + k.yyx * e, t, react, fftDisp, baseRad) +
    k.yxy * sphereMap(pos + k.yxy * e, t, react, fftDisp, baseRad) +
    k.xxx * sphereMap(pos + k.xxx * e, t, react, fftDisp, baseRad)
  );
}

void main() {
  vec2 aspect = vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
  vec2 p = (vUv - 0.5) * aspect;
  vec2 shift = (uMouse - 0.5) * 0.22;
  float t = uTime * 0.45;
  float react = uReactivity;

  vec3 ro = vec3(shift.x, shift.y, 2.35);
  vec3 rd = normalize(vec3(p, -1.35));

  // Analytical bounding-sphere reject skips ~70% of background pixels in 0 raymarch steps
  float b = dot(ro, rd);
  float boundR = 1.12;
  float disc = b * b - (dot(ro, ro) - boundR * boundR);

  float dist = 0.0;
  bool hit = false;
  float baseRad = 0.72 + uBeatPulse * react * 0.06;
  float fftDisp = 0.0;

  if (disc > 0.0) {
    float tStart = max(0.0, -b - sqrt(disc));
    float tEnd = -b + sqrt(disc);
    float angle = length(p) > 1e-5 ? atan(p.y, p.x) : 0.0;
    fftDisp = texture(uFftTex, vec2(fract(angle / 6.2831853 + 0.5), 0.5)).r * react * 0.05;
    dist = tStart;
    for (int i = 0; i < 28; i++) {
      vec3 pos = ro + rd * dist;
      float d = sphereMap(pos, t, react, fftDisp, baseRad);
      if (d < 0.003) {
        hit = true;
        break;
      }
      dist += d * 0.85;
      if (dist > tEnd) break;
    }
  }

  float bgHalo = exp(-dot(p - shift * 0.4, p - shift * 0.4) * (1.8 - uEnergy * react * 0.5));
  vec3 col = mix(uColor0, uColor1, bgHalo * 0.85);
  col += uColor2 * exp(-length(p) * 2.1) * (0.16 + uBass * react * 0.25);

  if (hit) {
    vec3 pos = ro + rd * dist;
    vec3 nrm = calcNormal(pos, t, react, fftDisp, baseRad);
    vec3 lightDir = normalize(vec3(0.6, 0.75, 0.9));
    float diff = max(dot(nrm, lightDir), 0.0);
    float fresnel = pow(clamp(1.0 - max(dot(nrm, -rd), 0.0), 1e-4, 1.0), 2.4);
    float spec = pow(max(dot(reflect(-lightDir, nrm), -rd), 1e-4), 24.0);

    vec3 orbCol = mix(uColor1, uColor2, diff * 0.72 + 0.15);
    orbCol += uColor3 * fresnel * (0.85 + uTreble * react * 0.65);
    orbCol += vec3(1.0) * spec * 0.28;
    col = mix(col, orbCol, mix(0.92, 0.55, uCalm));
  }

  col = mix(col, uColor0, uCalm * 0.46);
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
