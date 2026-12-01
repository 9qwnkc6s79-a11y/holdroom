import { View } from "react-native";
import { T } from "@/components/chrome";

const TINTS = [
  { bg: "#E3F3F2", fg: "#0B6E6D" },
  { bg: "#FBF0E1", fg: "#8F520C" },
  { bg: "#FBE7EE", fg: "#B4365E" },
  { bg: "#EEEAFC", fg: "#5B47C8" },
  { bg: "#E6F0FA", fg: "#22609A" },
  { bg: "#E5F2E9", fg: "#2B6B41" },
  { bg: "#ECECF2", fg: "#4A4A58" },
];

const SHAPES = ["squircle", "circle", "hexagon", "rect", "diamond"] as const;
export type AvatarShape = (typeof SHAPES)[number];

export function shapeFor(index: number): AvatarShape {
  return SHAPES[index % SHAPES.length] ?? "squircle";
}

function initialOf(name: string): string {
  const letter = name.trim().charAt(0).toUpperCase();
  return letter || "H";
}

export function HatchSphere({ size = 28 }: { size?: number }) {
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: "#6C6CE0",
      }}
    />
  );
}

export function ShapeAvatar({ name, size = 44 }: { name: string; shape?: AvatarShape; size?: number }) {
  const initial = initialOf(name);
  if (name.trim().toLowerCase() === "hatch") return <HatchSphere size={size} />;
  const tint = TINTS[initial.charCodeAt(0) % TINTS.length] || TINTS[0];
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: tint.bg,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <T style={{ fontSize: Math.max(13, Math.round(size * 0.4)), fontWeight: "600", color: tint.fg }}>{initial}</T>
    </View>
  );
}
