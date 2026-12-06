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

float causticLayer(vec2 uv, float t) {
  vec2 p = mod(uv * 6.2831853, 6.2831853) - 250.0;
  vec2 i = p;
  float c = 1.0;
  float inten = 0.0055;
  for (int n = 0; n < 4; n++) {
    float stepT = t * (1.0 - (3.5 / float(n + 1)));
    i = p + vec2(
      cos(stepT - i.x) + sin(stepT + i.y),
      sin(stepT - i.y) + cos(stepT + i.x)
    );
    c += 1.0 / max(length(vec2(p.x / (sin(i.x + stepT) / inten), p.y / (cos(i.y + stepT) / inten))), 0.001);
  }
  c /= 4.0;
  c = 1.17 - pow(c, 1.4);
  return pow(abs(c), 7.0);
}

void main() {
  vec2 aspect = vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
  vec2 uv = (vUv - 0.5) * aspect * 0.42 + (uMouse - 0.5) * 0.08;
  float t = uTime * 0.28;
  float react = uReactivity;

  float c1 = causticLayer(uv + vec2(0.0, t * 0.05), t);
  float c2 = causticLayer(uv * 1.32 - vec2(t * 0.04, 0.0), t * 0.85);
  float net = clamp(c1 * 0.72 + c2 * 0.52, 0.0, 1.4);

  float pulseGain = 0.55 + uBass * react * 0.55 + uBeatPulse * react * 0.35;
  vec3 base = mix(uColor0, uColor1, smoothstep(0.0, 1.0, 1.0 - vUv.y * 0.85));
  vec3 col = mix(base, uColor2, clamp(net * 0.65 * pulseGain, 0.0, 1.0));
  col += uColor3 * pow(net, 2.2) * (0.38 + uTreble * react * 0.45);

  float readMask = mix(0.0, 0.55, uCalm);
  col = mix(col, uColor0, readMask);
  col += (hash21(gl_FragCoord.xy + fract(uTime)) - 0.5) * (1.0 / 255.0);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
