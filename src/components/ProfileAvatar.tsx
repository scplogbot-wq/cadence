import { memo, useState } from "react";
import { UserProfile } from "../api/bridge";
import { getAvatarGradientCss, getProfileInitials } from "../utils/profile";

interface ProfileAvatarProps {
  profile: UserProfile;
  username?: string | null;
  size?: "sm" | "md" | "lg" | "xl";
  className?: string;
}

export const ProfileAvatar = memo(function ProfileAvatar({
  profile,
  username,
  size = "md",
  className = "",
}: ProfileAvatarProps) {
  const [failedImgSrc, setFailedImgSrc] = useState<string | null>(null);
  const initials = getProfileInitials(profile.displayName, username);
  const gradientCss = getAvatarGradientCss(profile.avatarGradient);
  const showImage = profile.avatarMode === "image" && Boolean(profile.avatarImage) && failedImgSrc !== profile.avatarImage;
  const showEmoji = profile.avatarMode === "emoji" && Boolean(profile.avatarEmoji);
  const showGradientOnly = profile.avatarMode === "gradient";
  const accentStyle = profile.profileAccent
    ? ({ "--profile-accent": profile.profileAccent } as React.CSSProperties)
    : undefined;

  return (
    <span
      className={`profile-avatar profile-avatar--${size} profile-avatar--shape-${profile.avatarShape} profile-avatar--frame-${profile.avatarFrame} ${className}`.trim()}
      style={accentStyle}
      aria-hidden="true"
    >
      <span className="profile-avatar__inner" style={{ background: gradientCss }}>
        {showImage ? (
          <img
            src={profile.avatarImage}
            alt=""
            className="profile-avatar__img"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => setFailedImgSrc(profile.avatarImage)}
          />
        ) : showEmoji ? (
          <span className="profile-avatar__emoji">{profile.avatarEmoji}</span>
        ) : showGradientOnly ? (
          <span className="profile-avatar__sheen" />
        ) : (
          <span className="profile-avatar__initials">{initials}</span>
        )}
      </span>
    </span>
  );
});
