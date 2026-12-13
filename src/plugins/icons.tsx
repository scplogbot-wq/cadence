import { Bird, Crown, Disc3, Gamepad2, Puzzle, Sparkles, Youtube } from "lucide-react";

export function renderPluginAppIcon(icon: string, size = 16) {
  switch (icon) {
    case "crown":
      return <Crown size={size} strokeWidth={2.1} />;
    case "youtube":
      return <Youtube size={size} strokeWidth={2.1} />;
    case "bird":
      return <Bird size={size} strokeWidth={2.1} />;
    case "disc":
      return <Disc3 size={size} strokeWidth={2.1} />;
    case "gamepad":
      return <Gamepad2 size={size} strokeWidth={2.1} />;
    case "sparkles":
      return <Sparkles size={size} strokeWidth={2.1} />;
    default:
      return <Puzzle size={size} strokeWidth={2.1} />;
  }
}
