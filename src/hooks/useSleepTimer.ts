import { useSyncExternalStore } from "react";
import type { AudioEngine } from "../audio/AudioEngine";

type Listener = () => void;

/**
 * Isolated external sleep-timer store so 1 Hz countdown ticks ONLY re-render
 * tiny badge consumers (TitleBar / TransportDock / FullscreenStage) — never App.tsx.
 */
class SleepTimerStore {
  private endsAt: number | null = null;
  private remainingSec: number | null = null;
  private timerId: number | null = null;
  private fadeResetTimerId: number | null = null;
  private fading = false;
  private listeners = new Set<Listener>();
  private audio: AudioEngine | null = null;
  private onFinish: (() => void) | null = null;

  configure(audio: AudioEngine, onFinish: () => void): void {
    this.audio = audio;
    this.onFinish = onFinish;
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getRemainingSec = (): number | null => this.remainingSec;

  getEndsAt = (): number | null => this.endsAt;

  setMinutes(minutes: number | null): void {
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    if (this.fadeResetTimerId !== null) {
      window.clearTimeout(this.fadeResetTimerId);
      this.fadeResetTimerId = null;
    }
    if (!minutes || minutes <= 0) {
      this.endsAt = null;
      this.remainingSec = null;
      this.fading = false;
      this.audio?.setSleepFadeFactor(1.0);
      this.emit();
      return;
    }
    this.fading = false;
    this.audio?.setSleepFadeFactor(1.0);
    this.endsAt = Date.now() + minutes * 60_000;
    this.tick();
    this.timerId = window.setInterval(() => this.tick(), 1000);
  }

  cycle(): number | null {
    const steps = [15, 30, 45, 60];
    if (this.endsAt === null) {
      this.setMinutes(steps[0]);
      return steps[0];
    }
    const remMin = Math.ceil((this.endsAt - Date.now()) / 60_000);
    const next = steps.find((m) => m > remMin + 2) ?? null;
    this.setMinutes(next);
    return next;
  }

  private tick(): void {
    if (this.endsAt === null) return;
    const remSec = Math.max(0, Math.ceil((this.endsAt - Date.now()) / 1000));
    if (remSec <= 15 && remSec > 0) {
      this.fading = true;
      this.audio?.setSleepFadeFactor(Math.pow(remSec / 15, 1.6));
    } else if (remSec > 15 && this.fading) {
      this.fading = false;
      this.audio?.setSleepFadeFactor(1.0);
    }
    if (remSec === 0) {
      if (this.timerId !== null) {
        window.clearInterval(this.timerId);
        this.timerId = null;
      }
      this.endsAt = null;
      this.remainingSec = null;
      this.fading = false;
      this.audio?.setSleepFadeFactor(0);
      this.audio?.pause();
      if (this.fadeResetTimerId !== null) window.clearTimeout(this.fadeResetTimerId);
      this.fadeResetTimerId = window.setTimeout(() => {
        this.fadeResetTimerId = null;
        if (this.endsAt === null) this.audio?.setSleepFadeFactor(1.0);
      }, 60);
      this.emit();
      this.onFinish?.();
      return;
    }
    if (remSec !== this.remainingSec) {
      this.remainingSec = remSec;
      this.emit();
    }
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }
}

export const sleepTimerStore = new SleepTimerStore();

export function useSleepRemainingSec(): number | null {
  return useSyncExternalStore(
    sleepTimerStore.subscribe,
    sleepTimerStore.getRemainingSec,
    sleepTimerStore.getRemainingSec,
  );
}
