import { useEffect, useState, type ReactNode } from "react";
import { Modal, Pressable, ScrollView, TextInput, View } from "react-native";
import type { Agent, ChatThread } from "@/api/types";
import { T, uiFont } from "@/components/chrome";
import { IconChevron, IconClose, IconFiles, IconLink, IconPencil, IconPlus, IconSliders, IconTrash } from "@/components/icons";
import { PressableScale } from "@/components/PressableScale";
import { ShapeAvatar } from "@/components/ShapeAvatar";
import { agentLabel, formatWhen } from "@/lib/derive";
import { colors, type } from "@/theme/presenceTokens";

export function AgentProfileSheet({
  visible,
  agent,
  threads,
  activeThreadId,
  onClose,
  onRename,
  onNewChat,
  onOpenThread,
  onDeleteThread,
  onLibrary,
  onConnect,
  onSettings,
}: {
  visible: boolean;
  agent?: Agent;
  threads: ChatThread[];
  activeThreadId?: string;
  onClose: () => void;
  onRename: (name: string) => Promise<string | null>;
  onNewChat: () => void;
  onOpenThread: (id: string) => void;
  onDeleteThread: (id: string) => void;
  onLibrary: () => void;
  onConnect: () => void;
  onSettings: () => void;
}) {
  const name = agent ? agentLabel(agent) : "Hatch";
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!visible) {
      setEditing(false);
      setError("");
    }
  }, [visible]);

  useEffect(() => {
    setDraft(name);
  }, [name]);

  async function save() {
    if (saving) return;
    setSaving(true);
    const message = await onRename(draft);
    setSaving(false);
    if (message) {
      setError(message);
      return;
    }
    setEditing(false);
    setError("");
  }

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={{ flex: 1, justifyContent: "flex-end" }}>
        <Pressable accessibilityLabel="Close assistant profile" onPress={onClose} style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: "rgba(20,20,28,0.4)" }} />
        <View style={{ maxHeight: "88%", backgroundColor: colors.bg, borderTopLeftRadius: 22, borderTopRightRadius: 22, paddingBottom: 28 }}>
          <View style={{ alignItems: "center", paddingTop: 10 }}>
            <View style={{ width: 36, height: 4, borderRadius: 2, backgroundColor: colors.lineStrong }} />
          </View>
          <View style={{ flexDirection: "row", justifyContent: "flex-end", paddingRight: 8 }}>
            <PressableScale accessibilityRole="button" accessibilityLabel="Close" onPress={onClose} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
              <IconClose size={18} color={colors.fg} />
            </PressableScale>
          </View>
          <ScrollView contentContainerStyle={{ paddingBottom: 12 }} keyboardShouldPersistTaps="handled">
            <View style={{ alignItems: "center", paddingHorizontal: 24, paddingTop: 4 }}>
              <ShapeAvatar name={name} size={88} />
              <T style={{ marginTop: 12, fontSize: 28, lineHeight: 32, fontWeight: "700", letterSpacing: -0.6, color: colors.fg, textAlign: "center" }}>{name}</T>
              {agent?.title ? <T style={[type.cardSubcopy, { color: colors.muted, marginTop: 4, textAlign: "center" }]}>{agent.title}</T> : null}
              <PressableScale
                accessibilityRole="button"
                accessibilityLabel={`Edit ${name}`}
                onPress={() => {
                  setDraft(name);
                  setError("");
                  setEditing((open) => !open);
                }}
                style={{ marginTop: 12, paddingHorizontal: 16, paddingVertical: 7, borderRadius: 999, backgroundColor: colors.surfaceButton }}
              >
                <T style={[type.metaLabel, { color: colors.fg, fontWeight: "700" }]}>Edit</T>
              </PressableScale>
              {editing ? (
                <View style={{ alignSelf: "stretch", marginTop: 14, gap: 8 }}>
                  <TextInput
                    value={draft}
                    onChangeText={setDraft}
                    autoFocus
                    maxLength={40}
                    accessibilityLabel="Assistant name"
                    placeholder="Name"
                    placeholderTextColor={colors.muted}
                    style={[uiFont, { borderWidth: 1, borderColor: colors.lineInput, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, color: colors.fg, fontSize: 16, backgroundColor: colors.surface }]}
                  />
                  {error ? <T style={[type.cardSubcopy, { color: colors.amberSoft }]}>{error}</T> : null}
                  <PressableScale accessibilityRole="button" accessibilityLabel="Save name" onPress={() => void save()} style={{ alignSelf: "center", paddingHorizontal: 16, paddingVertical: 8, borderRadius: 999, backgroundColor: colors.blueButton, flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <IconPencil size={14} color={colors.white} />
                    <T style={[type.metaLabel, { color: colors.white, fontWeight: "700" }]}>{saving ? "Saving" : "Save"}</T>
                  </PressableScale>
                </View>
              ) : null}
            </View>

            <Section label="Chat">
              <ProfileRow icon={<IconPlus size={18} color={colors.fgSecondary} />} title="New chat" onPress={onNewChat} />
            </Section>
            {threads.length ? (
              <Section label="Threads">
                {threads.map((item, index) => (
                  <ProfileRow
                    key={item.id}
                    icon={<View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: item.id === activeThreadId ? colors.blueButton : colors.lineStrong }} />}
                    title={item.title || "Conversation"}
                    detail={formatWhen(item.updatedAt)}
                    onPress={() => onOpenThread(item.id)}
                    trailing={
                      <PressableScale accessibilityRole="button" accessibilityLabel={`Delete ${item.title || "thread"}`} onPress={() => onDeleteThread(item.id)} hitSlop={8} style={{ padding: 6 }}>
                        <IconTrash size={16} color={colors.fgSecondary} />
                      </PressableScale>
                    }
                    divider={index > 0}
                  />
                ))}
              </Section>
            ) : null}
            <Section label="Library">
              <ProfileRow icon={<IconFiles size={18} color={colors.fgSecondary} />} title="Library" onPress={onLibrary} />
              <ProfileRow icon={<IconLink size={18} color={colors.fgSecondary} />} title="Connect apps" onPress={onConnect} divider />
            </Section>
            <Section label="Settings">
              <ProfileRow icon={<IconSliders size={18} color={colors.fgSecondary} />} title="Model & Ethics" onPress={onSettings} />
            </Section>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={{ marginTop: 22, paddingHorizontal: 16 }}>
      <T style={{ fontSize: 12, lineHeight: 16, fontWeight: "600", letterSpacing: 0.6, color: colors.muted, marginLeft: 12, marginBottom: 6 }}>{label.toUpperCase()}</T>
      <View style={{ backgroundColor: colors.surface, borderRadius: 14, overflow: "hidden" }}>{children}</View>
    </View>
  );
}

function ProfileRow({
  icon,
  title,
  detail,
  onPress,
  trailing,
  divider,
}: {
  icon: ReactNode;
  title: string;
  detail?: string;
  onPress: () => void;
  trailing?: ReactNode;
  divider?: boolean;
}) {
  return (
    <View style={{ borderTopWidth: divider ? 1 : 0, borderTopColor: colors.line, flexDirection: "row", alignItems: "center", paddingRight: trailing ? 6 : 0 }}>
      <PressableScale accessibilityRole="button" accessibilityLabel={title} onPress={onPress} style={{ flex: 1, minHeight: 52, paddingLeft: 14, paddingRight: 10, flexDirection: "row", alignItems: "center", gap: 12 }}>
        <View style={{ width: 28, alignItems: "center" }}>{icon}</View>
        <T style={{ flex: 1, fontSize: 16, lineHeight: 21, fontWeight: "600", color: colors.fg }} numberOfLines={1}>{title}</T>
        {detail ? <T style={[type.timestamp, { color: colors.fgSecondary }]}>{detail}</T> : null}
        {trailing ? null : <IconChevron size={16} color={colors.fgSecondary} />}
      </PressableScale>
      {trailing}
    </View>
  );
}
