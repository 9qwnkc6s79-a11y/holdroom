import type { Agent } from "@/api/types";

/** The host always has these four. The phone can start a chat with them when the list failed to load. */
export const SEEDED_AGENT_IDS = ["general", "operations", "legal", "finance"] as const;

export function isSeededAgent(id: string): boolean {
  return (SEEDED_AGENT_IDS as readonly string[]).includes(id);
}

export const BUILTIN_AGENTS: Agent[] = [
  {
    id: "general",
    name: "Hatch",
    title: "General assistant",
    description: "Reads the firm file room and asks before anything is sent, changed, or deleted.",
    departmentId: "enterprise",
    writeDepartmentId: "hq-ops",
    icon: "brackets",
    pinned: true,
  },
  {
    id: "operations",
    name: "Operations",
    title: "Operations",
    description: "Day-to-day running of the firm: vendors, checklists, and handoffs between desks.",
    departmentId: "hq-ops",
    writeDepartmentId: "hq-ops",
    icon: "layers",
    pinned: true,
  },
  {
    id: "legal",
    name: "Legal",
    title: "Counsel",
    description: "Contracts and engagement notes. Keeps counsel’s file room separate from the rest of the firm.",
    departmentId: "legal",
    writeDepartmentId: "legal",
    icon: "scale",
    pinned: true,
  },
  {
    id: "finance",
    name: "Finance",
    title: "Finance",
    description: "Close, cash, and the figures partners ask about. Drafts stay in Finance until you approve them.",
    departmentId: "finance",
    writeDepartmentId: "finance",
    icon: "trending-up",
    pinned: false,
  },
];

export function agentOrBuiltin(agents: Agent[], id: string): Agent | undefined {
  return agents.find((agent) => agent.id === id) || BUILTIN_AGENTS.find((agent) => agent.id === id);
}
