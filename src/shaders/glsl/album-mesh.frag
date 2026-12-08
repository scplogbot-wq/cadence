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
uniform sampler2D uArtTex;
uniform sampler2D uPrevArtTex;
uniform float uArtMix;
uniform float uHasArt;

float hash21(vec2 p) {
  p = fract(p * vec2(234.34, 435.345));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

vec2 rot2(vec2 v, float a) {
  float s = sin(a);
  float c = cos(a);
  return vec2(c * v.x - s * v.y, s * v.x + c * v.y);
}

vec3 sampleBlendedArt(vec2 uv) {
  vec2 clamped = clamp(uv, 0.04, 0.96);
  vec3 cur = texture(uArtTex, clamped).rgb;
  if (uArtMix >= 0.999) {
    return cur;
  }
  vec3 prev = texture(uPrevArtTex, clamped).rgb;
  return mix(prev, cur, smoothstep(0.0, 1.0, uArtMix));
}

vec3 sampleFluidArtwork(vec2 uv, float t, float react) {
  vec2 c = uv - 0.5;
  float breath = 1.0 / (1.0 + uBass * react * 0.22 + uBeatPulse * react * 0.10);
  vec2 ptr = (uMouse - 0.5) * 0.06;

  // Four slow counter-rotating domain-warped taps create Apple Music's living diffused color pools
  vec2 uv1 = rot2(c * (0.74 * breath), t * 0.13) + 0.5
    + 0.11 * vec2(sin(t * 0.21 + uv.y * 2.2), cos(t * 0.17 + uv.x * 2.0)) + ptr;
  vec2 uv2 = rot2(c * (0.64 * breath), -t * 0.10 + 1.15) + 0.5
    + 0.13 * vec2(cos(t * 0.19 - uv.x * 2.1), sin(t * 0.15 + uv.y * 1.9)) - ptr * 0.7;
  vec2 uv3 = rot2(c * 0.52, t * 0.07 + 2.35) + 0.5
    + 0.14 * vec2(sin(t * 0.14 + 1.4), cos(t * 0.16 + 0.8));
  vec2 uv4 = rot2(c * 0.88, -t * 0.06 + 3.9) + 0.5
    + 0.09 * vec2(cos(t * 0.12 + uv.y * 1.6), sin(t * 0.13 - uv.x * 1.6));

  vec3 a1 = sampleBlendedArt(uv1);
  vec3 a2 = sampleBlendedArt(uv2);
  vec3 a3 = sampleBlendedArt(uv3);
  vec3 a4 = sampleBlendedArt(uv4);

  // Spatial weight shifts subtly across the frame so left/right carry distinct hues from the cover
  float w1 = 0.34 + 0.10 * sin(uv.x * 3.1 + t * 0.25);
  float w2 = 0.30 + 0.10 * cos(uv.y * 2.8 - t * 0.22);
  float w3 = 0.22;
  float w4 = 0.14;
  return (a1 * w1 + a2 * w2 + a3 * w3 + a4 * w4) / (w1 + w2 + w3 + w4);
}

vec3 sampleFallbackMesh(vec2 uv, vec2 aspect, float t, float react) {
  vec2 p = uv * aspect;
  float invRad = 1.0 / (1.0 + uBass * react * 0.38 + uBeatPulse * react * 0.18);
  vec2 n0 = vec2(0.24, 0.26) * aspect + 0.14 * vec2(sin(t * 0.35), cos(t * 0.27));
  vec2 n1 = vec2(0.76, 0.28) * aspect + 0.15 * vec2(cos(t * 0.31), sin(t * 0.39));
  vec2 n2 = vec2(0.68, 0.74) * aspect + 0.14 * vec2(sin(t * 0.41), cos(t * 0.23)) + (uMouse - 0.5) * 0.12;
  vec2 n3 = vec2(0.26, 0.72) * aspect + 0.12 * vec2(cos(t * 0.26), sin(t * 0.34));

  float w0 = exp(-dot(p - n0, p - n0) * (1.8 * invRad));
  float w1 = exp(-dot(p - n1, p - n1) * (2.0 * invRad));
  float w2 = exp(-dot(p - n2, p - n2) * (1.7 * invRad));
  float w3 = exp(-dot(p - n3, p - n3) * (2.1 * invRad));
  float wSum = max(w0 + w1 + w2 + w3 + 0.32, 0.001);
  return (uColor0 * (w0 + 0.32) + uColor1 * w1 + uColor2 * w2 + uColor3 * w3) / wSum;
}

void main() {
  vec2 aspect = vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
  float t = uTime * 0.55;
  float react = uReactivity;

  vec3 fallbackCol = sampleFallbackMesh(vUv, aspect, t, react);
  vec3 col = fallbackCol;

  if (uHasArt > 0.001) {
    vec3 artCol = sampleFluidArtwork(vUv, t, react);
    col = mix(fallbackCol, artCol, clamp(uHasArt, 0.0, 1.0));
  }

  // Lift chrominance while preserving natural artwork hue geography
  float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = mix(vec3(luma), col, uPolarity > 0.5 ? 1.22 : 1.44);
  col = max(col, 0.0);

  // Subtle living audio energy sheen
  float glow = smoothstep(0.15, 0.85, 1.0 - length((vUv - vec2(0.32, 0.48)) * vec2(1.15, 1.0)));
  col += col * (uEnergy * react * 0.14 + uBeatPulse * react * 0.08) * glow;

  // Automatic readability luminance ceiling/floor so lyrics stay >= 7:1 legible on every cover
  float curLuma = max(dot(col, vec3(0.2126, 0.7152, 0.0722)), 0.0001);
  if (uPolarity > 0.5) {
    // Daylight polarity: airy soft pastel wash behind dark ink
    col = mix(vec3(0.92, 0.91, 0.89), col, 0.38);
  } else {
    // Dark cinema stage: soft-compress bright/white covers into deep luminous mid-tones
    float targetMax = mix(0.30, 0.20, uCalm);
    float targetMin = 0.055;
    float compressed = targetMin + (targetMax - targetMin) * (curLuma / (curLuma + 0.36));
    col *= compressed / curLuma;
    // Gentle outer edge vignette adds gallery depth without muddy black crush
    float vig = 1.0 - 0.30 * dot((vUv - 0.5) * vec2(1.1, 1.0), (vUv - 0.5) * vec2(1.1, 1.0));
    col *= clamp(vig, 0.68, 1.0);
  }

  // Filmic anti-band dithering (eliminates 8-bit gradient banding on smooth color pools)
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.25 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
