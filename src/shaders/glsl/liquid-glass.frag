float hash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}
vec3 sminGrad(vec3 a, vec3 b, float k) {
  float h = clamp(0.5 + 0.5 * (b.x - a.x) / k, 0.0, 1.0);
  float val = mix(b.x, a.x, h) - k * h * (1.0 - h);
  return vec3(val, mix(b.yz, a.yz, h));
}
vec3 evalHeightGrad(
  vec2 p, vec2 c1, vec2 c2, vec2 c3, vec2 c4,
  float r1, float r2, float r3, float t, float rippleAmp
) {
  vec2 v1 = p - c1; float l1 = max(length(v1), 1e-4);
  vec2 v2 = p - c2; float l2 = max(length(v2), 1e-4);
  vec2 v3 = p - c3; float l3 = max(length(v3), 1e-4);
  vec2 v4 = p - c4; float l4 = max(length(v4), 1e-4);
  vec3 f12 = sminGrad(vec3(l1 - r1, v1 / l1), vec3(l2 - r2, v2 / l2), 0.42);
  vec3 f34 = sminGrad(vec3(l3 - r3, v3 / l3), vec3(l4 - 0.22, v4 / l4), 0.38);
  vec3 fld = sminGrad(f12, f34, 0.45);
  float ax = p.x * 4.2 + t * 0.9;
  float ay = p.y * 3.8 - t * 0.7;
  float sx = sin(ax), cx = cos(ax);
  float sy = sin(ay), cy = cos(ay);
  return vec3(
    fld.x + sx * cy * rippleAmp,
    fld.y + 4.2 * cx * cy * rippleAmp,
    fld.z - 3.8 * sx * sy * rippleAmp
  );
}
void main() {
  vec2 aspect = vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
  vec2 p = (vUv - 0.5) * aspect;
  vec2 ptr = (uMouse - 0.5) * aspect;
  float react = uReactivity;
  float t = uTime * 0.45;
  vec2 c1 = vec2(sin(t * 0.42) * 0.42, cos(t * 0.35) * 0.28) + ptr * 0.18;
  vec2 c2 = vec2(cos(t * 0.31 + 1.4) * 0.48, sin(t * 0.47) * 0.32) - ptr * 0.12;
  vec2 c3 = vec2(sin(t * 0.25 + 2.8) * 0.36, cos(t * 0.29 + 1.9) * 0.34);
  vec2 c4 = ptr * 0.45 + vec2(cos(t * 0.5) * 0.14, sin(t * 0.4) * 0.12);
  float r1 = 0.34 + uBass * react * 0.10;
  float r2 = 0.30 + uMid * react * 0.08;
  float r3 = 0.28 + uBeatPulse * react * 0.06;
  float rippleAmp = 0.025 + uTreble * react * 0.025;
  vec3 hg = evalHeightGrad(p, c1, c2, c3, c4, r1, r2, r3, t, rippleAmp);
  float h0 = hg.x;
  vec3 n = normalize(vec3(-hg.y * 0.192, -hg.z * 0.192, 1.0));
  float phaseBase = (p.x + n.x * 0.14) * 2.4 + (p.y + n.y * 0.14) * 1.9 + t * 0.6;
  vec3 bands = 0.5 + 0.5 * sin(vec3(phaseBase, phaseBase + 0.16, phaseBase + 0.32));
  vec3 base = mix(uColor0, uColor1, smoothstep(-0.7, 0.7, p.x * 0.6 - p.y * 0.5 + h0 * 0.5));
  vec3 refracted = mix(uColor1, uColor2, bands * 0.72 + 0.14);
  float oneMinusNz = 1.0 - max(n.z, 0.0);
  float fresnel = oneMinusNz * oneMinusNz * sqrt(max(oneMinusNz, 0.0));
  vec3 lightDir1 = normalize(vec3(0.45 + ptr.x * 0.5, 0.65 + ptr.y * 0.4, 0.75));
  vec3 lightDir2 = normalize(vec3(-0.6, -0.35, 0.65));
  float s1 = max(dot(n, lightDir1), 0.0);
  float s1_2 = s1 * s1; float s1_4 = s1_2 * s1_2; float s1_8 = s1_4 * s1_4;
  float spec1 = s1_8 * s1_8 * s1_8 * s1_2;
  float s2 = max(dot(n, lightDir2), 0.0);
  float s2_2 = s2 * s2; float s2_4 = s2_2 * s2_2; float s2_8 = s2_4 * s2_4;
  float spec2 = s2_8 * s2_4 * s2_2;
  float lensMask = 1.0 - smoothstep(-0.18, 0.32, h0);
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
