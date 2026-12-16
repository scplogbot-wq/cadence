import { FormEvent, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2, Cloud, CloudOff, Eye, EyeOff, KeyRound,
  Laptop, Lock, LogOut, RefreshCw, Server, ShieldCheck, Sparkles, Trash2, UserCheck, X,
} from "lucide-react";
import {
  AccountAuthResponse, AccountStatus, AccountSyncMode, changeAccountPassword,
  checkSyncServerHealth, connectAccountSync, DEFAULT_USER_PROFILE, deleteAccount,
  describeAccountSyncState, formatLastSynced, registerAccount, setSyncConfig,
  signInAccount, signOutAccount, syncAccountNow, SyncResult, SyncServerHealth, UserProfile,
} from "../api/bridge";
import { createSpringDriver, prefersReducedMotion, project, rubberband, SPRING_SETTLE, SpringDriverHandle, VelocityTracker } from "../motion/spring";
import { useDialogFocus } from "../hooks/useDialogFocus";
import { usePresence } from "../hooks/usePresence";
import { sanitizeExternalUrl, validateNewPasswordStrength } from "../utils/sanitize";
import { CadenceDisclosure, CadenceSegmentedTabs, CadenceSwitch } from "./CadenceControls";
import { ProfileAvatar } from "./ProfileAvatar";

export type AccountModalTab = "signin" | "register";
interface AccountModalProps {
  open: boolean; initialTab?: AccountModalTab; status: AccountStatus; hasGuestData: boolean;
  syncing: boolean; userProfile?: UserProfile; onClose: () => void; onOpenProfile?: () => void;
  onAuthComplete: (res: AccountAuthResponse, message: string) => void;
  onSyncComplete: (res: SyncResult, silent?: boolean) => void; onStatusChange: (status: AccountStatus, message?: string) => void;
}

const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,32}$/;
const syncModeLabel = (m: AccountSyncMode) => (m === "local" ? "This Device Only" : m === "custom" ? "Custom Server" : "Cadence Cloud");
const syncModeHint = (m: AccountSyncMode) =>
  m === "local" ? "Encrypted on this PC only. Nothing leaves your device."
    : m === "custom" ? "Connect to your own self-hosted Cadence zero-knowledge sync server."
    : "Automatic zero-knowledge sync across your devices — no server setup needed.";
const SyncModeIcon = ({ mode }: { mode: AccountSyncMode }) =>
  mode === "local" ? <Laptop size={14} /> : mode === "custom" ? <Server size={14} /> : <Cloud size={14} />;

function evalStrength(pw: string): { score: number; label: string } {
  if (!pw) return { score: 0, label: "" };
  const trimmed = pw.trim();
  const trimmedLen = [...trimmed].length;
  if (trimmedLen < 10) return { score: 1, label: "Too short (min 10 characters)" };
  const policyErr = validateNewPasswordStrength("", pw);
  if (policyErr) return { score: 1, label: policyErr };
  const s = 1 + +(trimmedLen >= 14) + +(/[a-z]/.test(trimmed) && /[A-Z]/.test(trimmed)) + +(/\d/.test(trimmed) || /[^a-zA-Z0-9]/.test(trimmed));
  return s <= 2 ? { score: 2, label: "Fair" } : s === 3 ? { score: 3, label: "Strong" } : { score: 4, label: "Excellent" };
}

function StrengthMeter({ strength }: { strength: { score: number; label: string } }) {
  return (
    <div className="account-strength">
      <div className="account-strength-bar" aria-hidden="true">
        {[1, 2, 3, 4].map((seg) => (
          <span key={seg} className={`account-strength-bar__seg ${strength.score >= seg ? `account-strength-bar__seg--s${strength.score}` : ""}`} />
        ))}
      </div>
      <span className="account-strength__label">{strength.label}</span>
    </div>
  );
}

function SyncModeFields({
  syncMode, setSyncMode, customUrlInput, setCustomUrlInput, healthCheck, setHealthCheck,
  healthBusy, isWorking, onTest, clearError,
}: {
  syncMode: AccountSyncMode; setSyncMode: (m: AccountSyncMode) => void; customUrlInput: string;
  setCustomUrlInput: (s: string) => void; healthCheck: SyncServerHealth | null;
  setHealthCheck: (h: SyncServerHealth | null) => void; healthBusy: boolean; isWorking: boolean;
  onTest: () => void; clearError: () => void;
}) {
  return (
    <>
      <div className="account-mode-pills" role="radiogroup" aria-label="Sync mode">
        {(["cloud", "local", "custom"] as AccountSyncMode[]).map((m) => (
          <button key={m} type="button" role="radio" aria-checked={syncMode === m} disabled={isWorking}
            className={`account-mode-pill ${syncMode === m ? "account-mode-pill--active" : ""}`}
            onClick={() => { setSyncMode(m); setHealthCheck(null); clearError(); }}>{syncModeLabel(m)}</button>
        ))}
      </div>
      <span className="account-field__hint">{syncModeHint(syncMode)}</span>
      {syncMode === "custom" && (
        <div className="account-inline-row">
          <input type="url" className="account-input" value={customUrlInput} spellCheck={false} disabled={isWorking}
            aria-label="Custom sync server URL"
            onChange={(e) => { setCustomUrlInput(e.target.value); setHealthCheck(null); }}
            placeholder="https://cadence-sync.your-domain.workers.dev" />
          <button type="button" className="pill-btn pill-btn--ghost" onClick={onTest}
            disabled={isWorking || healthBusy || !customUrlInput.trim()}>{healthBusy ? "Testing…" : "Test"}</button>
        </div>
      )}
      {healthCheck && (
        <span className={`account-health-note ${healthCheck.ok ? "account-health-note--ok" : "account-health-note--bad"}`}>
          {healthCheck.message}
        </span>
      )}
    </>
  );
}

export const AccountModal = memo(function AccountModal({
  open, initialTab = "signin", status, hasGuestData, syncing, userProfile = DEFAULT_USER_PROFILE,
  onClose, onOpenProfile, onAuthComplete, onSyncComplete, onStatusChange,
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
  const dragRef = useRef<{ active: boolean; pointerId: number | null; startY: number; offset: number }>({
    active: false, pointerId: null, startY: 0, offset: 0,
  });
  const velRef = useRef(new VelocityTracker());
  const wasOpenRef = useRef(false);
  const testReqIdRef = useRef(0);
  const isWorking = busy || syncing;
  const isWorkingRef = useRef(isWorking);
  isWorkingRef.current = isWorking;
  const { mounted, state: presenceState } = usePresence(open, 220);

  const requestClose = useCallback(() => {
    if (!isWorkingRef.current) onClose();
  }, [onClose]);

  useEffect(() => {
    if (!mounted && sheetRef.current) {
      sheetRef.current.style.transform = "";
      dragRef.current = { active: false, pointerId: null, startY: 0, offset: 0 };
    }
  }, [mounted]);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;
    if (sheetRef.current) sheetRef.current.style.transform = "";
    dragRef.current = { active: false, pointerId: null, startY: 0, offset: 0 };
    setTab(initialTab); setIncludeGuestData(initialTab === "register" && hasGuestData);
    setSyncMode(status.syncMode || "cloud"); setCustomUrlInput(status.customSyncServerUrl || "");
    setServerExpanded(false); setHealthCheck(null); setError(null); setInfo(null);
    setPassword(""); setConfirmPassword(""); setLinkPassword(""); setCurPw(""); setNewPw(""); setConfirmNewPw(""); setDeletePw("");
    setChangePwOpen(false); setDeleteOpen(false);
  }, [open, initialTab, hasGuestData, status.signedIn, status.syncMode, status.customSyncServerUrl]);

  useDialogFocus(open, sheetRef, status.signedIn ? undefined : usernameRef);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); requestClose(); } };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, requestClose]);

  useEffect(() => () => { dragDriverRef.current?.cancel(); }, []);

  const applyOffset = useCallback((px: number) => {
    const el = sheetRef.current;
    if (!el) return;
    dragRef.current.offset = px;
    el.style.transform = Math.abs(px) < 0.25 ? "" : `translate3d(0, ${px.toFixed(1)}px, 0)`;
  }, []);

  const onGrabDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (window.innerWidth > 768 || dragRef.current.active) return;
    dragDriverRef.current?.cancel();
    dragRef.current = { active: true, pointerId: e.pointerId, startY: e.clientY, offset: 0 };
    velRef.current.reset(e.clientY);
    e.currentTarget.setPointerCapture(e.pointerId);
  }, []);
  const onGrabMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active || dragRef.current.pointerId !== e.pointerId) return;
    const raw = e.clientY - dragRef.current.startY;
    velRef.current.push(e.clientY);
    applyOffset(raw < 0 ? -rubberband(-raw, 180, 0.35) : raw);
  }, [applyOffset]);
  const onGrabUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active || dragRef.current.pointerId !== e.pointerId) return;
    dragRef.current.active = false;
    dragRef.current.pointerId = null;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    const vy = velRef.current.velocity(), projected = dragRef.current.offset + project(vy, 0.994);
    if (!isWorkingRef.current && (projected > Math.min(130, (sheetRef.current?.offsetHeight || 420) * 0.28) || vy > 720)) {
      if (sheetRef.current && !prefersReducedMotion()) {
        sheetRef.current.style.transition = "transform 200ms var(--ease-drawer), opacity 180ms ease";
        sheetRef.current.style.transform = `translate3d(0, ${Math.max(dragRef.current.offset + 120, 260)}px, 0)`;
      }
      onClose();
      return;
    }
    if (prefersReducedMotion()) { applyOffset(0); return; }
    if (!dragDriverRef.current) dragDriverRef.current = createSpringDriver(dragRef.current.offset, SPRING_SETTLE, applyOffset);
    else dragDriverRef.current.snap(dragRef.current.offset);
    dragDriverRef.current.setTarget(0, vy);
  }, [applyOffset, onClose]);

  const strength = useMemo(() => evalStrength(password), [password]);
  const newStrength = useMemo(() => evalStrength(newPw), [newPw]);
  const usernameTrimmed = username.trim();
  const usernameValid = !usernameTrimmed || USERNAME_RE.test(usernameTrimmed);
  const syncBadge = useMemo(() => describeAccountSyncState(status), [status]);

  const runBusy = async (fn: () => Promise<void>) => {
    setError(null); setInfo(null); setBusy(true);
    try { await fn(); } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };

  const handleAuthSubmit = (e: FormEvent) => {
    e.preventDefault(); setError(null); setInfo(null);
    if (!USERNAME_RE.test(usernameTrimmed)) return setError("Username must be 3–32 characters (letters, numbers, _, ., -).");
    if (tab === "register") {
      const pwErr = validateNewPasswordStrength(usernameTrimmed, password);
      if (pwErr) return setError(pwErr);
      if (password !== confirmPassword) return setError("Passwords do not match.");
    } else {
      const pwLen = [...password].length;
      if (pwLen < 8) return setError("Password must be at least 8 characters.");
      if (pwLen > 128) return setError("Password must be 128 characters or fewer.");
    }
    const cleanUrl = syncMode === "custom" ? sanitizeExternalUrl(customUrlInput, { allowHttpLocal: true }) : null;
    if (syncMode === "custom" && !cleanUrl) {
      setServerExpanded(true);
      return setError("Enter a valid https:// sync server URL (or http://127.0.0.1 for local dev), or pick Cadence Cloud.");
    }
    void runBusy(async () => {
      if (tab === "register") {
        const res = await registerAccount({ username: usernameTrimmed, password, includeGuestData, rememberDevice, syncMode, syncServerUrl: cleanUrl ?? undefined });
        setPassword(""); setConfirmPassword("");
        onAuthComplete(res, res.status.syncState === "synced" ? `Created @${res.status.username} · Synced via ${syncModeLabel(res.status.syncMode)}` : `Created @${res.status.username} · Encrypted locally`);
      } else {
        const res = await signInAccount({ username: usernameTrimmed, password, mergeGuestData: includeGuestData, rememberDevice, syncMode, syncServerUrl: cleanUrl ?? undefined });
        setPassword("");
        onAuthComplete(res, res.status.syncState === "synced" ? `Signed in as @${res.status.username} · Vault synced` : `Signed in as @${res.status.username}`);
      }
      onClose();
    });
  };

  const handleManualSync = () => void runBusy(async () => {
    const res = await syncAccountNow();
    onSyncComplete(res, false);
    if (res.status.lastError) setError(res.status.lastError);
    else if (res.status.syncState === "local_only") setInfo("Switch Sync Mode to Cadence Cloud below to sync across your devices.");
    else setInfo(res.changed ? "Synced and merged latest changes." : "Already up to date.");
  });

  const handleSaveSyncMode = () => {
    const cleanUrl = syncMode === "custom" ? sanitizeExternalUrl(customUrlInput, { allowHttpLocal: true }) : null;
    if (syncMode === "custom" && !cleanUrl) return setError("Enter a valid https:// sync server URL (or http://127.0.0.1 for local dev), or pick Cadence Cloud.");
    void runBusy(async () => {
      const next = await setSyncConfig(syncMode, cleanUrl ?? undefined);
      onStatusChange(next); setHealthCheck(null);
      if (next.signedIn && next.syncServerUrl && !next.needsCloudLink) {
        const res = await syncAccountNow(); onSyncComplete(res, false);
        if (res.status.lastError) setError(res.status.lastError);
        else { setServerExpanded(false); setInfo(`Connected to ${syncModeLabel(next.syncMode)} and synced.`); }
      } else if (next.signedIn && next.needsCloudLink) {
        setServerExpanded(false); setInfo(`Confirm your password above to connect this local vault to ${syncModeLabel(next.syncMode)}.`);
      } else {
        setServerExpanded(false);
        setInfo(next.syncMode === "local" ? "Switched to This Device Only (local encrypted vault)." : `Sync mode set to ${syncModeLabel(next.syncMode)}.`);
      }
    });
  };

  const handleConnectCloud = (e: FormEvent) => {
    e.preventDefault();
    const lpLen = [...linkPassword].length;
    if (lpLen < 8) return setError("Enter your account password (at least 8 characters).");
    if (lpLen > 128) return setError("Password must be 128 characters or fewer.");
    void runBusy(async () => {
      const res = await connectAccountSync(linkPassword);
      setLinkPassword("");
      onAuthComplete(res, `Connected @${res.status.username} · Syncing via ${syncModeLabel(res.status.syncMode)}`);
      setInfo("Encrypted vault connected and synced across your devices.");
    });
  };

  const handleTestServer = async () => {
    const reqId = ++testReqIdRef.current;
    setHealthBusy(true); setHealthCheck(null);
    const targetUrl = syncMode === "custom" ? customUrlInput.trim() : undefined;
    try {
      const res = await checkSyncServerHealth(targetUrl);
      if (reqId === testReqIdRef.current) setHealthCheck(res);
    } catch (err) {
      if (reqId === testReqIdRef.current) {
        setHealthCheck({
          ok: false, storageConfigured: false, zeroKnowledge: true, url: targetUrl ?? "",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      if (reqId === testReqIdRef.current) setHealthBusy(false);
    }
  };

  const handleChangePassword = (e: FormEvent) => {
    e.preventDefault();
    const pwErr = validateNewPasswordStrength(status.username || "", newPw);
    if (pwErr) return setError(pwErr);
    if (newPw !== confirmNewPw) return setError("New passwords do not match.");
    void runBusy(async () => {
      const next = await changeAccountPassword(curPw, newPw);
      setCurPw(""); setNewPw(""); setConfirmNewPw(""); setChangePwOpen(false);
      onStatusChange(next, "Password updated · Vault re-encrypted");
      setInfo("Password updated and encrypted vault re-sealed.");
    });
  };

  const handleDelete = (e: FormEvent) => {
    e.preventDefault();
    if (!deletePw) return setError("Enter your current password to confirm account deletion.");
    void runBusy(async () => {
      const res = await deleteAccount(deletePw);
      setDeletePw(""); onAuthComplete(res, "Account deleted · Returned to Guest Mode"); onClose();
    });
  };

  if (!mounted) return null;

  return (
    <div className="account-backdrop" data-state={presenceState} role="dialog" aria-modal="true" aria-labelledby="account-modal-title" onClick={requestClose}>
      <div ref={sheetRef} className="glass-panel glass-panel--solid account-modal" data-state={presenceState} onClick={(e) => e.stopPropagation()}>
        <div className="account-sheet-grabber" onPointerDown={onGrabDown} onPointerMove={onGrabMove} onPointerUp={onGrabUp} onPointerCancel={onGrabUp} aria-hidden="true">
          <span className="account-sheet-grabber__bar" />
        </div>
        <header className="account-modal__header">
          <div className="account-modal__title-group">
            <span className="account-modal__icon" aria-hidden="true">{status.signedIn ? <UserCheck size={18} /> : <ShieldCheck size={18} />}</span>
            <div>
              <h2 id="account-modal-title" className="account-modal__title">{status.signedIn ? `@${status.username}` : "Cadence Account"}</h2>
              <p className="account-modal__subtitle">
                {status.signedIn ? `${syncBadge.label} · ${status.encryptionLabel}`
                  : syncMode === "local" ? "Encrypted vault on this device only"
                  : "Encrypted cross-device sync — just username & password"}
              </p>
            </div>
          </div>
          <button type="button" className="icon-circle" onClick={requestClose} disabled={isWorking} aria-label="Close account dialog" style={{ width: 32, height: 32 }}><X size={15} /></button>
        </header>

        <div className="account-modal__body">
          {!status.signedIn ? (
            <>
              <CadenceSegmentedTabs
                value={tab}
                options={[
                  { value: "signin" as const, label: "Sign In" },
                  { value: "register" as const, label: "Create Account" },
                ]}
                onChange={(t) => { setTab(t); setError(null); setInfo(null); setIncludeGuestData(t === "register" && hasGuestData); }}
                ariaLabel="Account mode"
                className="cadence-seg--full account-modal__tabs"
              />
              <form className="account-form" onSubmit={handleAuthSubmit}>
                <label className="account-field">
                  <span className="account-field__label">Username</span>
                  <input ref={usernameRef} type="text" className="account-input" value={username} onChange={(e) => setUsername(e.target.value)}
                    placeholder="e.g. midnight_listener" autoComplete="username" spellCheck={false} maxLength={32} disabled={isWorking} aria-invalid={!usernameValid} />
                  {!usernameValid && <span className="account-field__hint account-field__hint--error">Use 3–32 letters, numbers, underscores, dots, or hyphens.</span>}
                </label>
                <label className="account-field">
                  <span className="account-field__label">Password</span>
                  <div className="account-password-wrap">
                    <input type={showPassword ? "text" : "password"} className="account-input account-input--password" value={password}
                      onChange={(e) => setPassword(e.target.value)} placeholder={tab === "register" ? "At least 10 characters" : "Enter your password"}
                      autoComplete={tab === "register" ? "new-password" : "current-password"} disabled={isWorking} />
                    <button type="button" className="account-eye-btn" onClick={() => setShowPassword((v) => !v)}
                      aria-label={showPassword ? "Hide password" : "Show password"}>
                      {showPassword ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                    </button>
                  </div>
                  {tab === "register" && password.length > 0 && <StrengthMeter strength={strength} />}
                </label>
                {tab === "register" && (
                  <label className="account-field">
                    <span className="account-field__label">Confirm Password</span>
                    <input type={showPassword ? "text" : "password"} className="account-input" value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)} placeholder="Re-enter password" autoComplete="new-password" disabled={isWorking} />
                  </label>
                )}
                {hasGuestData && (
                  <div className="account-toggle-row">
                    <div className="account-toggle-copy">
                      <span className="account-toggle-title">{tab === "register" ? "Include my Guest library & settings" : "Merge Guest library into this account"}</span>
                      <span className="account-toggle-sub">{tab === "register" ? "Copies favorites, playlists, themes & EQ into your encrypted vault. Guest stays untouched." : "Combines local Guest favorites & playlists with your synced vault."}</span>
                    </div>
                    <CadenceSwitch size="md" checked={includeGuestData} onChange={setIncludeGuestData} ariaLabel="Include Guest library and settings" disabled={isWorking} />
                  </div>
                )}
                <div className="account-toggle-row">
                  <div className="account-toggle-copy">
                    <span className="account-toggle-title">Stay signed in on this device</span>
                    <span className="account-toggle-sub">Protects your vault key with OS device encryption so you don&apos;t re-type on launch.</span>
                  </div>
                  <CadenceSwitch size="md" checked={rememberDevice} onChange={setRememberDevice} ariaLabel="Stay signed in on this device" disabled={isWorking} />
                </div>
                <CadenceDisclosure
                  open={serverExpanded}
                  onToggle={setServerExpanded}
                  className="account-disclosure"
                  title={<span className="account-disclosure__label"><SyncModeIcon mode={syncMode} /><span>Advanced · Sync Mode ({syncModeLabel(syncMode)})</span></span>}
                >
                  <div className="account-disclosure__body">
                    <SyncModeFields syncMode={syncMode} setSyncMode={setSyncMode} customUrlInput={customUrlInput} setCustomUrlInput={setCustomUrlInput}
                      healthCheck={healthCheck} setHealthCheck={setHealthCheck} healthBusy={healthBusy} isWorking={isWorking}
                      onTest={() => void handleTestServer()} clearError={() => setError(null)} />
                  </div>
                </CadenceDisclosure>
                {error && <div className="account-alert account-alert--error" role="alert" aria-live="polite">{error}</div>}
                <button type="submit" className="pill-btn pill-btn--accent account-submit-btn" disabled={isWorking}>
                  <Lock size={14} />
                  <span>{isWorking ? (tab === "register" ? "Encrypting vault…" : "Unlocking vault…") : tab === "register" ? (syncMode === "local" ? "Create Local Encrypted Account" : "Create Account & Sync") : "Sign In"}</span>
                </button>
              </form>
              <div className="account-trust-note">
                <Lock size={13} style={{ flexShrink: 0, color: "var(--accent)" }} />
                <span>End-to-end encrypted inside Cadence ({status.encryptionLabel}). Your password never leaves this device.</span>
              </div>
              <div className="account-guest-footer">
                <span>Prefer staying offline? Guest Mode stays unlocked.</span>
                <button type="button" className="account-link-btn" onClick={requestClose} disabled={isWorking}>Continue as Guest</button>
              </div>
            </>
          ) : (
            <>
              <div className="account-summary-card">
                <ProfileAvatar profile={userProfile} username={status.username} size="md" />
                <div className="account-summary-meta">
                  <div className="account-summary-top">
                    <span className="account-summary-name">{userProfile.displayName.trim() || `@${status.username}`}</span>
                    <span className={`account-status-pill account-status-pill--${syncBadge.tone}`}>
                      <span className={`account-status-dot account-status-dot--${syncBadge.tone}`} aria-hidden="true" />
                      {syncBadge.label}
                    </span>
                  </div>
                  <div className="account-summary-sub mono-num"><span>@{status.username}</span><span>·</span><span>Rev {status.revision}</span><span>·</span><span>{formatLastSynced(status.lastSyncedAt)}</span></div>
                </div>
              </div>
              {onOpenProfile && (
                <button
                  type="button"
                  className="pill-btn pill-btn--ghost account-customize-profile-btn"
                  onClick={() => { onClose(); onOpenProfile(); }}
                  disabled={isWorking}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  <span>Customize Your Profile</span>
                </button>
              )}
              <div className="account-actions-grid">
                <button type="button" className="pill-btn pill-btn--accent" onClick={handleManualSync}
                  disabled={isWorking || !status.syncServerUrl || status.needsCloudLink}
                  title={status.needsCloudLink ? "Confirm your password below to connect this local vault to sync" : status.syncServerUrl ? "Push and merge encrypted vault now" : "Switch Sync Mode to Cadence Cloud below to sync across devices"}>
                  <RefreshCw size={14} className={isWorking ? "spin-icon" : ""} /><span>{isWorking ? "Syncing…" : "Sync Now"}</span>
                </button>
                <button type="button" className="pill-btn" disabled={isWorking}
                  onClick={() => void runBusy(async () => { const res = await signOutAccount(); onAuthComplete(res, "Returned to Guest Mode"); onClose(); })}>
                  <LogOut size={14} /><span>Sign Out to Guest</span>
                </button>
              </div>
              {status.needsCloudLink && (
                <form className="account-upgrade-card" onSubmit={handleConnectCloud}>
                  <div className="account-section-head">
                    <span className="account-section-title"><Cloud size={14} style={{ color: "var(--accent)" }} /><span>Enable Cross-Device Sync</span></span>
                    <span className="account-section-hint">{syncModeLabel(status.syncMode)}</span>
                  </div>
                  <p className="account-field__hint">This vault is currently stored locally. Confirm your password once to upload your encrypted vault to {syncModeLabel(status.syncMode)} (merges automatically if @{status.username} already exists on another device).</p>
                  <div className="account-inline-row">
                    <input type="password" className="account-input" value={linkPassword} onChange={(e) => setLinkPassword(e.target.value)} aria-label="Account password for cloud sync" placeholder="Enter your account password" autoComplete="current-password" disabled={isWorking} />
                    <button type="submit" className="pill-btn pill-btn--accent" disabled={isWorking || [...linkPassword].length < 8}>Enable Sync</button>
                  </div>
                  <button type="button" className="account-link-btn" style={{ alignSelf: "flex-start", paddingLeft: 0 }} disabled={isWorking}
                    onClick={() => void runBusy(async () => { const n = await setSyncConfig("local"); setSyncMode("local"); onStatusChange(n); setInfo("Kept encrypted vault on this device only."); })}>
                    Keep on this device only
                  </button>
                </form>
              )}
              {(error || info) && (
                <div className={`account-alert ${error ? "account-alert--error" : "account-alert--ok"}`} role={error ? "alert" : "status"} aria-live="polite">
                  {error ? <CloudOff size={14} style={{ flexShrink: 0 }} /> : <CheckCircle2 size={14} style={{ flexShrink: 0 }} />}
                  <span>{error || info}</span>
                </div>
              )}
              <CadenceDisclosure
                open={serverExpanded}
                onToggle={(v) => { setServerExpanded(v); if (v) { setChangePwOpen(false); setDeleteOpen(false); setError(null); } }}
                className="account-section-card"
                title={<span className="account-disclosure__label"><SyncModeIcon mode={status.syncMode} /><span>Sync Mode · {syncModeLabel(status.syncMode)}</span></span>}
              >
                <div className="account-subform">
                  <SyncModeFields syncMode={syncMode} setSyncMode={setSyncMode} customUrlInput={customUrlInput} setCustomUrlInput={setCustomUrlInput}
                    healthCheck={healthCheck} setHealthCheck={setHealthCheck} healthBusy={healthBusy} isWorking={isWorking}
                    onTest={() => void handleTestServer()} clearError={() => setError(null)} />
                  <button type="button" className="pill-btn pill-btn--accent" onClick={handleSaveSyncMode} disabled={isWorking}>Save Sync Mode</button>
                </div>
              </CadenceDisclosure>
              <CadenceDisclosure
                open={changePwOpen}
                onToggle={(v) => { setChangePwOpen(v); if (v) { setDeleteOpen(false); setServerExpanded(false); setError(null); } }}
                className="account-section-card"
                title={<span className="account-disclosure__label"><KeyRound size={14} /><span>Change Password</span></span>}
              >
                <form className="account-subform" onSubmit={handleChangePassword}>
                  <input type="password" className="account-input" value={curPw} onChange={(e) => setCurPw(e.target.value)} aria-label="Current password" placeholder="Current password" autoComplete="current-password" disabled={isWorking} />
                  <input type="password" className="account-input" value={newPw} onChange={(e) => setNewPw(e.target.value)} aria-label="New password" placeholder="New password (min 10 characters)" autoComplete="new-password" disabled={isWorking} />
                  {newPw.length > 0 && <StrengthMeter strength={newStrength} />}
                  <input type="password" className="account-input" value={confirmNewPw} onChange={(e) => setConfirmNewPw(e.target.value)} aria-label="Confirm new password" placeholder="Confirm new password" autoComplete="new-password" disabled={isWorking} />
                  <button type="submit" className="pill-btn pill-btn--accent" disabled={isWorking}>Re-Encrypt &amp; Update Password</button>
                </form>
              </CadenceDisclosure>
              <CadenceDisclosure
                open={deleteOpen}
                onToggle={(v) => { setDeleteOpen(v); if (v) { setChangePwOpen(false); setServerExpanded(false); setError(null); } }}
                className="account-section-card account-section-card--danger"
                title={<span className="account-disclosure__label account-disclosure__label--danger"><Trash2 size={14} /><span>Delete Account</span></span>}
              >
                <form className="account-subform" onSubmit={handleDelete}>
                  <p className="account-field__hint">Permanently deletes your encrypted vault from this device and the sync server. Your local Guest library stays intact.</p>
                  <input type="password" className="account-input" value={deletePw} onChange={(e) => setDeletePw(e.target.value)} aria-label="Confirm password to delete account" placeholder="Confirm your password to delete" autoComplete="current-password" disabled={isWorking} />
                  <button type="submit" className="pill-btn account-danger-btn" disabled={isWorking}>Permanently Delete Account</button>
                </form>
              </CadenceDisclosure>
              <div className="account-trust-note">
                <Lock size={13} style={{ flexShrink: 0, color: "var(--accent)" }} />
                <span>Portable sync: custom profile, favorites, playlists, themes, shaders, EQ, lyrics chords &amp; linked sources. Volume and device performance mode stay local.</span>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
});
