import React, { useEffect, useState } from "react";
import { AccessibilityInfo, AppState, Image, StyleSheet, View } from "react-native";

export type FoldState = "ready" | "working" | "approval";

const SIZE = {
  status: 28,
  avatar: 32,
  largeAvatar: 44,
} as const;
const SOURCE = {
  ready: require("../../assets/fold/fold-ready-96.png"),
  working: require("../../assets/fold/fold-working-96.png"),
  approval: require("../../assets/fold/fold-approval-96.png"),
} as const;
const STRIP = require("../../assets/fold/fold-working-strip.png");
const FRAME_COUNT = 24;
const PERIOD_MS = 2360;

export function FoldGlyph({
  state = "ready",
  placement = "status",
  allowMotion = true,
  size: customSize,
}: { state?: FoldState; placement?: keyof typeof SIZE; allowMotion?: boolean; size?: number }) {
  const size = customSize || SIZE[placement];
  const [reduceMotion, setReduceMotion] = useState(true);
  const [active, setActive] = useState(() => AppState.currentState === "active");
  const [frame, setFrame] = useState(0);
  const [atlasLoaded, setAtlasLoaded] = useState(false);
  const working = state === "working" && allowMotion;

  useEffect(() => {
    if (!working) return;
    let mounted = true;
    setReduceMotion(true);
    let sawChange = false;
    const motion = AccessibilityInfo.addEventListener("reduceMotionChanged", (enabled) => {
      sawChange = true;
      setReduceMotion(enabled);
    });
    void AccessibilityInfo.isReduceMotionEnabled().then((enabled) => {
      if (mounted && !sawChange) setReduceMotion(enabled);
    }).catch(() => {});
    const foreground = AppState.addEventListener("change", (value) => setActive(value === "active"));
    setActive(AppState.currentState === "active");
    return () => {
      mounted = false;
      motion.remove();
      foreground.remove();
    };
  }, [working]);

  useEffect(() => {
    if (!working || reduceMotion || !active || !atlasLoaded) {
      setFrame(0);
      return;
    }
    const start = Date.now();
    const id = setInterval(() => {
      setFrame(Math.floor(((Math.max(0, Date.now() - start) % PERIOD_MS) / PERIOD_MS) * FRAME_COUNT));
    }, PERIOD_MS / FRAME_COUNT);
    return () => clearInterval(id);
  }, [active, atlasLoaded, reduceMotion, working]);

  const showStrip = working && !reduceMotion && active;
  return (
    <View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={[styles.clip, { width: size, height: size }]}
    >
      {!(showStrip && atlasLoaded) && (
        <Image source={SOURCE[state]} fadeDuration={0} style={{ width: size, height: size }} />
      )}
      {showStrip && (
        <Image
          source={STRIP}
          onLoadStart={() => setAtlasLoaded(false)}
          onLoad={() => setAtlasLoaded(true)}
          onError={() => setAtlasLoaded(false)}
          fadeDuration={0}
          resizeMethod="scale"
          resizeMode="stretch"
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            width: size * FRAME_COUNT,
            height: size,
            opacity: atlasLoaded ? 1 : 0,
            transform: [{ translateX: -size * frame }],
          }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({ clip: { overflow: "hidden", flexShrink: 0 } });
