import { memo } from "react";
import {
  Activity,
  Compass,
  Grid2x2,
  Link2,
  ListMusic,
  ListOrdered,
  Palette,
  Settings,
  Sliders,
  X,
} from "lucide-react";
import type { NavSection } from "./SidebarRail";
import { CADENCE_CHANNEL, CADENCE_VERSION } from "../utils/platform";

interface MobileNavBarProps {
  active: NavSection;
  moreOpen: boolean;
  onSelect: (section: NavSection) => void;
  onToggleMore: () => void;
  onCloseMore: () => void;
  queueCount: number;
  favoritesCount: number;
  linkedAccountsCount: number;
}

const SECONDARY_SECTIONS: ReadonlySet<NavSection> = new Set([
  "statsfm",
  "accounts",
  "themes",
  "settings",
]);

export const MobileNavBar = memo(function MobileNavBar({
  active,
  moreOpen,
  onSelect,
  onToggleMore,
  onCloseMore,
  queueCount,
  favoritesCount,
  linkedAccountsCount,
}: MobileNavBarProps) {
  const isMoreActive = moreOpen || SECONDARY_SECTIONS.has(active);

  const pick = (section: NavSection) => {
    onSelect(section);
    onCloseMore();
  };

  return (
    <>
      {moreOpen && (
        <div
          className="mobile-more-backdrop"
          role="dialog"
          aria-label="More sections"
          onClick={onCloseMore}
        >
          <div
            className="glass-panel glass-panel--solid mobile-more-sheet"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mobile-more-sheet__head">
              <div className="mobile-more-sheet__brand">
                <span>Cadence</span>
                <span className="beta-badge">{CADENCE_CHANNEL}</span>
                <span className="mono-num mobile-more-sheet__ver">v{CADENCE_VERSION}</span>
              </div>
              <button
                type="button"
                className="icon-circle"
                onClick={onCloseMore}
                aria-label="Close menu"
              >
                <X size={18} />
              </button>
            </div>

            <div className="mobile-more-grid">
              <button
                type="button"
                className={`mobile-more-tile ${active === "statsfm" ? "mobile-more-tile--active" : ""}`}
                onClick={() => pick("statsfm")}
              >
                <Activity size={20} />
                <span>stats.fm</span>
              </button>
              <button
                type="button"
                className={`mobile-more-tile ${active === "accounts" ? "mobile-more-tile--active" : ""}`}
                onClick={() => pick("accounts")}
              >
                <Link2 size={20} />
                <span>Sources{linkedAccountsCount > 0 ? ` (${linkedAccountsCount})` : ""}</span>
              </button>
              <button
                type="button"
                className={`mobile-more-tile ${active === "themes" ? "mobile-more-tile--active" : ""}`}
                onClick={() => pick("themes")}
              >
                <Palette size={20} />
                <span>Themes &amp; Shaders</span>
              </button>
              <button
                type="button"
                className={`mobile-more-tile ${active === "settings" ? "mobile-more-tile--active" : ""}`}
                onClick={() => pick("settings")}
              >
                <Settings size={20} />
                <span>Settings</span>
              </button>
            </div>
          </div>
        </div>
      )}

      <nav className="glass-panel mobile-nav-bar" aria-label="Mobile navigation">
        <button
          type="button"
          className={`mobile-nav-item ${active === "discover" && !moreOpen ? "mobile-nav-item--active" : ""}`}
          onClick={() => pick("discover")}
          aria-current={active === "discover" ? "page" : undefined}
        >
          <Compass size={20} strokeWidth={2.1} />
          <span>Discover</span>
        </button>

        <button
          type="button"
          className={`mobile-nav-item ${active === "playlists" && !moreOpen ? "mobile-nav-item--active" : ""}`}
          onClick={() => pick("playlists")}
          aria-current={active === "playlists" ? "page" : undefined}
        >
          <span className="mobile-nav-icon-wrap">
            <ListMusic size={20} strokeWidth={2.1} />
            {favoritesCount > 0 && <span className="mobile-nav-dot" />}
          </span>
          <span>Library</span>
        </button>

        <button
          type="button"
          className={`mobile-nav-item ${active === "queue" && !moreOpen ? "mobile-nav-item--active" : ""}`}
          onClick={() => pick("queue")}
          aria-current={active === "queue" ? "page" : undefined}
        >
          <span className="mobile-nav-icon-wrap">
            <ListOrdered size={20} strokeWidth={2.1} />
            {queueCount > 0 && <span className="mobile-nav-badge">{Math.min(queueCount, 99)}</span>}
          </span>
          <span>Queue</span>
        </button>

        <button
          type="button"
          className={`mobile-nav-item ${active === "equalizer" && !moreOpen ? "mobile-nav-item--active" : ""}`}
          onClick={() => pick("equalizer")}
          aria-current={active === "equalizer" ? "page" : undefined}
        >
          <Sliders size={20} strokeWidth={2.1} />
          <span>EQ</span>
        </button>

        <button
          type="button"
          className={`mobile-nav-item ${isMoreActive ? "mobile-nav-item--active" : ""}`}
          onClick={onToggleMore}
          aria-expanded={moreOpen}
        >
          <Grid2x2 size={20} strokeWidth={2.1} />
          <span>More</span>
        </button>
      </nav>
    </>
  );
});
