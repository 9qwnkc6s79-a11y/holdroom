import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, ChatThread } from "../api/types.ts";
import { activityLine, assistantListPhase, assistantRows, composeDictation, composerControls, greeting, hostLine, isWaitStatus, jpegName, newChatAgents, normalizeInvite, startersForAgent, tasksFromThreads } from "./derive.ts";

const legal: Agent = {
  id: "legal",
  name: "Legal",
  title: "Counsel",
  description: "Contracts.",
  departmentId: "legal",
  writeDepartmentId: "legal",
};

test("greeting follows the local hour", () => {
  assert.equal(greeting(8), "Good morning");
  assert.equal(greeting(12), "Good afternoon");
  assert.equal(greeting(17), "Good evening");
});

test("live dictation replaces partials without dropping what was already typed", () => {
  assert.equal(composeDictation("", "hello"), "hello");
  assert.equal(composeDictation("", "hello there"), "hello there");
  assert.equal(composeDictation("Draft the note", "about the lease"), "Draft the note about the lease");
  assert.equal(composeDictation("Draft the note", ""), "Draft the note");
});

test("photos are renamed to jpeg and warmup copy is not a reply", () => {
  assert.equal(jpegName("IMG_2067.HEIC"), "IMG_2067.jpg");
  assert.equal(jpegName("scan.png"), "scan.jpg");
  assert.equal(isWaitStatus("Warming up your firm’s host. The first reply can take a few minutes."), true);
  assert.equal(isWaitStatus("Thinking…"), true);
  assert.equal(isWaitStatus("The dossier is ready."), false);
});

test("invite codes keep their dash and case is folded", () => {
  assert.equal(normalizeInvite("  hatch-beta "), "HATCH-BETA");
});

test("urgent work sorts ahead of other threads", () => {
  const threads: ChatThread[] = [
    {
      id: "later",
      title: "Notes",
      departmentId: "legal",
      agentId: "legal",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
      messages: [{ id: "m1", role: "assistant", text: "Ready when you are.", done: true }],
    },
    {
      id: "now",
      title: "Draft",
      departmentId: "legal",
      agentId: "legal",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      messages: [
        {
          id: "m2",
          role: "assistant",
          text: "This waits for you.",
          done: true,
          approval: {
            id: "a1",
            tool: "email_send",
            title: "Send an email",
            summary: "Nothing is sent until you approve.",
            inputs: [],
            status: "pending",
          },
        },
      ],
    },
  ];
  const tasks = tasksFromThreads(threads, [legal]);
  assert.equal(tasks[0]?.id, "now");
  assert.equal(tasks[0]?.urgent, true);
  assert.match(tasks[0]?.meta || "", /Legal · Needs your approval/);
  assert.equal(tasks[1]?.urgent, false);
});

test("host line does not surface a vendor name", () => {
  assert.deepEqual(hostLine({ ok: true, label: "https://api.runpod.ai is ready", modelState: "ready" }), {
    detail: "Your firm’s host is ready",
    connected: true,
  });
  assert.equal(hostLine(null).connected, false);
});

test("activityLine preserves live Gmail/Drive status lines", () => {
  assert.equal(activityLine("Reading Gmail…"), "Reading Gmail…");
  assert.equal(activityLine("Reading Drive…"), "Reading Drive…");
  assert.equal(activityLine("Warming up test server…"), "Warming up your firm’s host. The first reply can take a few minutes.");
});

test("startersForAgent returns 3 non-empty starter prompts", () => {
  const list = startersForAgent({ id: "general" });
  assert.equal(list.length, 3);
  assert.ok(list.every((item) => item.length > 5));
});

test("activityLine falls back to tool details when note is generic", () => {
  assert.equal(activityLine("Running…", [{ detail: "Gmail: Boundaries Little Elm" }]), "Reading Gmail…");
  assert.equal(activityLine("", [{ detail: "Google Drive: Lease.docx" }]), "Reading Drive…");
});

function firmAgent(id: string, name: string, pinned = false): Agent {
  return { id, name, title: name, description: `${name} desk`, departmentId: id, writeDepartmentId: id, pinned };
}

test("Operations stays on the list when only Hatch has a thread", () => {
  const agents = [firmAgent("general", "Hatch", true), firmAgent("operations", "Operations", true), firmAgent("legal", "Legal", true), firmAgent("finance", "Finance")];
  const threads: ChatThread[] = [
    {
      id: "t1",
      title: "Hello",
      departmentId: "enterprise",
      agentId: "general",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      messages: [{ id: "m", role: "user", text: "Hi", done: true }],
    },
  ];
  const rows = assistantRows(agents, threads);
  assert.deepEqual(rows.map((row) => row.id), ["general", "operations", "legal", "finance"]);
});

test("a user pin sorts that assistant first without hiding the others", () => {
  const agents = [firmAgent("general", "Hatch"), firmAgent("operations", "Operations"), firmAgent("finance", "Finance", true)];
  const rows = assistantRows(agents, []);
  assert.equal(rows[0]?.id, "finance");
  assert.equal(rows.length, 3);
  const hidden = assistantRows(agents, [], { hiddenIds: ["operations"] });
  assert.deepEqual(hidden.map((row) => row.id), ["finance", "general"]);
});

test("a failed fetch is loading or the error, never an empty roster", () => {
  assert.equal(assistantListPhase({ hydrated: false, refreshing: false, error: "", count: 0 }), "loading");
  assert.equal(assistantListPhase({ hydrated: true, refreshing: true, error: "", count: 0 }), "loading");
  assert.equal(assistantListPhase({ hydrated: true, refreshing: false, error: "The network dropped.", count: 0 }), "error");
  assert.equal(assistantListPhase({ hydrated: true, refreshing: false, error: "", count: 0 }), "empty");
  assert.equal(assistantListPhase({ hydrated: true, refreshing: false, error: "The network dropped.", count: 4 }), "ready");
});

test("new chat still has Hatch when the assistant list failed", () => {
  const fallback = [firmAgent("general", "Hatch"), firmAgent("operations", "Operations")];
  assert.equal(newChatAgents([], fallback).length, 2);
  assert.equal(newChatAgents([], fallback, ["operations"])[0]?.id, "general");
});

test("typing hides the mic and voice mode and keeps send", () => {
  assert.deepEqual(composerControls("", false), { showMic: true, showVoice: true, showSend: false });
  assert.deepEqual(composerControls("Hello", true), { showMic: false, showVoice: false, showSend: true });
  assert.deepEqual(composerControls("   ", false), { showMic: true, showVoice: true, showSend: false });
});

test("conversation continuation uses the latest populated server thread and preserves an explicitly opened empty thread",async()=>{
  const {latestThread}=await import("./derive.ts");
  const row=(id:string,updatedAt:string,text:string):ChatThread=>({id,agentId:"general",departmentId:"hq-ops",title:id,createdAt:updatedAt,updatedAt,messages:text?[{id:id+"-message",role:"user",text,done:true}]:[]});
  const old=row("earlier","2026-12-15T18:00:00Z","old");
  const remote=row("other-device","2026-12-15T19:00:00Z","new");
  const empty=row("empty","2026-12-15T20:00:00Z","");
  assert.equal(latestThread([empty,old,remote],"general")?.id,"other-device");
  assert.equal(latestThread([empty,old,remote],"general","empty")?.id,"empty");
});
