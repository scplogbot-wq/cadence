export interface SpringConfig {
  /** 1.0 = critically damped (no overshoot), ~0.8 = slight momentum bounce */
  dampingRatio: number;
  /** Approximate settle response in seconds (e.g. 0.32 - 0.42) */
  response: number;
}

export interface SpringState {
  value: number;
  velocity: number;
}

export const SPRING_SETTLE: SpringConfig = {
  dampingRatio: 1.0,
  response: 0.34,
};

export const SPRING_GESTURE: SpringConfig = {
  dampingRatio: 0.82,
  response: 0.36,
};

export const SPRING_COLOR: SpringConfig = {
  dampingRatio: 1.0,
  response: 0.55,
};

/**
 * Step a spring toward `target` using Apple's (dampingRatio, response) parameterization.
 * Substepped at <= 4ms for deterministic stability across 60Hz-240Hz displays.
 */
export function stepSpring(
  state: SpringState,
  target: number,
  dtSeconds: number,
  config: SpringConfig = SPRING_SETTLE,
): boolean {
  const dt = Math.min(Math.max(dtSeconds, 0), 0.08);
  if (dt === 0) return false;

  const response = Math.max(config.response, 0.08);
  const omega = (Math.PI * 2) / response;
  const stiffness = omega * omega;
  const damping = 2 * config.dampingRatio * omega;

  const substeps = Math.max(1, Math.ceil(dt / 0.004));
  const h = dt / substeps;

  let v = state.value;
  let vel = state.velocity;

  for (let i = 0; i < substeps; i++) {
    const accel = -stiffness * (v - target) - damping * vel;
    vel += accel * h;
    v += vel * h;
  }

  state.value = v;
  state.velocity = vel;

  const settled =
    Math.abs(target - state.value) < 0.001 && Math.abs(state.velocity) < 0.002;
  if (settled) {
    state.value = target;
    state.velocity = 0;
    return true;
  }
  return false;
}

/**
 * Apple WWDC 2018 exponential momentum projection.
 * Computes resting offset from release velocity in px/s.
 */
export function project(
  initialVelocityPxPerSec: number,
  decelerationRate = 0.998,
): number {
  return (
    ((initialVelocityPxPerSec / 1000) * decelerationRate) /
    (1 - decelerationRate)
  );
}

/**
 * Progressive rubber-band boundary resistance.
 */
export function rubberband(
  overshoot: number,
  dimension: number,
  constant = 0.55,
): number {
  if (dimension <= 0) return 0;
  return (
    (overshoot * dimension * constant) /
    (dimension + constant * Math.abs(overshoot))
  );
}

interface PointerSample {
  pos: number;
  time: number;
}

/**
 * Rolling pointer history tracker for seamless drag-to-spring velocity handoff.
 */
export class VelocityTracker {
  private samples: PointerSample[] = [];

  reset(pos: number, time = performance.now()): void {
    this.samples = [{ pos, time }];
  }

  push(pos: number, time = performance.now()): void {
    this.samples.push({ pos, time });
    const cutoff = time - 110;
    while (this.samples.length > 2 && this.samples[0].time < cutoff) {
      this.samples.shift();
    }
    if (this.samples.length > 8) {
      this.samples.shift();
    }
  }

  velocity(): number {
    if (this.samples.length < 2) return 0;
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    const dt = (last.time - first.time) / 1000;
    if (dt <= 0.004) return 0;
    return (last.pos - first.pos) / dt;
  }
}

export type SpringDriverHandle = {
  setTarget: (nextTarget: number, initialVelocity?: number) => void;
  snap: (value: number) => void;
  cancel: () => void;
};

/**
 * Imperative rAF spring driver for 60fps+ interruptible DOM transforms.
 */
export function createSpringDriver(
  initialValue: number,
  config: SpringConfig,
  onUpdate: (value: number) => void,
): SpringDriverHandle {
  const state: SpringState = { value: initialValue, velocity: 0 };
  let target = initialValue;
  let rafId = 0;
  let lastTime = 0;

  const tick = (now: number) => {
    const dt = lastTime ? (now - lastTime) / 1000 : 1 / 60;
    lastTime = now;
    const settled = stepSpring(state, target, dt, config);
    onUpdate(state.value);
    if (!settled) {
      rafId = requestAnimationFrame(tick);
    } else {
      rafId = 0;
      lastTime = 0;
    }
  };

  return {
    setTarget(nextTarget: number, initialVelocity?: number) {
      target = nextTarget;
      if (typeof initialVelocity === "number") {
        state.velocity = initialVelocity;
      }
      if (!rafId) {
        lastTime = performance.now();
        rafId = requestAnimationFrame(tick);
      }
    },
    snap(value: number) {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      lastTime = 0;
      state.value = value;
      state.velocity = 0;
      target = value;
      onUpdate(value);
    },
    cancel() {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      lastTime = 0;
    },
  };
}
