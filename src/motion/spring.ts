export interface SpringConfig { dampingRatio: number; response: number; }
export interface SpringState { value: number; velocity: number; }
export const SPRING_SETTLE: SpringConfig = { dampingRatio: 1.0, response: 0.34 };
export const SPRING_GESTURE: SpringConfig = { dampingRatio: 0.82, response: 0.36 };
export const SPRING_COLOR: SpringConfig = { dampingRatio: 1.0, response: 0.55 };
export const prefersReducedMotion = (): boolean => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

export function stepSpring(state: SpringState, target: number, dtSeconds: number, config: SpringConfig = SPRING_SETTLE): boolean {
  if (!Number.isFinite(target)) { if (!Number.isFinite(state.value)) state.value = 0; state.velocity = 0; return true; }
  if (!Number.isFinite(state.value) || !Number.isFinite(state.velocity)) { state.value = target; state.velocity = 0; return true; }
  const dt = Number.isFinite(dtSeconds) ? Math.min(Math.max(dtSeconds, 0), 0.08) : 0;
  if (dt === 0) return false;
  const omega = (Math.PI * 2) / Math.max(Number.isFinite(config.response) ? config.response : 0.34, 0.08);
  const zeta = Math.max(Number.isFinite(config.dampingRatio) ? config.dampingRatio : 1.0, 0), x0 = state.value - target, v0 = state.velocity;
  let x: number, vel: number;
  if (zeta < 1 - 1e-6) {
    const wd = omega * Math.sqrt(1 - zeta * zeta), dec = Math.exp(-zeta * omega * dt), c = Math.cos(wd * dt), s = Math.sin(wd * dt), b = (v0 + zeta * omega * x0) / wd;
    x = dec * (x0 * c + b * s); vel = dec * ((wd * b - zeta * omega * x0) * c - (wd * x0 + zeta * omega * b) * s);
  } else if (zeta <= 1 + 1e-6) {
    const dec = Math.exp(-omega * dt), b = v0 + omega * x0;
    x = dec * (x0 + b * dt); vel = dec * (b - omega * (x0 + b * dt));
  } else {
    const r = omega * Math.sqrt(zeta * zeta - 1), r1 = -zeta * omega + r, r2 = -zeta * omega - r, c1 = (v0 - r2 * x0) / (2 * r), c2 = (r1 * x0 - v0) / (2 * r), e1 = Math.exp(r1 * dt), e2 = Math.exp(r2 * dt);
    x = c1 * e1 + c2 * e2; vel = c1 * r1 * e1 + c2 * r2 * e2;
  }
  if (!Number.isFinite(x) || !Number.isFinite(vel)) { state.value = target; state.velocity = 0; return true; }
  state.value = target + x; state.velocity = vel;
  if (Math.abs(x) < 0.001 && Math.abs(vel) < 0.002) { state.value = target; state.velocity = 0; return true; }
  return false;
}

export function project(v: number, d = 0.998): number {
  if (!Number.isFinite(v) || !Number.isFinite(d) || d <= 0) return 0;
  const c = Math.min(0.999999, d);
  return ((v / 1000) * c) / (1 - c);
}
export function rubberband(over: number, dim: number, k = 0.55): number {
  return !Number.isFinite(over) || !Number.isFinite(dim) || !Number.isFinite(k) || dim <= 0 || k <= 0 ? 0 : (over * dim * k) / (dim + k * Math.abs(over));
}

export class VelocityTracker {
  private s: Array<{ pos: number; time: number }> = [];
  reset(pos: number, time = performance.now()) { this.s = [{ pos, time }]; }
  push(pos: number, time = performance.now()) {
    this.s.push({ pos, time });
    while (this.s.length > 2 && this.s[0].time < time - 110) this.s.shift();
    if (this.s.length > 8) this.s.shift();
  }
  velocity(): number {
    if (this.s.length < 2) return 0;
    const dt = (this.s[this.s.length - 1].time - this.s[0].time) / 1000;
    return dt <= 0.004 ? 0 : (this.s[this.s.length - 1].pos - this.s[0].pos) / dt;
  }
}

export type SpringDriverHandle = { setTarget: (t: number, v?: number) => void; snap: (v: number) => void; cancel: () => void };
export function createSpringDriver(initial: number, config: SpringConfig, onUpdate: (v: number) => void): SpringDriverHandle {
  const st: SpringState = { value: initial, velocity: 0 };
  let target = initial, raf = 0, last = 0;
  const tick = (now: number) => {
    const dt = last ? Math.max(0.001, (now - last) / 1000) : 1 / 60; last = now;
    const done = stepSpring(st, target, dt, config); onUpdate(st.value);
    if (!done) raf = requestAnimationFrame(tick); else { raf = 0; last = 0; }
  };
  return {
    setTarget(t, v) { if (!Number.isFinite(t)) return; target = t; if (typeof v === "number" && Number.isFinite(v)) st.velocity = v; if (!raf) { last = 0; raf = requestAnimationFrame(tick); } },
    snap(v) { if (!Number.isFinite(v)) return; if (raf) { cancelAnimationFrame(raf); raf = 0; } last = 0; st.value = target = v; st.velocity = 0; onUpdate(v); },
    cancel() { if (raf) { cancelAnimationFrame(raf); raf = 0; } last = 0; },
  };
}
