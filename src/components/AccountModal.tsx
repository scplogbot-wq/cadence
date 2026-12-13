import { FormEvent, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cloud,
  CloudOff,
  Eye,
  EyeOff,
  KeyRound,
  Laptop,
  Lock,
  LogOut,
  RefreshCw,
  Server,
  ShieldCheck,
  Trash2,
  UserCheck,
  X,
} from "lucide-react";
import {
  AccountAuthResponse,
  AccountStatus,
  AccountSyncMode,
  changeAccountPassword,
  checkSyncServerHealth,
  connectAccountSync,
  deleteAccount,
  describeAccountSyncState,
  formatLastSynced,
  registerAccount,
  setSyncConfig,
  signInAccount,
  signOutAccount,
  syncAccountNow,
  SyncResult,
  SyncServerHealth,
} from "../api/bridge";
import {
  createSpringDriver,
  project,
  rubberband,
  SPRING_SETTLE,
  SpringDriverHandle,
  VelocityTracker,
} from "../motion/spring";
import { sanitizeExternalUrl, validateNewPasswordStrength } from "../utils/sanitize";

export type AccountModalTab = "signin" | "register";

interface AccountModalProps {
  open: boolean;
  initialTab?: AccountModalTab;
  status: AccountStatus;
  hasGuestData: boolean;
  syncing: boolean;
  onClose: () => void;
  onAuthComplete: (res: AccountAuthResponse, message: string) => void;
  onSyncComplete: (res: SyncResult, silent?: boolean) => void;
  onStatusChange: (status: AccountStatus, message?: string) => void;
}

const USERNAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,31}$/;

function syncModeLabel(mode: AccountSyncMode): string {
  if (mode === "local") return "This Device Only";
  if (mode === "custom") return "Custom Server";
  return "Cadence Cloud";
}

function syncModeHint(mode: AccountSyncMode): string {
  if (mode === "local") {
    return "Encrypted on this PC only. Nothing leaves your device.";
  }
  if (mode === "custom") {
    return "Connect to your own self-hosted Cadence zero-knowledge sync server.";
  }
  return "Automatic zero-knowledge sync across your devices — no server setup needed.";
}

function evaluatePasswordStrength(pw: string): { score: number; label: string } {
  if (!pw) return { score: 0, label: "" };
  let score = 0;
  if (pw.length >= 10) score += 1;
  if (pw.length >= 14) score += 1;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score += 1;
  if (/\d/.test(pw) || /[^a-zA-Z0-9]/.test(pw)) score += 1;
  if (pw.length < 10) return { score: 1, label: "Too short (min 10 characters)" };
  if (score <= 2) return { score: 2, label: "Fair" };
  if (score === 3) return { score: 3, label: "Strong" };
  return { score: 4, label: "Excellent" };
}

export const AccountModal = memo(function AccountModal({
  open,
  initialTab = "signin",
  status,
  hasGuestData,
  syncing,
  onClose,
  onAuthComplete,
  onSyncComplete,
  onStatusChange,
}: AccountModalProps) {
  const [tab, setTab] = useState<AccountModalTab>(initialTab);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [includeGuestData, setIncludeGuestData] = useState(initialTab === "register" && hasGuestData);
  const [rememberDevice, setRememberDevice] = useState(true);
  const [serverExpanded, setServerExpanded] = useState(false);
  const [syncMode, setSyncMode] = useState<AccountSyncMode>(status.syncMode || "cloud");
  const [customUrlInput, setCustomUrlInput] = useState(status.customSyncServerUrl || "");
  const [healthCheck, setHealthCheck] = useState<SyncServerHealth | null>(null);
  const [healthBusy, setHealthBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  // Signed-in sub-panels
  const [linkPassword, setLinkPassword] = useState("");
  const [changePwOpen, setChangePwOpen] = useState(false);
  const [curPw, setCurPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [confirmNewPw, setConfirmNewPw] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deletePw, setDeletePw] = useState("");

  const usernameRef = useRef<HTMLInputElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const dragDriverRef = useRef<SpringDriverHandle | null>(null);
  const dragActiveRef = useRef(false);
  const dragStartYRef = useRef(0);
  const dragOffsetRef = useRef(0);
  const velocityRef = useRef(new VelocityTracker());

  const wasOpenRef = useRef(false);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;
    setTab(initialTab);
    setIncludeGuestData(initialTab === "register" ? hasGuestData : false);
    setSyncMode(status.syncMode || "cloud");
    setCustomUrlInput(status.customSyncServerUrl || "");
    setServerExpanded(false);
    setHealthCheck(null);
    setError(null);
    setInfo(null);
    setPassword("");
    setConfirmPassword("");
    setLinkPassword("");
    setCurPw("");
    setNewPw("");
    setConfirmNewPw("");
    setDeletePw("");
    setChangePwOpen(false);
    setDeleteOpen(false);
    const id = window.setTimeout(() => {
      if (!status.signedIn) usernameRef.current?.focus();
    }, 30);
    return () => window.clearTimeout(id);
  }, [open, initialTab, hasGuestData, status.signedIn, status.syncMode, status.customSyncServerUrl]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    return () => {
      dragDriverRef.current?.cancel();
    };
  }, []);

  const applySheetOffset = useCallback((px: number) => {
    const el = sheetRef.current;
    if (!el) return;
    dragOffsetRef.current = px;
    if (Math.abs(px) < 0.25) {
      el.style.transform = "";
    } else {
      el.style.transform = `translate3d(0, ${px.toFixed(1)}px, 0)`;
    }
  }, []);

  const handleGrabberPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (window.innerWidth > 768) return;
      dragDriverRef.current?.cancel();
      dragActiveRef.current = true;
      dragStartYRef.current = e.clientY;
      dragOffsetRef.current = 0;
      velocityRef.current.reset(e.clientY);
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [],
  );

  const handleGrabberPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!dragActiveRef.current) return;
      const raw = e.clientY - dragStartYRef.current;
      velocityRef.current.push(e.clientY);
      const offset = raw < 0 ? -rubberband(-raw, 180, 0.35) : raw;
      applySheetOffset(offset);
    },
    [applySheetOffset],
  );

  const handleGrabberPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!dragActiveRef.current) return;
      dragActiveRef.current = false;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore if already released
      }
      const vy = velocityRef.current.velocity();
      const projected = dragOffsetRef.current + project(vy, 0.994);
      const sheetH = sheetRef.current?.offsetHeight || 420;
      if (projected > Math.min(130, sheetH * 0.28) || vy > 720) {
        applySheetOffset(0);
        onClose();
        return;
      }
      if (!dragDriverRef.current) {
        dragDriverRef.current = createSpringDriver(dragOffsetRef.current, SPRING_SETTLE, applySheetOffset);
      } else {
        dragDriverRef.current.snap(dragOffsetRef.current);
      }
      dragDriverRef.current.setTarget(0, vy);
    },
    [applySheetOffset, onClose],
  );

  const strength = useMemo(() => evaluatePasswordStrength(password), [password]);
  const newStrength = useMemo(() => evaluatePasswordStrength(newPw), [newPw]);
  const usernameTrimmed = username.trim();
  const usernameValid = !usernameTrimmed || USERNAME_RE.test(usernameTrimmed);
  const syncBadge = useMemo(() => describeAccountSyncState(status), [status]);

  const handleSwitchTab = (next: AccountModalTab) => {
    setTab(next);
    setError(null);
    setInfo(null);
    setIncludeGuestData(next === "register" ? hasGuestData : false);
  };

  const handleAuthSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfo(null);

    if (!USERNAME_RE.test(usernameTrimmed)) {
      setError("Username must be 3–32 characters (letters, numbers, _, ., -).");
      return;
    }
    if (tab === "register") {
      const pwErr = validateNewPasswordStrength(usernameTrimmed, password);
      if (pwErr) {
        setError(pwErr);
        return;
      }
      if (password !== confirmPassword) {
        setError("Passwords do not match.");
        return;
      }
    } else if (password.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    const cleanCustomUrl =
      syncMode === "custom"
        ? sanitizeExternalUrl(customUrlInput, { allowHttpLocal: true })
        : null;
    if (syncMode === "custom" && !cleanCustomUrl) {
      setServerExpanded(true);
      setError("Enter a valid https:// sync server URL (or http://127.0.0.1 for local dev), or pick Cadence Cloud.");
      return;
    }

    setBusy(true);
    try {
      if (tab === "register") {
        const res = await registerAccount({
          username: usernameTrimmed,
          password,
          includeGuestData,
          rememberDevice,
          syncMode,
          syncServerUrl: syncMode === "custom" && cleanCustomUrl ? cleanCustomUrl : undefined,
        });
        setPassword("");
        setConfirmPassword("");
        onAuthComplete(
          res,
          res.status.syncState === "synced"
            ? `Created @${res.status.username} · Synced via ${syncModeLabel(res.status.syncMode)}`
            : `Created @${res.status.username} · Encrypted locally`,
        );
        onClose();
      } else {
        const res = await signInAccount({
          username: usernameTrimmed,
          password,
          mergeGuestData: includeGuestData,
          rememberDevice,
          syncMode,
          syncServerUrl: syncMode === "custom" && cleanCustomUrl ? cleanCustomUrl : undefined,
        });
        setPassword("");
        onAuthComplete(
          res,
          res.status.syncState === "synced"
            ? `Signed in as @${res.status.username} · Vault synced`
            : `Signed in as @${res.status.username}`,
        );
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleManualSync = async () => {
    setError(null);
    setInfo(null);
    setBusy(true);
    try {
      const res = await syncAccountNow();
      onSyncComplete(res, false);
      if (res.status.lastError) {
        setError(res.status.lastError);
      } else if (res.status.syncState === "local_only") {
        setInfo("Switch Sync Mode to Cadence Cloud below to sync across your devices.");
      } else {
        setInfo(res.changed ? "Synced and merged latest changes." : "Already up to date.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSyncMode = async () => {
    setError(null);
    setInfo(null);
    const cleanCustomUrl =
      syncMode === "custom"
        ? sanitizeExternalUrl(customUrlInput, { allowHttpLocal: true })
        : null;
    if (syncMode === "custom" && !cleanCustomUrl) {
      setError("Enter a valid https:// sync server URL (or http://127.0.0.1 for local dev), or pick Cadence Cloud.");
      return;
    }
    setBusy(true);
    try {
      const nextStatus = await setSyncConfig(
        syncMode,
        syncMode === "custom" && cleanCustomUrl ? cleanCustomUrl : undefined,
      );
      onStatusChange(nextStatus);
      setHealthCheck(null);
      if (nextStatus.signedIn && nextStatus.syncServerUrl && !nextStatus.needsCloudLink) {
        const res = await syncAccountNow();
        onSyncComplete(res, false);
        if (res.status.lastError) {
          setError(res.status.lastError);
        } else {
          setServerExpanded(false);
          setInfo(`Connected to ${syncModeLabel(nextStatus.syncMode)} and synced.`);
        }
      } else if (nextStatus.signedIn && nextStatus.needsCloudLink) {
        setServerExpanded(false);
        setInfo(`Confirm your password above to connect this local vault to ${syncModeLabel(nextStatus.syncMode)}.`);
      } else {
        setServerExpanded(false);
        setInfo(
          nextStatus.syncMode === "local"
            ? "Switched to This Device Only (local encrypted vault)."
            : `Sync mode set to ${syncModeLabel(nextStatus.syncMode)}.`,
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConnectLocalToCloud = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfo(null);
    if (linkPassword.length < 8) {
      setError("Enter your account password (at least 8 characters).");
      return;
    }
    setBusy(true);
    try {
      const res = await connectAccountSync(linkPassword);
      setLinkPassword("");
      onAuthComplete(
        res,
        `Connected @${res.status.username} · Syncing via ${syncModeLabel(res.status.syncMode)}`,
      );
      setInfo("Encrypted vault connected and synced across your devices.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleKeepLocalOnly = async () => {
    setError(null);
    setInfo(null);
    setBusy(true);
    try {
      const nextStatus = await setSyncConfig("local");
      setSyncMode("local");
      onStatusChange(nextStatus);
      setInfo("Kept encrypted vault on this device only.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleTestServer = async () => {
    setHealthBusy(true);
    setHealthCheck(null);
    try {
      const res = await checkSyncServerHealth(
        syncMode === "custom" ? customUrlInput.trim() : undefined,
      );
      setHealthCheck(res);
    } finally {
      setHealthBusy(false);
    }
  };

  const handleChangePassword = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfo(null);
    const pwErr = validateNewPasswordStrength(status.username || "", newPw);
    if (pwErr) {
      setError(pwErr);
      return;
    }
    if (newPw !== confirmNewPw) {
      setError("New passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      const nextStatus = await changeAccountPassword(curPw, newPw);
      setCurPw("");
      setNewPw("");
      setConfirmNewPw("");
      setChangePwOpen(false);
      onStatusChange(nextStatus, "Password updated · Vault re-encrypted");
      setInfo("Password updated and encrypted vault re-sealed.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    setError(null);
    setBusy(true);
    try {
      const res = await signOutAccount();
      onAuthComplete(res, "Returned to Guest Mode");
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteAccount = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!deletePw) {
      setError("Enter your current password to confirm account deletion.");
      return;
    }
    setBusy(true);
    try {
      const res = await deleteAccount(deletePw);
      setDeletePw("");
      onAuthComplete(res, "Account deleted · Returned to Guest Mode");
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!open) return null;

  const isWorking = busy || syncing;
  const initials = (status.username || "G").slice(0, 2).toUpperCase();

  return (
    <div
      className="account-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="account-modal-title"
      onClick={onClose}
    >
      <div
        ref={sheetRef}
        className="glass-panel glass-panel--solid account-modal"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Mobile bottom-sheet drag handle */}
        <div
          className="account-sheet-grabber"
          onPointerDown={handleGrabberPointerDown}
          onPointerMove={handleGrabberPointerMove}
          onPointerUp={handleGrabberPointerUp}
          onPointerCancel={handleGrabberPointerUp}
          aria-hidden="true"
        >
          <span className="account-sheet-grabber__bar" />
        </div>

        <header className="account-modal__header">
          <div className="account-modal__title-group">
            <span className="account-modal__icon" aria-hidden="true">
              {status.signedIn ? <UserCheck size={18} /> : <ShieldCheck size={18} />}
            </span>
            <div>
              <h2 id="account-modal-title" className="account-modal__title">
                {status.signedIn ? `@${status.username}` : "Cadence Account"}
              </h2>
              <p className="account-modal__subtitle">
                {status.signedIn
                  ? `${syncBadge.label} · ${status.encryptionLabel}`
                  : syncMode === "local"
                    ? "Encrypted vault on this device only"
                    : "Encrypted cross-device sync — just username & password"}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="icon-circle"
            onClick={onClose}
            aria-label="Close account dialog"
            style={{ width: 32, height: 32 }}
          >
            <X size={15} />
          </button>
        </header>

        <div className="account-modal__body">
          {!status.signedIn ? (
            <>
              <div className="pill-tabs account-modal__tabs" role="tablist" aria-label="Account mode">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "signin"}
                  className={`pill-tab ${tab === "signin" ? "pill-tab--active" : ""}`}
                  onClick={() => handleSwitchTab("signin")}
                >
                  Sign In
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "register"}
                  className={`pill-tab ${tab === "register" ? "pill-tab--active" : ""}`}
                  onClick={() => handleSwitchTab("register")}
                >
                  Create Account
                </button>
              </div>

              <form className="account-form" onSubmit={handleAuthSubmit}>
                <label className="account-field">
                  <span className="account-field__label">Username</span>
                  <input
                    ref={usernameRef}
                    type="text"
                    className="account-input"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="e.g. midnight_listener"
                    autoComplete="username"
                    spellCheck={false}
                    maxLength={32}
                    disabled={isWorking}
                    aria-invalid={!usernameValid}
                  />
                  {!usernameValid && (
                    <span className="account-field__hint account-field__hint--error">
                      Use 3–32 letters, numbers, underscores, dots, or hyphens.
                    </span>
                  )}
                </label>

                <label className="account-field">
                  <span className="account-field__label">Password</span>
                  <div className="account-password-wrap">
                    <input
                      type={showPassword ? "text" : "password"}
                      className="account-input account-input--password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={tab === "register" ? "At least 8 characters" : "Enter your password"}
                      autoComplete={tab === "register" ? "new-password" : "current-password"}
                      disabled={isWorking}
                    />
                    <button
                      type="button"
                      className="account-eye-btn"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={showPassword ? "Hide password" : "Show password"}
                      tabIndex={-1}
                    >
                      {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                    </button>
                  </div>
                  {tab === "register" && password.length > 0 && (
                    <div className="account-strength">
                      <div className="account-strength-bar" aria-hidden="true">
                        {[1, 2, 3, 4].map((seg) => (
                          <span
                            key={seg}
                            className={`account-strength-bar__seg ${
                              strength.score >= seg
                                ? `account-strength-bar__seg--s${strength.score}`
                                : ""
                            }`}
                          />
                        ))}
                      </div>
                      <span className="account-strength__label">{strength.label}</span>
                    </div>
                  )}
                </label>

                {tab === "register" && (
                  <label className="account-field">
                    <span className="account-field__label">Confirm Password</span>
                    <input
                      type={showPassword ? "text" : "password"}
                      className="account-input"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="Re-enter password"
                      autoComplete="new-password"
                      disabled={isWorking}
                    />
                  </label>
                )}

                {hasGuestData && (
                  <div className="account-toggle-row">
                    <div className="account-toggle-copy">
                      <span className="account-toggle-title">
                        {tab === "register"
                          ? "Include my Guest library & settings"
                          : "Merge Guest library into this account"}
                      </span>
                      <span className="account-toggle-sub">
                        {tab === "register"
                          ? "Copies favorites, playlists, themes & EQ into your encrypted vault. Guest stays untouched."
                          : "Combines local Guest favorites & playlists with your synced vault."}
                      </span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={includeGuestData}
                      aria-label="Include Guest library and settings"
                      className={`cadence-switch ${includeGuestData ? "cadence-switch--on" : ""}`}
                      onClick={() => setIncludeGuestData((v) => !v)}
                      disabled={isWorking}
                    >
                      <span className="cadence-switch__thumb" />
                    </button>
                  </div>
                )}

                <div className="account-toggle-row">
                  <div className="account-toggle-copy">
                    <span className="account-toggle-title">Stay signed in on this device</span>
                    <span className="account-toggle-sub">
                      Protects your vault key with OS device encryption so you don&apos;t re-type on launch.
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={rememberDevice}
                    aria-label="Stay signed in on this device"
                    className={`cadence-switch ${rememberDevice ? "cadence-switch--on" : ""}`}
                    onClick={() => setRememberDevice((v) => !v)}
                    disabled={isWorking}
                  >
                    <span className="cadence-switch__thumb" />
                  </button>
                </div>

                <div className="account-disclosure">
                  <button
                    type="button"
                    className="account-disclosure__trigger"
                    onClick={() => setServerExpanded((v) => !v)}
                    aria-expanded={serverExpanded}
                  >
                    <span className="account-disclosure__label">
                      {syncMode === "local" ? (
                        <Laptop size={14} />
                      ) : syncMode === "custom" ? (
                        <Server size={14} />
                      ) : (
                        <Cloud size={14} />
                      )}
                      <span>Advanced · Sync Mode ({syncModeLabel(syncMode)})</span>
                    </span>
                    {serverExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                  </button>
                  {serverExpanded && (
                    <div className="account-disclosure__body">
                      <div className="account-mode-pills" role="radiogroup" aria-label="Sync mode">
                        {(["cloud", "local", "custom"] as AccountSyncMode[]).map((mode) => (
                          <button
                            key={mode}
                            type="button"
                            role="radio"
                            aria-checked={syncMode === mode}
                            className={`account-mode-pill ${syncMode === mode ? "account-mode-pill--active" : ""}`}
                            onClick={() => {
                              setSyncMode(mode);
                              setHealthCheck(null);
                              setError(null);
                            }}
                            disabled={isWorking}
                          >
                            {syncModeLabel(mode)}
                          </button>
                        ))}
                      </div>
                      <span className="account-field__hint">{syncModeHint(syncMode)}</span>
                      {syncMode === "custom" && (
                        <>
                          <div className="account-inline-row">
                            <input
                              type="url"
                              className="account-input"
                              value={customUrlInput}
                              onChange={(e) => {
                                setCustomUrlInput(e.target.value);
                                setHealthCheck(null);
                              }}
                              placeholder="https://cadence-sync.your-domain.workers.dev"
                              spellCheck={false}
                              disabled={isWorking}
                            />
                            <button
                              type="button"
                              className="pill-btn pill-btn--ghost"
                              onClick={() => void handleTestServer()}
                              disabled={isWorking || healthBusy || !customUrlInput.trim()}
                            >
                              {healthBusy ? "Testing…" : "Test"}
                            </button>
                          </div>
                          {healthCheck && (
                            <span
                              className={`account-health-note ${
                                healthCheck.ok ? "account-health-note--ok" : "account-health-note--bad"
                              }`}
                            >
                              {healthCheck.message}
                            </span>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>

                {error && (
                  <div className="account-alert account-alert--error" role="alert" aria-live="polite">
                    {error}
                  </div>
                )}

                <button
                  type="submit"
                  className="pill-btn pill-btn--accent account-submit-btn"
                  disabled={isWorking}
                >
                  <Lock size={14} />
                  <span>
                    {isWorking
                      ? tab === "register"
                        ? "Encrypting vault…"
                        : "Unlocking vault…"
                      : tab === "register"
                        ? syncMode === "local"
                          ? "Create Local Encrypted Account"
                          : "Create Account & Sync"
                        : "Sign In"}
                  </span>
                </button>
              </form>

              <div className="account-trust-note">
                <Lock size={13} style={{ flexShrink: 0, color: "var(--accent)" }} />
                <span>
                  End-to-end encrypted inside Cadence ({status.encryptionLabel}). Your password never leaves this device.
                </span>
              </div>

              <div className="account-guest-footer">
                <span>Prefer not to sign in? Guest Mode stays 100% unlocked offline.</span>
                <button
                  type="button"
                  className="account-link-btn"
                  onClick={onClose}
                >
                  Continue as Guest
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="account-summary-card">
                <div className="account-avatar-badge" aria-hidden="true">
                  {initials}
                </div>
                <div className="account-summary-meta">
                  <div className="account-summary-top">
                    <span className="account-summary-name">@{status.username}</span>
                    <span className={`account-status-pill account-status-pill--${syncBadge.tone}`}>
                      <span className="account-status-dot" aria-hidden="true" />
                      {syncBadge.label}
                    </span>
                  </div>
                  <div className="account-summary-sub mono-num">
                    <span>Rev {status.revision}</span>
                    <span>·</span>
                    <span>{formatLastSynced(status.lastSyncedAt)}</span>
                  </div>
                </div>
              </div>

              <div className="account-actions-grid">
                <button
                  type="button"
                  className="pill-btn pill-btn--accent"
                  onClick={handleManualSync}
                  disabled={isWorking || !status.syncServerUrl || status.needsCloudLink}
                  title={
                    status.needsCloudLink
                      ? "Confirm your password below to connect this local vault to sync"
                      : status.syncServerUrl
                        ? "Push and merge encrypted vault now"
                        : "Switch Sync Mode to Cadence Cloud below to sync across devices"
                  }
                >
                  <RefreshCw size={14} className={isWorking ? "spin-icon" : ""} />
                  <span>{isWorking ? "Syncing…" : "Sync Now"}</span>
                </button>

                <button
                  type="button"
                  className="pill-btn pill-btn--ghost"
                  onClick={handleSignOut}
                  disabled={isWorking}
                >
                  <LogOut size={14} />
                  <span>Sign Out to Guest</span>
                </button>
              </div>

              {status.needsCloudLink && (
                <form className="account-upgrade-card" onSubmit={handleConnectLocalToCloud}>
                  <div className="account-section-head">
                    <span className="account-section-title">
                      <Cloud size={14} style={{ color: "var(--accent)" }} />
                      <span>Enable Cross-Device Sync</span>
                    </span>
                    <span className="account-section-hint">{syncModeLabel(status.syncMode)}</span>
                  </div>
                  <p className="account-field__hint">
                    This vault is currently stored locally. Confirm your password once to upload your encrypted vault to{" "}
                    {syncModeLabel(status.syncMode)} (merges automatically if @{status.username} already exists on another device).
                  </p>
                  <div className="account-inline-row">
                    <input
                      type="password"
                      className="account-input"
                      value={linkPassword}
                      onChange={(e) => setLinkPassword(e.target.value)}
                      placeholder="Enter your account password"
                      autoComplete="current-password"
                      disabled={isWorking}
                    />
                    <button
                      type="submit"
                      className="pill-btn pill-btn--accent"
                      disabled={isWorking || linkPassword.length < 8}
                    >
                      Enable Sync
                    </button>
                  </div>
                  <button
                    type="button"
                    className="account-link-btn"
                    style={{ alignSelf: "flex-start", paddingLeft: 0 }}
                    onClick={() => void handleKeepLocalOnly()}
                    disabled={isWorking}
                  >
                    Keep on this device only
                  </button>
                </form>
              )}

              {(error || info) && (
                <div
                  className={`account-alert ${error ? "account-alert--error" : "account-alert--ok"}`}
                  role="status"
                  aria-live="polite"
                >
                  {error ? (
                    <CloudOff size={14} style={{ flexShrink: 0 }} />
                  ) : (
                    <CheckCircle2 size={14} style={{ flexShrink: 0 }} />
                  )}
                  <span>{error || info}</span>
                </div>
              )}

              <div className="account-section-card">
                <button
                  type="button"
                  className="account-disclosure__trigger"
                  onClick={() => {
                    setServerExpanded((v) => !v);
                    setChangePwOpen(false);
                    setDeleteOpen(false);
                    setError(null);
                  }}
                  aria-expanded={serverExpanded}
                >
                  <span className="account-disclosure__label">
                    {status.syncMode === "local" ? (
                      <Laptop size={14} />
                    ) : status.syncMode === "custom" ? (
                      <Server size={14} />
                    ) : (
                      <Cloud size={14} />
                    )}
                    <span>Sync Mode · {syncModeLabel(status.syncMode)}</span>
                  </span>
                  {serverExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                </button>

                {serverExpanded && (
                  <div className="account-subform">
                    <div className="account-mode-pills" role="radiogroup" aria-label="Sync mode">
                      {(["cloud", "local", "custom"] as AccountSyncMode[]).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          role="radio"
                          aria-checked={syncMode === mode}
                          className={`account-mode-pill ${syncMode === mode ? "account-mode-pill--active" : ""}`}
                          onClick={() => {
                            setSyncMode(mode);
                            setHealthCheck(null);
                            setError(null);
                          }}
                          disabled={isWorking}
                        >
                          {syncModeLabel(mode)}
                        </button>
                      ))}
                    </div>
                    <span className="account-field__hint">{syncModeHint(syncMode)}</span>
                    {syncMode === "custom" && (
                      <div className="account-inline-row">
                        <input
                          type="url"
                          className="account-input"
                          value={customUrlInput}
                          onChange={(e) => {
                            setCustomUrlInput(e.target.value);
                            setHealthCheck(null);
                          }}
                          placeholder="https://cadence-sync.your-domain.workers.dev"
                          spellCheck={false}
                          disabled={isWorking}
                        />
                        <button
                          type="button"
                          className="pill-btn pill-btn--ghost"
                          onClick={() => void handleTestServer()}
                          disabled={isWorking || healthBusy || !customUrlInput.trim()}
                        >
                          {healthBusy ? "Testing…" : "Test"}
                        </button>
                      </div>
                    )}
                    {healthCheck && (
                      <span
                        className={`account-health-note ${
                          healthCheck.ok ? "account-health-note--ok" : "account-health-note--bad"
                        }`}
                      >
                        {healthCheck.message}
                      </span>
                    )}
                    <button
                      type="button"
                      className="pill-btn pill-btn--accent"
                      onClick={() => void handleSaveSyncMode()}
                      disabled={isWorking}
                    >
                      Save Sync Mode
                    </button>
                  </div>
                )}
              </div>

              <div className="account-section-card">
                <button
                  type="button"
                  className="account-disclosure__trigger"
                  onClick={() => {
                    setChangePwOpen((v) => !v);
                    setDeleteOpen(false);
                    setError(null);
                  }}
                  aria-expanded={changePwOpen}
                >
                  <span className="account-disclosure__label">
                    <KeyRound size={14} />
                    <span>Change Password</span>
                  </span>
                  {changePwOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                </button>

                {changePwOpen && (
                  <form className="account-subform" onSubmit={handleChangePassword}>
                    <input
                      type="password"
                      className="account-input"
                      value={curPw}
                      onChange={(e) => setCurPw(e.target.value)}
                      placeholder="Current password"
                      autoComplete="current-password"
                      disabled={isWorking}
                    />
                    <input
                      type="password"
                      className="account-input"
                      value={newPw}
                      onChange={(e) => setNewPw(e.target.value)}
                      placeholder="New password (min 8 characters)"
                      autoComplete="new-password"
                      disabled={isWorking}
                    />
                    {newPw.length > 0 && (
                      <div className="account-strength">
                        <div className="account-strength-bar" aria-hidden="true">
                          {[1, 2, 3, 4].map((seg) => (
                            <span
                              key={seg}
                              className={`account-strength-bar__seg ${
                                newStrength.score >= seg
                                  ? `account-strength-bar__seg--s${newStrength.score}`
                                  : ""
                              }`}
                            />
                          ))}
                        </div>
                        <span className="account-strength__label">{newStrength.label}</span>
                      </div>
                    )}
                    <input
                      type="password"
                      className="account-input"
                      value={confirmNewPw}
                      onChange={(e) => setConfirmNewPw(e.target.value)}
                      placeholder="Confirm new password"
                      autoComplete="new-password"
                      disabled={isWorking}
                    />
                    <button
                      type="submit"
                      className="pill-btn pill-btn--accent"
                      disabled={isWorking}
                    >
                      Re-Encrypt &amp; Update Password
                    </button>
                  </form>
                )}
              </div>

              <div className="account-section-card account-section-card--danger">
                <button
                  type="button"
                  className="account-disclosure__trigger"
                  onClick={() => {
                    setDeleteOpen((v) => !v);
                    setChangePwOpen(false);
                    setError(null);
                  }}
                  aria-expanded={deleteOpen}
                >
                  <span className="account-disclosure__label account-disclosure__label--danger">
                    <Trash2 size={14} />
                    <span>Delete Account</span>
                  </span>
                  {deleteOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                </button>

                {deleteOpen && (
                  <form className="account-subform" onSubmit={handleDeleteAccount}>
                    <p className="account-field__hint">
                      Permanently deletes your encrypted vault from this device and the sync server. Your local Guest library stays intact.
                    </p>
                    <input
                      type="password"
                      className="account-input"
                      value={deletePw}
                      onChange={(e) => setDeletePw(e.target.value)}
                      placeholder="Confirm your password to delete"
                      autoComplete="current-password"
                      disabled={isWorking}
                    />
                    <button
                      type="submit"
                      className="pill-btn account-danger-btn"
                      disabled={isWorking}
                    >
                      Permanently Delete Account
                    </button>
                  </form>
                )}
              </div>

              <div className="account-trust-note">
                <Lock size={13} style={{ flexShrink: 0, color: "var(--accent)" }} />
                <span>
                  Portable sync: favorites, playlists, themes, shaders, EQ, lyrics chords &amp; linked sources. Volume and device performance mode stay local.
                </span>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
});
