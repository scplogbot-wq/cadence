export interface SpringConfig { dampingRatio: number; response: number; }
export interface SpringState { value: number; velocity: number; }

export const SPRING_SETTLE: SpringConfig = { dampingRatio: 1.0, response: 0.34 };
export const SPRING_GESTURE: SpringConfig = { dampingRatio: 0.82, response: 0.36 };
export const SPRING_COLOR: SpringConfig = { dampingRatio: 1.0, response: 0.55 };

export const prefersReducedMotion = (): boolean =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

/**
 * Exact analytical closed-form damped harmonic oscillator (TS-CE7 fix):
 * unconditionally Lyapunov-stable for ALL dampingRatio >= 0, response > 0, dt >= 0 (zero Euler blowup).
 */
export function stepSpring(state: SpringState, target: number, dtSeconds: number, config: SpringConfig = SPRING_SETTLE): boolean {
  if (!Number.isFinite(target) || !Number.isFinite(state.value) || !Number.isFinite(state.velocity)) {
    state.value = Number.isFinite(target) ? target : 0;
    state.velocity = 0;
    return true;
  }
  const dt = Number.isFinite(dtSeconds) ? Math.min(Math.max(dtSeconds, 0), 0.08) : 0;
  if (dt === 0) return false;

  const response = Math.max(Number.isFinite(config.response) ? config.response : 0.34, 0.08);
  const zeta = Math.max(Number.isFinite(config.dampingRatio) ? config.dampingRatio : 1.0, 0);
  const omega = (Math.PI * 2) / response;
  const x0 = state.value - target;
  const v0 = state.velocity;

  let x: number;
  let vel: number;
  if (zeta < 1 - 1e-6) {
    const wd = omega * Math.sqrt(1 - zeta * zeta);
    const decay = Math.exp(-zeta * omega * dt);
    const cos = Math.cos(wd * dt);
    const sin = Math.sin(wd * dt);
    const b = (v0 + zeta * omega * x0) / wd;
    x = decay * (x0 * cos + b * sin);
    vel = decay * ((wd * b - zeta * omega * x0) * cos - (wd * x0 + zeta * omega * b) * sin);
  } else if (zeta <= 1 + 1e-6) {
    const decay = Math.exp(-omega * dt);
    const b = v0 + omega * x0;
    x = decay * (x0 + b * dt);
    vel = decay * (b - omega * (x0 + b * dt));
  } else {
    const r = omega * Math.sqrt(zeta * zeta - 1);
    const r1 = -zeta * omega + r;
    const r2 = -zeta * omega - r;
    const c1 = (v0 - r2 * x0) / (2 * r);
    const c2 = (r1 * x0 - v0) / (2 * r);
    const e1 = Math.exp(r1 * dt);
    const e2 = Math.exp(r2 * dt);
    x = c1 * e1 + c2 * e2;
    vel = c1 * r1 * e1 + c2 * r2 * e2;
  }

  state.value = target + x;
  state.velocity = vel;
  if (Math.abs(x) < 0.001 && Math.abs(vel) < 0.002) {
    state.value = target;
    state.velocity = 0;
    return true;
  }
  return false;
}

/** Apple WWDC 2018 exponential momentum projection (TS-CE8 fix: safe domain bounds). */
export function project(initialVelocityPxPerSec: number, decelerationRate = 0.998): number {
  if (!Number.isFinite(initialVelocityPxPerSec) || !Number.isFinite(decelerationRate) || decelerationRate <= 0) return 0;
  const d = Math.min(0.999999, decelerationRate);
  return ((initialVelocityPxPerSec / 1000) * d) / (1 - d);
}

/** Progressive rubber-band boundary resistance (TS-CE8 fix: strictly bounded |result| < dimension). */
export function rubberband(overshoot: number, dimension: number, constant = 0.55): number {
  if (!Number.isFinite(overshoot) || !Number.isFinite(dimension) || !Number.isFinite(constant) || dimension <= 0 || constant <= 0) return 0;
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
}

export class VelocityTracker {
  private samples: Array<{ pos: number; time: number }> = [];
  reset(pos: number, time = performance.now()): void { this.samples = [{ pos, time }]; }
  push(pos: number, time = performance.now()): void {
    this.samples.push({ pos, time });
    const cutoff = time - 110;
    while (this.samples.length > 2 && this.samples[0].time < cutoff) this.samples.shift();
    if (this.samples.length > 8) this.samples.shift();
  }
  velocity(): number {
    if (this.samples.length < 2) return 0;
    const dt = (this.samples[this.samples.length - 1].time - this.samples[0].time) / 1000;
    return dt <= 0.004 ? 0 : (this.samples[this.samples.length - 1].pos - this.samples[0].pos) / dt;
  }
}

export type SpringDriverHandle = {
  setTarget: (nextTarget: number, initialVelocity?: number) => void;
  snap: (value: number) => void;
  cancel: () => void;
};

export function createSpringDriver(initialValue: number, config: SpringConfig, onUpdate: (value: number) => void): SpringDriverHandle {
  const state: SpringState = { value: initialValue, velocity: 0 };
  let target = initialValue;
  let rafId = 0;
  let lastTime = 0;
  const tick = (now: number) => {
    const dt = lastTime ? Math.max(0.001, (now - lastTime) / 1000) : 1 / 60;
    lastTime = now;
    const settled = stepSpring(state, target, dt, config);
    onUpdate(state.value);
    if (!settled) rafId = requestAnimationFrame(tick);
    else { rafId = 0; lastTime = 0; }
  };
  return {
    setTarget(nextTarget: number, initialVelocity?: number) {
      target = nextTarget;
      if (typeof initialVelocity === "number" && Number.isFinite(initialVelocity)) state.velocity = initialVelocity;
      if (!rafId) { lastTime = 0; rafId = requestAnimationFrame(tick); }
    },
    snap(value: number) {
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      lastTime = 0; state.value = value; state.velocity = 0; target = value;
      onUpdate(value);
    },
    cancel() { if (rafId) { cancelAnimationFrame(rafId); rafId = 0; } lastTime = 0; },
  };
}
