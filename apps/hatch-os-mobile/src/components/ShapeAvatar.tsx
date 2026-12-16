import { View } from "react-native";
import { T } from "@/components/chrome";

import { FoldGlyph, type FoldState } from "./FoldGlyph";
import { colors } from "@/theme/presenceTokens";

const SHAPES = ["squircle", "circle", "hexagon", "rect", "diamond"] as const;
export type AvatarShape = (typeof SHAPES)[number];

export function shapeFor(index: number): AvatarShape {
  return SHAPES[index % SHAPES.length] ?? "squircle";
}

function initialOf(name: string): string {
  const letter = name.trim().charAt(0).toUpperCase();
  return letter || "H";
}

export function HatchSphere({ size = 28, state = "ready" }: { size?: number; state?: FoldState }) {
  return <FoldGlyph size={size} state={state} allowMotion={false} />;
}

export function ShapeAvatar({ name, size = 44, state = "ready" }: { name: string; shape?: AvatarShape; size?: number; state?: FoldState }) {
  const initial = initialOf(name);
  if (name.trim().toLowerCase() === "hatch") return <HatchSphere size={size} state={state} />;
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size*0.24),
        backgroundColor: colors.surfaceButton,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <T style={{ fontSize: Math.max(13, Math.round(size * 0.4)), fontWeight: "600", color: colors.muted }}>{initial}</T>
    </View>
  );
}
