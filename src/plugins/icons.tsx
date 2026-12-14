import {
  Bird, Crown, Disc3, Gamepad2, Gauge, HardDrive, Layers, Paintbrush,
  Puzzle, Radio, Sliders, Sparkles, Youtube,
} from "lucide-react";

export function renderPluginAppIcon(icon: string, size = 16) {
  switch (icon) {
    case "crown":
      return <Crown size={size} strokeWidth={2.05} />;
    case "youtube":
      return <Youtube size={size} strokeWidth={2.05} />;
    case "bird":
      return <Bird size={size} strokeWidth={2.05} />;
    case "disc":
      return <Disc3 size={size} strokeWidth={2.05} />;
    case "gamepad":
      return <Gamepad2 size={size} strokeWidth={2.05} />;
    case "sparkles":
      return <Sparkles size={size} strokeWidth={2.05} />;
    case "paintbrush":
    case "studio":
      return <Paintbrush size={size} strokeWidth={2.05} />;
    case "gauge":
    case "hifi":
      return <Gauge size={size} strokeWidth={2.05} />;
    case "sliders":
      return <Sliders size={size} strokeWidth={2.05} />;
    case "hard-drive":
      return <HardDrive size={size} strokeWidth={2.05} />;
    case "radio":
      return <Radio size={size} strokeWidth={2.05} />;
    case "layers":
      return <Layers size={size} strokeWidth={2.05} />;
    default:
      return <Puzzle size={size} strokeWidth={2.05} />;
  }
}
