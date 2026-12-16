import { useRef, useState } from "react";
import { PanResponder, Pressable, View } from "react-native";
import { T } from "@/components/chrome";
import type { FoldState } from "@/components/FoldGlyph";
import { ShapeAvatar, shapeFor } from "@/components/ShapeAvatar";
import { formatWhen } from "@/lib/derive";
import { colors, type } from "@/theme/presenceTokens";

const ACTION = 88;

export function AssistantRow({
  name,
  preview,
  when,
  pinned,
  unread,
  index,
  state = "ready",
  onPress,
  onPin,
  onDelete,
}: {
  name: string;
  preview: string;
  when: string;
  pinned: boolean;
  unread: boolean;
  index: number;
  state?: FoldState;
  onPress: () => void;
  onPin: () => void;
  onDelete: () => void;
}) {
  const openWidth = ACTION * 2;
  const [offset, setOffset] = useState(0);
  const offsetRef = useRef(0);
  const origin = useRef(0);
  const dragged = useRef(false);

  function moveTo(value: number) {
    const next = Math.max(-openWidth, Math.min(0, value));
    offsetRef.current = next;
    setOffset(next);
  }

  const pan = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (_event, gesture) => Math.abs(gesture.dx) > 12 && Math.abs(gesture.dx) > Math.abs(gesture.dy) + 4,
      onPanResponderGrant: () => {
        dragged.current = false;
        origin.current = offsetRef.current;
      },
      onPanResponderMove: (_event, gesture) => {
        if (Math.abs(gesture.dx) > 8) dragged.current = true;
        moveTo(origin.current + gesture.dx);
      },
      onPanResponderRelease: (_event, gesture) => {
        const next = origin.current + gesture.dx;
        const stayOpen = next < -openWidth / 2 || gesture.vx < -0.35;
        moveTo(stayOpen ? -openWidth : 0);
      },
      onPanResponderTerminate: () => {
        moveTo(offsetRef.current < -openWidth / 2 ? -openWidth : 0);
      },
    }),
  ).current;

  return (
    <View style={{ overflow: "hidden" }}>
      <View style={{ position: "absolute", right: 0, top: 0, bottom: 0, width: openWidth, flexDirection: "row" }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={pinned ? `Unpin ${name}` : `Pin ${name}`}
          onPress={() => {
            moveTo(0);
            onPin();
          }}
          style={{ width: ACTION, backgroundColor: colors.blueButton, alignItems: "center", justifyContent: "center" }}
        >
          <T style={[type.metaLabel, { color: colors.white, fontWeight: "700" }]}>{pinned ? "Unpin" : "Pin"}</T>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Delete ${name}`}
          onPress={() => {
            moveTo(0);
            onDelete();
          }}
          style={{ width: ACTION, backgroundColor: "#9F2D2D", alignItems: "center", justifyContent: "center" }}
        >
          <T style={[type.metaLabel, { color: colors.white, fontWeight: "700" }]}>Delete</T>
        </Pressable>
      </View>
      <View {...pan.panHandlers} style={{ transform: [{ translateX: offset }], backgroundColor: colors.bg }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={name}
          onPress={() => {
            if (dragged.current) {
              dragged.current = false;
              return;
            }
            if (offsetRef.current < -8) {
              moveTo(0);
              return;
            }
            onPress();
          }}
          style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 14, paddingHorizontal: 8, backgroundColor: colors.bg }}
        >
          <ShapeAvatar name={name} shape={shapeFor(index)} size={46} state={state} />
          <View style={{ flex: 1, gap: 2 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <T style={[type.rowTitle, { color: colors.fg, flexShrink: 1 }]} numberOfLines={1}>{name}</T>
              {pinned ? <T style={[type.timestamp, { color: colors.blueButton }]}>Pinned</T> : null}
            </View>
            <T style={[type.cardSubcopy, { color: colors.muted }]} numberOfLines={1}>{preview}</T>
          </View>
          <View style={{ alignItems: "flex-end", gap: 6 }}>
            {when ? <T style={[type.timestamp, { color: colors.dim }]}>{formatWhen(when)}</T> : null}
            {unread ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.blueButton }} /> : null}
          </View>
        </Pressable>
        <View style={{ marginLeft:66, marginRight:8, height:1, backgroundColor:colors.line }} accessibilityElementsHidden />
      </View>
    </View>
  );
}
