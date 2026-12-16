import { memo, type ReactNode } from "react";
import {
  Activity, Compass, Link2, ListMusic, ListOrdered, Palette, Puzzle,
  Settings, ShieldCheck, Sliders, Sparkles, User,
} from "lucide-react";
import {
  AccountStatus, DEFAULT_USER_PROFILE, describeAccountSyncState,
  StatsFmProfile, Track, UserProfile,
} from "../api/bridge";
import type { RegisteredPluginApp } from "../plugins/PluginHost";
import { PLUGINS_ENABLED } from "../plugins/types";
import { ArtworkImg } from "./ArtworkImg";
import { ProfileAvatar } from "./ProfileAvatar";
import { renderPluginAppIcon } from "../plugins/icons";

export type NavSection =
  | "discover" | "statsfm" | "accounts" | "playlists" | "queue"
  | "equalizer" | "themes" | "plugins" | "plugin-app" | "settings" | "profile";

interface SidebarRailProps {
  active: NavSection; onSelect: (section: NavSection) => void; queueCount: number; favoritesCount: number;
  linkedAccountsCount: number; pluginsCount?: number; pluginApps?: RegisteredPluginApp[];
  activePluginAppKey?: string | null; onLaunchPluginApp?: (pluginId: string, appId: string) => void;
  statsfmProfile: StatsFmProfile | null; statsfmCurrent: Track | null; linkedHandle: string;
  accountStatus: AccountStatus; accountSyncing: boolean; onOpenAccount: () => void;
  userProfile?: UserProfile;
  sidebarWidgetSlot?: ReactNode;
}

export const SidebarRail = memo(function SidebarRail({
  active, onSelect, queueCount, favoritesCount, linkedAccountsCount, pluginsCount = 0,
  pluginApps = [], activePluginAppKey = null, onLaunchPluginApp,
  statsfmProfile, statsfmCurrent, linkedHandle, accountStatus, accountSyncing, onOpenAccount,
  userProfile = DEFAULT_USER_PROFILE, sidebarWidgetSlot,
}: SidebarRailProps) {
  const syncMeta = describeAccountSyncState(accountStatus);
  const displayName = userProfile.displayName.trim() || (accountStatus.username ? `@${accountStatus.username}` : "Guest Mode");
  const statusLine = userProfile.statusText.trim()
    ? `${userProfile.statusEmoji ? `${userProfile.statusEmoji} ` : ""}${userProfile.statusText.trim()}`
    : accountSyncing ? "Syncing vault…" : syncMeta.shortLabel;

  const groups: Array<{ label: string; items: Array<{ id: NavSection; label: string; icon: typeof Compass; badge?: number }> }> = [
    { label: "Browse", items: [
      { id: "discover", label: "Discover", icon: Compass },
      { id: "playlists", label: "Playlists", icon: ListMusic, badge: favoritesCount || undefined },
      { id: "queue", label: "Up Next & Notation", icon: ListOrdered, badge: queueCount || undefined },
    ]},
    { label: "Library", items: [
      { id: "profile", label: "Profile", icon: Sparkles },
      { id: "statsfm", label: "stats.fm", icon: Activity },
      { id: "accounts", label: "Sources & Links", icon: Link2, badge: linkedAccountsCount || undefined },
    ]},
    { label: "Studio", items: [
      { id: "equalizer", label: "Equalizer", icon: Sliders },
      { id: "themes", label: "Themes & Shaders", icon: Palette },
      ...(PLUGINS_ENABLED ? [{ id: "plugins" as NavSection, label: "Plugins", icon: Puzzle, badge: pluginsCount || undefined }] : []),
      { id: "settings", label: "Settings", icon: Settings },
    ]},
  ];

  return (
    <aside className="glass-panel sidebar-rail" aria-label="Primary navigation">
      <nav className="nav-stack">
        {groups.map((g) => (
          <div key={g.label} className="nav-group">
            <div className="nav-group__label">{g.label}</div>
            {g.items.map(({ id, label, icon: Icon, badge }) => {
              const isActive = active === id;
              return (
                <button key={id} type="button" onClick={() => onSelect(id)}
                  className={`nav-item ${isActive ? "nav-item--active" : ""}`}
                  aria-current={isActive ? "page" : undefined} aria-label={label} title={label}>
                  <Icon size={17} strokeWidth={2.05} aria-hidden="true" />
                  <span className="nav-label">{label}</span>
                  {badge ? <span className="nav-badge">{badge}</span> : null}
                </button>
              );
            })}
          </div>
        ))}
        {PLUGINS_ENABLED && pluginApps.length > 0 && onLaunchPluginApp && (
          <div className="nav-group sidebar-plugin-apps" aria-label="Installed Plugin Apps">
            <div className="nav-group__label">Apps</div>
            {pluginApps.map((app) => {
              const key = `${app.pluginId}:${app.id}`, isActive = active === "plugin-app" && activePluginAppKey === key;
              return (
                <button key={key} type="button" onClick={() => onLaunchPluginApp(app.pluginId, app.id)}
                  className={`nav-item ${isActive ? "nav-item--active" : ""}`}
                  aria-current={isActive ? "page" : undefined} aria-label={app.title} title={app.title}>
                  {renderPluginAppIcon(app.icon, 17)}<span className="nav-label">{app.title}</span>
                </button>
              );
            })}
          </div>
        )}
      </nav>
      {sidebarWidgetSlot}
      <div className="sidebar-footer">
        {accountStatus.signedIn ? (
          <div className={`sidebar-identity-card sidebar-identity-card--${syncMeta.tone} ${active === "profile" ? "sidebar-identity-card--active" : ""}`}>
            <button
              type="button"
              className="sidebar-identity-card__main"
              onClick={() => onSelect("profile")}
              title={`Open ${displayName}'s profile studio`}
              aria-label={`Open ${displayName} profile`}
            >
              <span className="sidebar-identity-card__avatar">
                <ProfileAvatar profile={userProfile} username={accountStatus.username} size="sm" />
                <span className={`account-status-dot account-status-dot--${syncMeta.tone} ${accountSyncing ? "account-status-dot--pulse" : ""}`} />
              </span>
              <span className="profile-meta">
                <span className="profile-meta__name">{displayName}</span>
                <span className="profile-meta__sub">{statusLine}</span>
              </span>
            </button>
            <button
              type="button"
              className="sidebar-identity-card__acct"
              onClick={onOpenAccount}
              title={`Cadence Account @${accountStatus.username} (${syncMeta.label})`}
              aria-label={`Manage Cadence account ${accountStatus.username}`}
            >
              <ShieldCheck size={14} strokeWidth={2.1} aria-hidden="true" />
            </button>
          </div>
        ) : (
          <button type="button" className="sidebar-account-pill sidebar-account-pill--guest" onClick={onOpenAccount}
            title="Guest Mode · Sign in to sync & customize your profile"
            aria-label="Sign in or create encrypted Cadence account">
            <span className="sidebar-account-avatar" aria-hidden="true">
              <ShieldCheck size={15} strokeWidth={2.1} />
              <span className="account-status-dot account-status-dot--guest" />
            </span>
            <div className="profile-meta">
              <div className="profile-meta__name">Guest Mode</div>
              <div className="profile-meta__sub">Sign in to customize</div>
            </div>
          </button>
        )}
        <button type="button" className="sidebar-profile" onClick={() => onSelect("statsfm")}
          title={linkedHandle ? `stats.fm linked: ${linkedHandle}` : "Link your stats.fm account"}>
          <div className="avatar-squircle">
            <ArtworkImg rawUrl={statsfmProfile?.image} size="thumb" alt={statsfmProfile?.displayName || ""} fallback={<User size={16} />} />
          </div>
          <div className="profile-meta">
            <div className="profile-meta__name">{statsfmProfile?.displayName || linkedHandle || "Link stats.fm"}</div>
            <div className="profile-meta__sub">{statsfmCurrent ? `Playing: ${statsfmCurrent.title}` : statsfmProfile ? `@${statsfmProfile.customId}` : "Connect handle"}</div>
          </div>
        </button>
      </div>
    </aside>
  );
});
