import type { AccountAuthResponse, AccountStatus, PersistedState, SyncResult } from "../api/bridge.ts";
import type { StateSyncTransport } from "./hostTransport.ts";

export const canCloudSync = (acc: AccountStatus): boolean => acc.signedIn && Boolean(acc.syncServerUrl) && !acc.needsCloudLink;

export interface StateSyncSnapshot { state: PersistedState; hydrated: boolean; accountStatus: AccountStatus; accountSyncing: boolean; }
export interface StateSyncControllerOptions {
  initialState: PersistedState; initialAccountStatus: AccountStatus;
  saveDebounceMs?: number; syncDebounceMs?: number; bootSyncDelayMs?: number; autoSyncMinIntervalMs?: number;
  onStateApplied?: (next: PersistedState, prev: PersistedState, fromRemote: boolean) => void;
  onBootSnapshot?: (state: PersistedState) => void; onToast?: (msg: string) => void; onSaveError?: (err: unknown) => void; now?: () => number;
}

const withTimeout = <T>(p: Promise<T>, ms: number, msg: string) => new Promise<T>((res, rej) => {
  const t = globalThis.setTimeout(() => rej(new Error(msg)), ms);
  p.then((v) => { globalThis.clearTimeout(t); res(v); }, (e) => { globalThis.clearTimeout(t); rej(e); });
});

export class StateSyncController {
  private readonly transport: StateSyncTransport;
  private readonly saveDebounceMs: number;
  private readonly syncDebounceMs: number;
  private readonly bootSyncDelayMs: number;
  private readonly autoSyncMinIntervalMs: number;
  private readonly onStateApplied?: (next: PersistedState, prev: PersistedState, fromRemote: boolean) => void;
  private readonly onBootSnapshot?: (state: PersistedState) => void;
  private readonly onToast?: (msg: string) => void;
  private readonly onSaveError?: (err: unknown) => void;
  private readonly now: () => number;
  private readonly listeners = new Set<() => void>();

  private snap: StateSyncSnapshot;
  private dirtyLocalState = false;
  private stateRevision = 0;
  private preHydrateUpdaters: Array<(prev: PersistedState) => PersistedState> = [];
  private authEpoch = 0;
  private hydrateSeq = 0;
  private saveQueue: Promise<unknown> = Promise.resolve();
  private syncInFlight = false;
  private lastAutoSyncMs = 0;
  private timers: { save: ReturnType<typeof setTimeout> | null; sync: ReturnType<typeof setTimeout> | null; boot: ReturnType<typeof setTimeout> | null } = { save: null, sync: null, boot: null };
  private disposed = false;

  constructor(transport: StateSyncTransport, opts: StateSyncControllerOptions) {
    this.transport = transport;
    this.saveDebounceMs = opts.saveDebounceMs ?? 800;
    this.syncDebounceMs = opts.syncDebounceMs ?? 2500;
    this.bootSyncDelayMs = opts.bootSyncDelayMs ?? 900;
    this.autoSyncMinIntervalMs = opts.autoSyncMinIntervalMs ?? 60_000;
    this.onStateApplied = opts.onStateApplied; this.onBootSnapshot = opts.onBootSnapshot;
    this.onToast = opts.onToast; this.onSaveError = opts.onSaveError; this.now = opts.now ?? (() => Date.now());
    this.snap = { state: opts.initialState, hydrated: false, accountStatus: opts.initialAccountStatus, accountSyncing: false };
  }

  subscribe = (l: () => void) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };
  getSnapshot = () => this.snap;
  getState = () => this.snap.state;
  getAccountStatus = () => this.snap.accountStatus;
  isHydrated = () => this.snap.hydrated;

  private emit(patch: Partial<StateSyncSnapshot>): void {
    const next: StateSyncSnapshot = { ...this.snap, ...patch };
    if (next.state === this.snap.state && next.hydrated === this.snap.hydrated && next.accountStatus === this.snap.accountStatus && next.accountSyncing === this.snap.accountSyncing) return;
    this.snap = next;
    for (const l of this.listeners) l();
  }

  private clearTimer(k: keyof typeof this.timers): void {
    if (this.timers[k] !== null) { globalThis.clearTimeout(this.timers[k]!); this.timers[k] = null; }
  }

  private scheduleDebouncedCloudSync(): void {
    if (this.disposed || !canCloudSync(this.snap.accountStatus)) return;
    this.clearTimer("sync");
    this.timers.sync = globalThis.setTimeout(() => { this.timers.sync = null; if (!this.disposed) void this.syncNow(true); }, this.syncDebounceMs);
  }

  private enqueueSaveTask(task: () => Promise<boolean>): Promise<boolean> {
    const run = this.saveQueue.then(task, task);
    this.saveQueue = run.catch(() => {});
    return run;
  }

  private runSaveTask(force: boolean): Promise<boolean> {
    if (!this.snap.hydrated) return Promise.resolve(false);
    return this.enqueueSaveTask(async () => {
      if (this.disposed) return false;
      if (!force && !this.dirtyLocalState) return true;
      const rev = this.stateRevision;
      try {
        await this.transport.savePersistedState(this.snap.state, this.snap.accountStatus.signedIn);
        if (this.disposed) return false;
        this.dirtyLocalState = this.stateRevision !== rev;
        return true;
      } catch (err) { this.dirtyLocalState = true; this.onSaveError?.(err); return false; }
    });
  }

  private scheduleDebouncedSave(): void {
    if (this.disposed || !this.snap.hydrated) return;
    this.clearTimer("save");
    this.timers.save = globalThis.setTimeout(() => {
      this.timers.save = null;
      if (this.disposed || !this.dirtyLocalState) return;
      this.onBootSnapshot?.(this.snap.state);
      void this.runSaveTask(false).then((ok) => { if (ok && !this.disposed && !this.dirtyLocalState) this.scheduleDebouncedCloudSync(); });
    }, this.saveDebounceMs);
  }

  private applyLoadedState(next: PersistedState, fromRemote: boolean): void {
    const prev = this.snap.state;
    if (fromRemote) { this.clearTimer("save"); this.dirtyLocalState = false; }
    this.emit({ state: next });
    this.onBootSnapshot?.(next);
    this.onStateApplied?.(next, prev, fromRemote);
  }

  hydrate = async (): Promise<void> => {
    this.disposed = false;
    const mySeq = ++this.hydrateSeq, revAtStart = this.stateRevision;
    try {
      const [saved, accStatus] = await Promise.all([this.transport.loadPersistedState(), this.transport.getAccountStatus()]);
      if (this.disposed || mySeq !== this.hydrateSeq) return;
      this.emit({ accountStatus: accStatus });
      if (this.stateRevision !== revAtStart) {
        let merged = saved;
        for (const fn of this.preHydrateUpdaters) merged = fn(merged);
        this.preHydrateUpdaters = [];
        this.applyLoadedState(merged, false);
        this.emit({ hydrated: true });
        this.dirtyLocalState = true;
        this.scheduleDebouncedSave();
      } else {
        this.preHydrateUpdaters = [];
        this.applyLoadedState(saved, true);
        this.emit({ hydrated: true });
      }
      if (canCloudSync(accStatus)) {
        this.clearTimer("boot");
        this.timers.boot = globalThis.setTimeout(() => { this.timers.boot = null; if (!this.disposed) void this.syncNow(true); }, this.bootSyncDelayMs);
      }
    } catch {
      if (!this.disposed && mySeq === this.hydrateSeq) {
        this.emit({ hydrated: true });
        if (this.stateRevision !== revAtStart) { this.dirtyLocalState = true; this.scheduleDebouncedSave(); }
      }
    }
  };

  setState = (updater: PersistedState | ((prev: PersistedState) => PersistedState)): void => {
    const prev = this.snap.state;
    const fn = typeof updater === "function" ? updater : () => updater;
    const next = fn(prev);
    if (next === prev) return;
    this.stateRevision += 1;
    this.emit({ state: next });
    if (this.snap.hydrated) { this.dirtyLocalState = true; this.scheduleDebouncedSave(); }
    else this.preHydrateUpdaters.push(fn);
  };

  commitStateImmediate = async (updater: PersistedState | ((prev: PersistedState) => PersistedState)): Promise<void> => {
    const next = typeof updater === "function" ? updater(this.snap.state) : updater;
    this.stateRevision += 1;
    this.clearTimer("save");
    this.emit({ state: next });
    this.onBootSnapshot?.(next);
    await this.enqueueSaveTask(async () => {
      const rev = this.stateRevision;
      try {
        await this.transport.savePersistedState(this.snap.state, this.snap.accountStatus.signedIn);
        if (!this.disposed) { this.dirtyLocalState = this.stateRevision !== rev; if (this.dirtyLocalState) this.scheduleDebouncedSave(); }
        return true;
      } catch (err) { this.dirtyLocalState = true; this.onSaveError?.(err); throw err; }
    });
    if (!this.disposed) this.scheduleDebouncedCloudSync();
  };

  flushPendingSave = async (forceEvenIfClean = false): Promise<void> => {
    this.clearTimer("save");
    if (!this.snap.hydrated) return;
    if (!forceEvenIfClean && !this.dirtyLocalState) { await this.saveQueue; return; }
    this.onBootSnapshot?.(this.snap.state);
    await this.runSaveTask(forceEvenIfClean);
  };

  applySyncResult = (res: SyncResult, silent = true, expectedRevision?: number): void => {
    if (this.disposed) return;
    this.emit({ accountStatus: res.status });
    const edited = expectedRevision !== undefined && expectedRevision !== this.stateRevision;
    if (res.state && !edited) this.applyLoadedState(res.state, true);
    else if (edited && canCloudSync(res.status)) { this.dirtyLocalState = true; this.scheduleDebouncedSave(); }
    if (!silent) this.onToast?.(res.status.lastError ? `Sync issue: ${res.status.lastError}` : `Synced @${res.status.username} · ${res.changed ? "Vault updated" : "Up to date"}`);
  };

  syncNow = async (silent = true): Promise<SyncResult | null> => {
    if (!canCloudSync(this.snap.accountStatus) || this.syncInFlight || this.disposed) return null;
    const epoch = this.authEpoch;
    this.syncInFlight = true; this.clearTimer("sync"); this.emit({ accountSyncing: true });
    try {
      for (let i = 0; i < 3; i++) {
        await this.flushPendingSave(false);
        if (this.disposed || epoch !== this.authEpoch) return null;
        if (!this.dirtyLocalState) break;
      }
      if (this.dirtyLocalState) return null;
      const revBefore = this.stateRevision;
      const res = await this.transport.syncAccountNow();
      if (this.disposed || epoch !== this.authEpoch) return null;
      this.lastAutoSyncMs = this.now();
      this.applySyncResult(res, silent, revBefore);
      return res;
    } catch (err) {
      if (!silent && !this.disposed) this.onToast?.(err instanceof Error ? err.message : String(err));
      return null;
    } finally { this.syncInFlight = false; if (!this.disposed) this.emit({ accountSyncing: false }); }
  };

  maybeAutoSync = () => { if (canCloudSync(this.snap.accountStatus) && this.now() - this.lastAutoSyncMs >= this.autoSyncMinIntervalMs) void this.syncNow(true); };

  applyAuthComplete = (res: AccountAuthResponse, message: string): void => {
    this.authEpoch += 1; this.stateRevision += 1; this.preHydrateUpdaters = [];
    this.clearTimer("sync"); this.clearTimer("save"); this.lastAutoSyncMs = this.now();
    this.emit({ accountStatus: res.status });
    this.applyLoadedState(res.state, true);
    this.onToast?.(message);
  };

  setAccountStatus = (nextStatus: AccountStatus, message?: string) => { this.emit({ accountStatus: nextStatus }); if (message) this.onToast?.(message); };

  signOut = async (): Promise<void> => {
    const epoch = ++this.authEpoch;
    try {
      await this.flushPendingSave(false);
      if (this.disposed || epoch !== this.authEpoch) return;
      const res = await this.transport.signOutAccount();
      if (this.disposed || epoch !== this.authEpoch) return;
      this.applyAuthComplete(res, "Returned to Guest Mode");
    } catch (err) { if (!this.disposed) this.onToast?.(err instanceof Error ? err.message : String(err)); }
  };

  flushForQuit = async (syncTimeoutMs = 2500): Promise<void> => {
    this.clearTimer("sync"); this.clearTimer("boot");
    await this.flushPendingSave(true);
    if (canCloudSync(this.snap.accountStatus)) await withTimeout(this.transport.syncAccountNow(), syncTimeoutMs, "sync flush timed out").catch(() => {});
  };

  dispose = () => { this.disposed = true; this.clearTimer("save"); this.clearTimer("sync"); this.clearTimer("boot"); };
}
