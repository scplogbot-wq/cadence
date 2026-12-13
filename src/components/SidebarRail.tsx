import { memo } from "react";
import {
  Activity,
  Compass,
  Link2,
  ListMusic,
  ListOrdered,
  Palette,
  Puzzle,
  Settings,
  ShieldCheck,
  Sliders,
  User,
} from "lucide-react";
import { AccountStatus, describeAccountSyncState, StatsFmProfile, Track } from "../api/bridge";
import type { RegisteredPluginApp } from "../plugins/PluginHost";
import { ArtworkImg } from "./ArtworkImg";
import { renderPluginAppIcon } from "../plugins/icons";

export type NavSection =
  | "discover"
  | "statsfm"
  | "accounts"
  | "playlists"
  | "queue"
  | "equalizer"
  | "themes"
  | "plugins"
  | "plugin-app"
  | "settings";

interface SidebarRailProps {
  active: NavSection;
  onSelect: (section: NavSection) => void;
  queueCount: number;
  favoritesCount: number;
  linkedAccountsCount: number;
  pluginsCount?: number;
  pluginApps?: RegisteredPluginApp[];
  activePluginAppKey?: string | null;
  onLaunchPluginApp?: (pluginId: string, appId: string) => void;
  statsfmProfile: StatsFmProfile | null;
  statsfmCurrent: Track | null;
  linkedHandle: string;
  proxyBase: string;
  accountStatus: AccountStatus;
  accountSyncing: boolean;
  onOpenAccount: () => void;
}

interface NavGroupItem {
  id: NavSection;
  label: string;
  icon: typeof Compass;
  badge?: number;
}

export const SidebarRail = memo(function SidebarRail({
  active,
  onSelect,
  queueCount,
  favoritesCount,
  linkedAccountsCount,
  pluginsCount = 0,
  pluginApps = [],
  activePluginAppKey = null,
  onLaunchPluginApp,
  statsfmProfile,
  statsfmCurrent,
  linkedHandle,
  proxyBase: _proxyBase,
  accountStatus,
  accountSyncing,
  onOpenAccount,
}: SidebarRailProps) {
  const syncMeta = describeAccountSyncState(accountStatus);
  const accountInitials = (accountStatus.username || "G").slice(0, 2).toUpperCase();

  const navGroups: Array<{ label: string; items: NavGroupItem[] }> = [
    {
      label: "Browse",
      items: [
        { id: "discover", label: "Discover", icon: Compass },
        { id: "playlists", label: "Playlists", icon: ListMusic, badge: favoritesCount || undefined },
        { id: "queue", label: "Up Next & Lyrics", icon: ListOrdered, badge: queueCount || undefined },
      ],
    },
    {
      label: "Library",
      items: [
        { id: "statsfm", label: "stats.fm", icon: Activity },
        { id: "accounts", label: "Sources & Links", icon: Link2, badge: linkedAccountsCount || undefined },
      ],
    },
    {
      label: "Studio",
      items: [
        { id: "equalizer", label: "Equalizer", icon: Sliders },
        { id: "themes", label: "Themes & Shaders", icon: Palette },
        { id: "plugins", label: "Plugins", icon: Puzzle, badge: pluginsCount || undefined },
        { id: "settings", label: "Settings", icon: Settings },
      ],
    },
  ];

  return (
    <aside className="glass-panel sidebar-rail" aria-label="Primary navigation">
      <nav className="nav-stack">
        {navGroups.map((group) => (
          <div key={group.label} className="nav-group">
            <div className="nav-group__label">{group.label}</div>
            {group.items.map((item) => {
              const Icon = item.icon;
              const isActive = active === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelect(item.id)}
                  className={`nav-item ${isActive ? "nav-item--active" : ""}`}
                  aria-current={isActive ? "page" : undefined}
                  aria-label={item.label}
                  title={item.label}
                >
                  <Icon size={17} strokeWidth={2.05} />
                  <span className="nav-label">{item.label}</span>
                  {typeof item.badge === "number" && item.badge > 0 && (
                    <span className="nav-badge">{item.badge}</span>
                  )}
                </button>
              );
            })}
          </div>
        ))}

        {pluginApps.length > 0 && onLaunchPluginApp && (
          <div className="nav-group sidebar-plugin-apps" aria-label="Installed Plugin Apps">
            <div className="nav-group__label">Apps</div>
            {pluginApps.map((app) => {
              const key = `${app.pluginId}:${app.id}`;
              const isActive = active === "plugin-app" && activePluginAppKey === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => onLaunchPluginApp(app.pluginId, app.id)}
                  className={`nav-item ${isActive ? "nav-item--active" : ""}`}
                  aria-current={isActive ? "page" : undefined}
                  aria-label={app.title}
                  title={app.title}
                >
                  {renderPluginAppIcon(app.icon, 17)}
                  <span className="nav-label">{app.title}</span>
                </button>
              );
            })}
          </div>
        )}
      </nav>

      <div className="sidebar-footer">
        <button
          type="button"
          className={`sidebar-account-pill sidebar-account-pill--${syncMeta.tone}`}
          onClick={onOpenAccount}
          title={
            accountStatus.signedIn
              ? `Cadence Account @${accountStatus.username} (${syncMeta.label})`
              : "Guest Mode · Optional encrypted account sync"
          }
          aria-label={
            accountStatus.signedIn
              ? `Manage Cadence account ${accountStatus.username}`
              : "Sign in or create encrypted Cadence account"
          }
        >
          <span className="sidebar-account-avatar" aria-hidden="true">
            {accountStatus.signedIn ? accountInitials : <ShieldCheck size={15} strokeWidth={2.1} />}
            <span
              className={`account-status-dot account-status-dot--${syncMeta.tone} ${accountSyncing ? "account-status-dot--pulse" : ""}`}
            />
          </span>
          <div className="profile-meta">
            <div className="profile-meta__name">
              {accountStatus.signedIn ? `@${accountStatus.username}` : "Guest Mode"}
            </div>
            <div className="profile-meta__sub">
              {accountSyncing ? "Syncing vault…" : syncMeta.shortLabel}
            </div>
          </div>
        </button>

        <button
          type="button"
          className="sidebar-profile"
          onClick={() => onSelect("statsfm")}
          title={linkedHandle ? `stats.fm linked: ${linkedHandle}` : "Link your stats.fm account"}
        >
          <div className="avatar-squircle">
            <ArtworkImg
              rawUrl={statsfmProfile?.image}
              size="thumb"
              alt={statsfmProfile?.displayName || ""}
              fallback={<User size={16} />}
            />
          </div>
          <div className="profile-meta">
            <div className="profile-meta__name">
              {statsfmProfile?.displayName || (linkedHandle ? linkedHandle : "Link stats.fm")}
            </div>
            <div className="profile-meta__sub">
              {statsfmCurrent
                ? `Playing: ${statsfmCurrent.title}`
                : statsfmProfile
                  ? `@${statsfmProfile.customId}`
                  : "Connect handle"}
            </div>
          </div>
        </button>
      </div>
    </aside>
  );
});
