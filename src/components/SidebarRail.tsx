import { memo } from "react";
import {
  Activity,
  Compass,
  Link2,
  ListMusic,
  ListOrdered,
  Palette,
  Settings,
  Sliders,
  User,
} from "lucide-react";
import { StatsFmProfile, Track } from "../api/bridge";
import { ArtworkImg } from "./ArtworkImg";

export type NavSection =
  | "discover"
  | "statsfm"
  | "accounts"
  | "playlists"
  | "queue"
  | "equalizer"
  | "themes"
  | "settings";

interface SidebarRailProps {
  active: NavSection;
  onSelect: (section: NavSection) => void;
  queueCount: number;
  favoritesCount: number;
  linkedAccountsCount: number;
  statsfmProfile: StatsFmProfile | null;
  statsfmCurrent: Track | null;
  linkedHandle: string;
  proxyBase: string;
}

export const SidebarRail = memo(function SidebarRail({
  active,
  onSelect,
  queueCount,
  favoritesCount,
  linkedAccountsCount,
  statsfmProfile,
  statsfmCurrent,
  linkedHandle,
  proxyBase: _proxyBase,
}: SidebarRailProps) {
  const items: Array<{ id: NavSection; label: string; icon: typeof Compass; badge?: number }> = [
    { id: "discover", label: "Discover", icon: Compass },
    { id: "statsfm", label: "stats.fm", icon: Activity },
    { id: "accounts", label: "Sources & Links", icon: Link2, badge: linkedAccountsCount || undefined },
    { id: "playlists", label: "Playlists", icon: ListMusic, badge: favoritesCount || undefined },
    { id: "queue", label: "Up Next & Lyrics", icon: ListOrdered, badge: queueCount || undefined },
    { id: "equalizer", label: "Equalizer", icon: Sliders },
    { id: "themes", label: "Themes & Shaders", icon: Palette },
    { id: "settings", label: "Settings", icon: Settings },
  ];

  return (
    <aside className="glass-panel sidebar-rail" aria-label="Primary navigation">
      <nav className="nav-stack">
        {items.map((item) => {
          const Icon = item.icon;
          const isActive = active === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelect(item.id)}
              className={`nav-item ${isActive ? "nav-item--active" : ""}`}
              aria-current={isActive ? "page" : undefined}
            >
              <Icon size={18} strokeWidth={2.1} />
              <span className="nav-label">{item.label}</span>
              {typeof item.badge === "number" && item.badge > 0 && (
                <span className="nav-badge">{item.badge}</span>
              )}
            </button>
          );
        })}
      </nav>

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
            fallback={<User size={18} />}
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
                : "Tap to connect handle"}
          </div>
        </div>
      </button>
    </aside>
  );
});
