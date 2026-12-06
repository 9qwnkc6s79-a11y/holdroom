import { ENTERPRISE, FINANCE, HQ_OPS, LEGAL } from "./departments.ts";

export interface HatchAgent {
  id: string;
  name: string;
  /** Short line under the name in settings. */
  title: string;
  description: string;
  /** Workspace used for reads and thread filing. */
  departmentId: string;
  /** Where drafts land. Enterprise is not a write target. */
  writeDepartmentId: string;
  color: string;
  /** Bot icon id from the role library. Omitted records fall back by role. */
  icon?: string;
  model: string;
  notifications: boolean;
  muted: boolean;
  pinned: boolean;
}

export const AGENT_COLORS = ["#18181B", "#27272A", "#3F3F46", "#52525B", "#1F1F23", "#2A2A2E"] as const;

export const FIRM_MODEL = "Firm model";

export const AGENTS: HatchAgent[] = [
  {
    id: "general",
    name: "Hatch",
    title: "General assistant",
    description: "Reads the firm file room and asks before anything is sent, changed, or deleted.",
    departmentId: ENTERPRISE,
    writeDepartmentId: HQ_OPS,
    color: "#18181B",
    icon: "brackets",
    model: FIRM_MODEL,
    notifications: true,
    muted: false,
    pinned: true,
  },
  {
    id: "operations",
    name: "Operations",
    title: "Operations",
    description: "Day-to-day running of the firm: vendors, checklists, and handoffs between desks.",
    departmentId: HQ_OPS,
    writeDepartmentId: HQ_OPS,
    color: "#27272A",
    icon: "layers",
    model: FIRM_MODEL,
    notifications: true,
    muted: false,
    pinned: true,
  },
  {
    id: "legal",
    name: "Legal",
    title: "Counsel",
    description: "Contracts and engagement notes. Keeps counsel’s file room separate from the rest of the firm.",
    departmentId: LEGAL,
    writeDepartmentId: LEGAL,
    color: "#3F3F46",
    icon: "scale",
    model: FIRM_MODEL,
    notifications: true,
    muted: false,
    pinned: true,
  },
  {
    id: "finance",
    name: "Finance",
    title: "Finance",
    description: "Close, cash, and the figures partners ask about. Drafts stay in Finance until you approve them.",
    departmentId: FINANCE,
    writeDepartmentId: FINANCE,
    color: "#52525B",
    icon: "trending-up",
    model: FIRM_MODEL,
    notifications: true,
    muted: false,
    pinned: false,
  },
];

export function agentById(id?: string | null): HatchAgent {
  return AGENTS.find((agent) => agent.id === id) || AGENTS[0];
}

const SEED_IDS = new Set(AGENTS.map((agent) => agent.id));

/**
 * The four built-in assistants always stay in the list. A saved roster that
 * dropped Operations (or any other seed) gets that seed back. Saved names and
 * pins on a seed win over the defaults. Assistants the firm added stay after
 * the seeds.
 */
export function withSeedAgents(stored: HatchAgent[] | null | undefined): HatchAgent[] {
  const list = Array.isArray(stored) ? stored : [];
  const savedSeeds = new Map<string, HatchAgent>();
  const extras: HatchAgent[] = [];
  for (const agent of list) {
    if (!agent?.id) continue;
    if (SEED_IDS.has(agent.id)) savedSeeds.set(agent.id, agent);
    else extras.push(agent);
  }
  const seeds = AGENTS.map((seed) => {
    const saved = savedSeeds.get(seed.id);
    if (!saved) return { ...seed };
    return {
      ...seed,
      ...saved,
      id: seed.id,
      departmentId: saved.departmentId || seed.departmentId,
      writeDepartmentId: saved.writeDepartmentId || seed.writeDepartmentId,
    };
  });
  return [...seeds, ...extras];
}
