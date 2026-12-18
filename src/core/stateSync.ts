// Headless State Sync controller: owns PersistedState hydration, debounced local saves
// with expectedSignedIn guard, encrypted cloud sync scheduling, auth transitions, and quit flush.

import type {
  AccountAuthResponse,
  AccountStatus,
  PersistedState,
  SyncResult,
} from "../api/bridge.ts";
import type { StateSyncTransport } from "./hostTransport.ts";

export function canCloudSync(acc: AccountStatus): boolean {
  return acc.signedIn && Boolean(acc.syncServerUrl) && !acc.needsCloudLink;
}

export interface StateSyncSnapshot {
  state: PersistedState;
  hydrated: boolean;
  accountStatus: AccountStatus;
  accountSyncing: boolean;
}

export interface StateSyncControllerOptions {
  initialState: PersistedState;
  initialAccountStatus: AccountStatus;
  saveDebounceMs?: number;
  syncDebounceMs?: number;
  bootSyncDelayMs?: number;
  autoSyncMinIntervalMs?: number;
  onStateApplied?: (next: PersistedState, prev: PersistedState, fromRemote: boolean) => void;
  onBootSnapshot?: (state: PersistedState) => void;
  onToast?: (msg: string) => void;
  onSaveError?: (err: unknown) => void;
  now?: () => number;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (val) => {
        globalThis.clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        globalThis.clearTimeout(timer);
        reject(err);
      },
    );
  });
}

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
  private syncInFlight = false;
  private lastAutoSyncMs = 0;
  private saveDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private syncDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private bootSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(transport: StateSyncTransport, opts: StateSyncControllerOptions) {
    this.transport = transport;
    this.saveDebounceMs = opts.saveDebounceMs ?? 800;
    this.syncDebounceMs = opts.syncDebounceMs ?? 2500;
    this.bootSyncDelayMs = opts.bootSyncDelayMs ?? 900;
    this.autoSyncMinIntervalMs = opts.autoSyncMinIntervalMs ?? 60_000;
    this.onStateApplied = opts.onStateApplied;
    this.onBootSnapshot = opts.onBootSnapshot;
    this.onToast = opts.onToast;
    this.onSaveError = opts.onSaveError;
    this.now = opts.now ?? (() => Date.now());
    this.snap = {
      state: opts.initialState,
      hydrated: false,
      accountStatus: opts.initialAccountStatus,
      accountSyncing: false,
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): StateSyncSnapshot => this.snap;
  getState = (): PersistedState => this.snap.state;
  getAccountStatus = (): AccountStatus => this.snap.accountStatus;
  isHydrated = (): boolean => this.snap.hydrated;

  private emit(patch: Partial<StateSyncSnapshot>): void {
    const next: StateSyncSnapshot = { ...this.snap, ...patch };
    if (
      next.state === this.snap.state &&
      next.hydrated === this.snap.hydrated &&
      next.accountStatus === this.snap.accountStatus &&
      next.accountSyncing === this.snap.accountSyncing
    ) {
      return;
    }
    this.snap = next;
    for (const listener of this.listeners) listener();
  }

  private clearSaveTimer(): void {
    if (this.saveDebounceTimer !== null) {
      globalThis.clearTimeout(this.saveDebounceTimer);
      this.saveDebounceTimer = null;
    }
  }

  private clearSyncTimer(): void {
    if (this.syncDebounceTimer !== null) {
      globalThis.clearTimeout(this.syncDebounceTimer);
      this.syncDebounceTimer = null;
    }
  }

  private clearBootSyncTimer(): void {
    if (this.bootSyncTimer !== null) {
      globalThis.clearTimeout(this.bootSyncTimer);
      this.bootSyncTimer = null;
    }
  }

  private scheduleDebouncedCloudSync(): void {
    if (this.disposed || !canCloudSync(this.snap.accountStatus)) return;
    this.clearSyncTimer();
    this.syncDebounceTimer = globalThis.setTimeout(() => {
      this.syncDebounceTimer = null;
      if (!this.disposed) void this.syncNow(true);
    }, this.syncDebounceMs);
  }

  private scheduleDebouncedSave(): void {
    if (this.disposed || !this.snap.hydrated) return;
    this.clearSaveTimer();
    this.saveDebounceTimer = globalThis.setTimeout(() => {
      this.saveDebounceTimer = null;
      if (this.disposed || !this.dirtyLocalState) return;
      const cur = this.snap.state;
      this.dirtyLocalState = false;
      this.onBootSnapshot?.(cur);
      void this.transport
        .savePersistedState(cur, this.snap.accountStatus.signedIn)
        .then(() => {
          this.scheduleDebouncedCloudSync();
        })
        .catch((err) => {
          this.onSaveError?.(err);
        });
    }, this.saveDebounceMs);
  }

  private applyLoadedState(next: PersistedState, fromRemote: boolean): void {
    const prev = this.snap.state;
    if (fromRemote) {
      this.clearSaveTimer();
      this.dirtyLocalState = false;
    }
    this.emit({ state: next });
    this.onBootSnapshot?.(next);
    this.onStateApplied?.(next, prev, fromRemote);
  }

  hydrate = async (): Promise<void> => {
    this.disposed = false;
    try {
      const [saved, accStatus] = await Promise.all([
        this.transport.loadPersistedState(),
        this.transport.getAccountStatus(),
      ]);
      if (this.disposed) return;
      this.emit({ accountStatus: accStatus });
      this.applyLoadedState(saved, true);
      this.emit({ hydrated: true });
      if (canCloudSync(accStatus)) {
        this.clearBootSyncTimer();
        this.bootSyncTimer = globalThis.setTimeout(() => {
          this.bootSyncTimer = null;
          if (!this.disposed) void this.syncNow(true);
        }, this.bootSyncDelayMs);
      }
    } catch {
      if (!this.disposed) this.emit({ hydrated: true });
    }
  };

  setState = (updater: PersistedState | ((prev: PersistedState) => PersistedState)): void => {
    const prev = this.snap.state;
    const next = typeof updater === "function" ? updater(prev) : updater;
    if (next === prev) return;
    this.stateRevision += 1;
    this.emit({ state: next });
    if (this.snap.hydrated) {
      this.dirtyLocalState = true;
      this.scheduleDebouncedSave();
    }
  };

  commitStateImmediate = async (
    updater: PersistedState | ((prev: PersistedState) => PersistedState),
  ): Promise<void> => {
    const prev = this.snap.state;
    const next = typeof updater === "function" ? updater(prev) : updater;
    this.stateRevision += 1;
    this.clearSaveTimer();
    this.dirtyLocalState = false;
    this.emit({ state: next });
    this.onBootSnapshot?.(next);
    await this.transport.savePersistedState(next, this.snap.accountStatus.signedIn);
    this.scheduleDebouncedCloudSync();
  };

  flushPendingSave = async (forceEvenIfClean = false): Promise<void> => {
    this.clearSaveTimer();
    if (!this.snap.hydrated) return;
    if (!this.dirtyLocalState && !forceEvenIfClean) return;
    this.dirtyLocalState = false;
    const cur = this.snap.state;
    this.onBootSnapshot?.(cur);
    await this.transport.savePersistedState(cur, this.snap.accountStatus.signedIn).catch(() => {});
  };

  applySyncResult = (res: SyncResult, silent = true, expectedRevision?: number): void => {
    this.emit({ accountStatus: res.status });
    const editedMidSync = expectedRevision !== undefined && expectedRevision !== this.stateRevision;
    if (res.state && !editedMidSync) {
      this.applyLoadedState(res.state, true);
    } else if (editedMidSync && canCloudSync(res.status)) {
      this.dirtyLocalState = true;
      this.scheduleDebouncedSave();
    }
    if (!silent) {
      this.onToast?.(
        res.status.lastError
          ? `Sync issue: ${res.status.lastError}`
          : `Synced @${res.status.username} · ${res.changed ? "Vault updated" : "Up to date"}`,
      );
    }
  };

  syncNow = async (silent = true): Promise<SyncResult | null> => {
    if (!canCloudSync(this.snap.accountStatus) || this.syncInFlight) return null;
    this.syncInFlight = true;
    this.emit({ accountSyncing: true });
    try {
      await this.flushPendingSave(false);
      const revBeforeSync = this.stateRevision;
      const res = await this.transport.syncAccountNow();
      this.lastAutoSyncMs = this.now();
      this.applySyncResult(res, silent, revBeforeSync);
      return res;
    } catch (err) {
      if (!silent) this.onToast?.(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      this.syncInFlight = false;
      this.emit({ accountSyncing: false });
    }
  };

  maybeAutoSync = (): void => {
    if (canCloudSync(this.snap.accountStatus) && this.now() - this.lastAutoSyncMs >= this.autoSyncMinIntervalMs) {
      void this.syncNow(true);
    }
  };

  applyAuthComplete = (res: AccountAuthResponse, message: string): void => {
    this.clearSyncTimer();
    this.emit({ accountStatus: res.status });
    this.lastAutoSyncMs = this.now();
    this.applyLoadedState(res.state, true);
    this.onToast?.(message);
  };

  setAccountStatus = (nextStatus: AccountStatus, message?: string): void => {
    this.emit({ accountStatus: nextStatus });
    if (message) this.onToast?.(message);
  };

  signOut = async (): Promise<void> => {
    try {
      await this.flushPendingSave(false);
      const res = await this.transport.signOutAccount();
      this.applyAuthComplete(res, "Returned to Guest Mode");
    } catch (err) {
      this.onToast?.(err instanceof Error ? err.message : String(err));
    }
  };

  flushForQuit = async (syncTimeoutMs = 2500): Promise<void> => {
    this.clearSyncTimer();
    this.clearBootSyncTimer();
    await this.flushPendingSave(true);
    if (canCloudSync(this.snap.accountStatus)) {
      await withTimeout(this.transport.syncAccountNow(), syncTimeoutMs, "sync flush timed out").catch(() => {});
    }
  };

  dispose = (): void => {
    this.disposed = true;
    this.clearSaveTimer();
    this.clearSyncTimer();
    this.clearBootSyncTimer();
  };
}
