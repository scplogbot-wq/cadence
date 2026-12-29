import { useSyncExternalStore } from "react";
import type { AudioEngine } from "../audio/AudioEngine";

type Listener = () => void;

class SleepTimerStore {
  private endsAt: number | null = null;
  private remainingSec: number | null = null;
  private timerId: number | null = null;
  private fadeResetId: number | null = null;
  private fading = false;
  private listeners = new Set<Listener>();
  private audio: AudioEngine | null = null;
  private onFinish: (() => void) | null = null;

  configure(audio: AudioEngine, onFinish: () => void) { this.audio = audio; this.onFinish = onFinish; }
  subscribe = (l: Listener): (() => void) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };
  getRemainingSec = () => this.remainingSec;
  getEndsAt = () => this.endsAt;

  setMinutes(minutes: number | null): void {
    if (this.timerId !== null) { window.clearInterval(this.timerId); this.timerId = null; }
    if (this.fadeResetId !== null) { window.clearTimeout(this.fadeResetId); this.fadeResetId = null; }
    this.fading = false; this.audio?.setSleepFadeFactor(1.0);
    if (!minutes || minutes <= 0) { this.endsAt = this.remainingSec = null; this.emit(); return; }
    this.endsAt = Date.now() + minutes * 60_000; this.tick();
    this.timerId = window.setInterval(() => this.tick(), 1000);
  }

  cycle(): number | null {
    const steps = [15, 30, 45, 60];
    const next = this.endsAt === null ? steps[0] : (steps.find((m) => m > Math.ceil((this.endsAt! - Date.now()) / 60_000) + 2) ?? null);
    this.setMinutes(next); return next;
  }

  private tick(): void {
    if (this.endsAt === null) return;
    const rem = Math.max(0, Math.ceil((this.endsAt - Date.now()) / 1000));
    if (rem <= 15 && rem > 0) { this.fading = true; this.audio?.setSleepFadeFactor(Math.pow(rem / 15, 1.6)); }
    else if (rem > 15 && this.fading) { this.fading = false; this.audio?.setSleepFadeFactor(1.0); }
    if (rem === 0) {
      if (this.timerId !== null) { window.clearInterval(this.timerId); this.timerId = null; }
      this.endsAt = this.remainingSec = null; this.fading = false;
      this.audio?.setSleepFadeFactor(0); this.audio?.pause();
      if (this.fadeResetId !== null) window.clearTimeout(this.fadeResetId);
      this.fadeResetId = window.setTimeout(() => { this.fadeResetId = null; if (this.endsAt === null) this.audio?.setSleepFadeFactor(1.0); }, 60);
      this.emit(); this.onFinish?.(); return;
    }
    if (rem !== this.remainingSec) { this.remainingSec = rem; this.emit(); }
  }
  private emit() { for (const fn of this.listeners) fn(); }
}

export const sleepTimerStore = new SleepTimerStore();
export const useSleepRemainingSec = () => useSyncExternalStore(sleepTimerStore.subscribe, sleepTimerStore.getRemainingSec, sleepTimerStore.getRemainingSec);
