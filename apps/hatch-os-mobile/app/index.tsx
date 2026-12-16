import { useEffect } from "react";
import { View, ActivityIndicator } from "react-native";
import { useRouter } from "expo-router";
import { Screen, T } from "@/components/chrome";
import { useSession } from "@/state/session";
import { colors, type } from "@/theme/presenceTokens";
import { FoldGlyph } from "@/components/FoldGlyph";

export default function SplashScreen() {
  const router = useRouter();
  const { ready, session } = useSession();
  useEffect(() => {
    if (ready) router.replace(session ? "/bots" : "/sign-in");
  }, [ready, router, session]);

  return (
    <Screen>
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 14 }}>
        <FoldGlyph size={52} allowMotion={false} />
        <T style={[type.greeting, { color: colors.fg, fontWeight: "700" }]}>Hatch</T>
        {!ready ? <View accessibilityRole="progressbar" accessibilityLabel="Opening your workspace" style={{ flexDirection:"row", alignItems:"center", gap:8 }}>
          <ActivityIndicator color={colors.blueButton} size="small" />
          <T style={[type.statusLine, { color: colors.muted }]}>Opening your workspace…</T>
        </View> : null}
      </View>
    </Screen>
  );
}
