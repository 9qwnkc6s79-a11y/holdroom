import { useEffect, useMemo, useState } from "react";
import { Modal, Pressable, ScrollView, TextInput, View } from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { AssistantRow } from "@/components/AssistantRow";
import { EmptyNote, Screen, T } from "@/components/chrome";
import { IconClose, IconPlus, IconSearch } from "@/components/icons";
import { PressableScale } from "@/components/PressableScale";
import { ShapeAvatar, shapeFor } from "@/components/ShapeAvatar";
import { BUILTIN_AGENTS } from "@/lib/builtins";
import { agentLabel, assistantListPhase, assistantRows, initials, newChatAgents, oneParam, threadUnread } from "@/lib/derive";
import { hapticLight, hapticSelection } from "@/lib/haptics";
import { loadSeen, markSeen } from "@/lib/seen";
import { useHatch } from "@/state/hatch";
import { useSession } from "@/state/session";
import { colors, type } from "@/theme/presenceTokens";

export default function BotsScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ q?: string }>();
  const { session } = useSession();
  const { agents, threads, turns, startThread, hostError, refreshing, agentsHydrated, hiddenIds, setAgentPinned, hideAgent, unhideAgent } = useHatch();
  const [query, setQuery] = useState(oneParam(params.q) || "");
  useEffect(() => {
    const initial = oneParam(params.q);
    if (initial) setQuery(initial);
  }, [params.q]);
  const [seen, setSeen] = useState<Set<string>>(new Set());
  const [creating, setCreating] = useState(false);
  const [appsOpen, setAppsOpen] = useState(false);
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const [notice, setNotice] = useState("");
  const phases = useMemo(() => Object.fromEntries(Object.entries(turns).map(([id, turn]) => [id, turn.phase])), [turns]);
  const visibleAgents = useMemo(() => agents.filter((agent) => !hiddenIds.includes(agent.id)), [agents, hiddenIds]);
  const rows = useMemo(() => assistantRows(visibleAgents, threads, { query }), [query, threads, visibleAgents]);
  const phase = assistantListPhase({ hydrated: agentsHydrated, refreshing, error: hostError, count: visibleAgents.length });
  const listPhase = phase === "ready" && query.trim() && rows.length === 0 ? "nomatch" : phase;
  const sheetAgents = newChatAgents(visibleAgents, agents.length ? agents : BUILTIN_AGENTS, hiddenIds);
  const hiddenAgents = agents.filter((agent) => hiddenIds.includes(agent.id));
  const who = session?.testerLabel || session?.deviceName || "You";

  useEffect(() => {
    void loadSeen().then(setSeen);
  }, []);

  async function openChat(agentId: string, threadId?: string) {
    void hapticSelection();
    if (threadId) setSeen(await markSeen(threadId));
    const thread = threadId ? `?thread=${encodeURIComponent(threadId)}` : "";
    router.push(`/chat/${agentId}${thread}`);
  }

  async function fresh(agentId: string) {
    setCreating(false);
    try {
      const id = await startThread(agentId);
      await openChat(agentId, id || undefined);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not start a chat.");
    }
  }

  async function remove(id: string, name: string) {
    try {
      const mode = await hideAgent(id);
      setNotice(mode === "hidden" ? `${name} is hidden on this phone. Seeded assistants stay on the host.` : `${name} was deleted.`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not delete that assistant.");
    }
  }

  return (
    <Screen bottom={false}>
      <View style={{ paddingHorizontal: 16, paddingTop: 6, flexDirection: "row", alignItems: "center" }}>
        <PressableScale accessibilityRole="button" accessibilityLabel="Profile" onPress={() => router.push("/profile")} style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line, alignItems: "center", justifyContent: "center" }}>
          <T style={[type.metaLabel, { color: colors.fgSecondary }]}>{initials(who)}</T>
        </PressableScale>
        <View style={{ flex: 1 }} />
        <PressableScale accessibilityRole="button" accessibilityLabel="New assistant" onPress={() => { void hapticLight(); setCreating(true); }} style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: colors.blueButton, alignItems: "center", justifyContent: "center" }}>
          <IconPlus size={22} color={colors.white} />
        </PressableScale>
      </View>
      <ScrollView contentContainerStyle={{ paddingHorizontal: 8, paddingTop: 8, paddingBottom: 48 }} keyboardShouldPersistTaps="handled">
        <T style={{ fontSize: 32, lineHeight: 36, fontWeight: "600", letterSpacing: -0.6, color: colors.fg, paddingHorizontal: 12, paddingTop: 6 }}>Assistants</T>
        <View style={{ marginTop: 12, marginHorizontal: 8, marginBottom: 8, height: 40, borderRadius: 12, backgroundColor: colors.surfaceButton, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12 }}>
          <IconSearch size={16} color={colors.muted} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Search assistants"
            placeholderTextColor={colors.muted}
            accessibilityLabel="Search assistants"
            style={{ flex: 1, color: colors.fg, fontSize: 16 }}
          />
        </View>
        {hostError && visibleAgents.length ? (
          <View style={{ marginHorizontal: 8, marginBottom: 8 }}>
            <EmptyNote title="Couldn’t refresh" body={hostError} />
          </View>
        ) : null}
        {notice ? <T style={[type.cardSubcopy, { color: colors.fgSecondary, marginHorizontal: 16, marginBottom: 8 }]}>{notice}</T> : null}
        <View style={{ gap: 2 }}>
          {rows.map((row) => {
            const owned = threads.filter((thread) => thread.agentId === row.id && !thread.archived);
            const unread = owned.some((thread) => threadUnread(thread, seen));
            const approval = owned.some(thread=>thread.messages.some(message=>message.approval?.status==="pending"));
            const working = phases[row.id] === "thinking" || phases[row.id] === "listening" || phases[row.id] === "speaking";
            return (
              <AssistantRow
                key={row.id}
                name={row.name}
                preview={working ? "Working…" : approval ? "Needs your approval" : row.preview}
                state={approval ? "approval" : working ? "working" : "ready"}
                when={row.when}
                pinned={row.pinned}
                unread={unread}
                index={row.index}
                onPress={() => void openChat(row.id, row.threadId)}
                onPin={() => void setAgentPinned(row.id, !row.pinned)}
                onDelete={() => void remove(row.id, row.name)}
              />
            );
          })}
          {listPhase === "loading" ? <View accessibilityRole="progressbar" accessibilityLabel="Opening assistants" style={{ gap:16, padding:12 }}>
            {[0,1,2,3].map(i=><View key={i} style={{ flexDirection:"row", gap:12, alignItems:"center" }}>
              <View style={{ width:46, height:46, borderRadius:12, backgroundColor:colors.surfaceButton }} />
              <View style={{ flex:1, gap:8 }}><View style={{ height:9, width:"56%", borderRadius:5, backgroundColor:colors.line }} /><View style={{ height:7, width:"78%", borderRadius:5, backgroundColor:colors.surfaceButton }} /></View>
            </View>)}
            <T style={[type.statusLine,{color:colors.muted}]}>Checking your firm’s host…</T>
          </View> : null}
          {listPhase === "error" ? <EmptyNote title="Couldn’t load assistants" body={hostError} /> : null}
          {listPhase === "empty" ? <EmptyNote title="No bots yet" body="When your firm’s host has assistants, they show up here." /> : null}
          {listPhase === "nomatch" ? <EmptyNote title="No matches" body="Nothing in your assistants matches that search." /> : null}
        </View>
        <PressableScale accessibilityRole="button" accessibilityLabel={`Hidden assistants ${hiddenAgents.length}`} onPress={() => hiddenAgents.length && setHiddenOpen(true)} style={{ alignSelf: "center", marginTop: 18, padding: 8 }}>
          <T style={[type.cardSubcopy, { color: colors.muted, textAlign: "center" }]}>Private to your firm · Hidden assistants ({hiddenAgents.length})</T>
        </PressableScale>
        <PressableScale accessibilityRole="button" accessibilityLabel="Apps, library, and routines" onPress={() => setAppsOpen(true)} style={{ alignSelf: "center", marginTop: 8, padding: 8 }}>
          <T style={[type.metaLabel, { color: colors.muted }]}>Library, routines, and connected apps</T>
        </PressableScale>
      </ScrollView>
      <Modal visible={creating} transparent animationType="slide" onRequestClose={() => setCreating(false)}>
        <View style={{ flex: 1, justifyContent: "flex-end" }}>
          <Pressable accessibilityLabel="Close new chat" onPress={() => setCreating(false)} style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: "rgba(0,0,0,0.45)" }} />
          <View style={{ backgroundColor: colors.surface, borderTopLeftRadius: 20, borderTopRightRadius: 20, paddingBottom: 28, maxHeight: "70%" }}>
            <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 8, paddingTop: 8 }}>
              <PressableScale accessibilityRole="button" accessibilityLabel="Close" onPress={() => setCreating(false)} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
                <IconClose size={18} color={colors.fg} />
              </PressableScale>
              <T style={[type.headerBrand, { color: colors.fg, flex: 1, textAlign: "center" }]}>New chat</T>
              <View style={{ width: 44 }} />
            </View>
            <ScrollView>
              {sheetAgents.map((agent, index) => (
                <PressableScale key={agent.id} accessibilityRole="button" accessibilityLabel={agentLabel(agent)} onPress={() => void fresh(agent.id)} style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 20, paddingVertical: 12 }}>
                  <ShapeAvatar name={agentLabel(agent)} shape={shapeFor(index)} size={40} />
                  <T style={[type.rowTitle, { color: colors.fg }]}>{agentLabel(agent)}</T>
                </PressableScale>
              ))}
            </ScrollView>
          </View>
        </View>
      </Modal>
      <Modal visible={hiddenOpen} transparent animationType="slide" onRequestClose={() => setHiddenOpen(false)}>
        <View style={{ flex: 1, justifyContent: "flex-end" }}>
          <Pressable accessibilityLabel="Close hidden assistants" onPress={() => setHiddenOpen(false)} style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: "rgba(0,0,0,0.45)" }} />
          <View style={{ backgroundColor: colors.surface, borderTopLeftRadius: 20, borderTopRightRadius: 20, paddingBottom: 28 }}>
            <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 8, paddingTop: 8 }}>
              <PressableScale accessibilityRole="button" accessibilityLabel="Close" onPress={() => setHiddenOpen(false)} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
                <IconClose size={18} color={colors.fg} />
              </PressableScale>
              <T style={[type.headerBrand, { color: colors.fg, flex: 1, textAlign: "center" }]}>Hidden</T>
              <View style={{ width: 44 }} />
            </View>
            {hiddenAgents.map((agent) => (
              <PressableScale key={agent.id} accessibilityRole="button" accessibilityLabel={`Show ${agentLabel(agent)}`} onPress={() => void unhideAgent(agent.id)} style={{ paddingHorizontal: 20, paddingVertical: 14 }}>
                <T style={[type.rowTitle, { color: colors.fg }]}>{agentLabel(agent)}</T>
                <T style={[type.cardSubcopy, { color: colors.muted, marginTop: 2 }]}>Show again</T>
              </PressableScale>
            ))}
          </View>
        </View>
      </Modal>
      <Modal visible={appsOpen} transparent animationType="slide" onRequestClose={() => setAppsOpen(false)}>
        <View style={{ flex: 1, justifyContent: "flex-end" }}>
          <Pressable accessibilityLabel="Close apps" onPress={() => setAppsOpen(false)} style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: "rgba(0,0,0,0.45)" }} />
          <View style={{ backgroundColor: colors.surface, borderTopLeftRadius: 20, borderTopRightRadius: 20, paddingBottom: 28 }}>
            <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 8, paddingTop: 8 }}>
              <PressableScale accessibilityRole="button" accessibilityLabel="Close" onPress={() => setAppsOpen(false)} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
                <IconClose size={18} color={colors.fg} />
              </PressableScale>
              <T style={[type.headerBrand, { color: colors.fg, flex: 1, textAlign: "center" }]}>Apps & Library</T>
              <View style={{ width: 44 }} />
            </View>
            <PressableScale accessibilityRole="button" accessibilityLabel="Library" onPress={() => { setAppsOpen(false); router.push("/library"); }} style={{ paddingHorizontal: 20, paddingVertical: 14 }}>
              <T style={[type.rowTitle, { color: colors.fg }]}>Library</T>
              <T style={[type.cardSubcopy, { color: colors.muted, marginTop: 2 }]}>Firm files, approved drafts, and synced apps</T>
            </PressableScale>
            <PressableScale accessibilityRole="button" accessibilityLabel="Routines" onPress={() => { setAppsOpen(false); router.push("/routines"); }} style={{ paddingHorizontal: 20, paddingVertical: 14 }}>
              <T style={[type.rowTitle, { color: colors.fg }]}>Routines</T>
              <T style={[type.cardSubcopy, { color: colors.muted, marginTop: 2 }]}>Scheduled briefs, reminders, and email alerts</T>
            </PressableScale>
            <PressableScale accessibilityRole="button" accessibilityLabel="Connect apps" onPress={() => { setAppsOpen(false); router.push("/plugins"); }} style={{ paddingHorizontal: 20, paddingVertical: 14 }}>
              <T style={[type.rowTitle, { color: colors.fg }]}>Connect apps</T>
              <T style={[type.cardSubcopy, { color: colors.muted, marginTop: 2 }]}>Gmail, Drive, Slack, Notion, and more</T>
            </PressableScale>
            <PressableScale accessibilityRole="button" accessibilityLabel="Model & Ethics" onPress={() => { setAppsOpen(false); router.push("/ethics"); }} style={{ paddingHorizontal: 20, paddingVertical: 14 }}>
              <T style={[type.rowTitle, { color: colors.fg }]}>Model & Ethics</T>
              <T style={[type.cardSubcopy, { color: colors.muted, marginTop: 2 }]}>Charter, tone, and firm model</T>
            </PressableScale>
          </View>
        </View>
      </Modal>
    </Screen>
  );
}
