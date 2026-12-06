import type { Agent } from "@/api/types";

/** Pins, hides, and renames live on the phone so a relaunch does not forget them. */
export interface AgentPrefs {
  pinned: string[];
  unpinned: string[];
  hidden: string[];
  names: Record<string, string>;
}

export const EMPTY_AGENT_PREFS: AgentPrefs = { pinned: [], unpinned: [], hidden: [], names: {} };

export function parseAgentPrefs(raw: string | null): AgentPrefs {
  if (!raw) return { ...EMPTY_AGENT_PREFS, names: {} };
  try {
    const data = JSON.parse(raw) as Partial<AgentPrefs>;
    const names = data.names && typeof data.names === "object" ? data.names : {};
    return {
      pinned: Array.isArray(data.pinned) ? data.pinned.filter((id) => typeof id === "string") : [],
      unpinned: Array.isArray(data.unpinned) ? data.unpinned.filter((id) => typeof id === "string") : [],
      hidden: Array.isArray(data.hidden) ? data.hidden.filter((id) => typeof id === "string") : [],
      names: Object.fromEntries(Object.entries(names).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
    };
  } catch {
    return { ...EMPTY_AGENT_PREFS, names: {} };
  }
}

export function parseAgentCache(raw: string | null): Agent[] {
  if (!raw) return [];
  try {
    const data = JSON.parse(raw) as Agent[];
    if (!Array.isArray(data)) return [];
    return data.filter((agent) => agent && typeof agent.id === "string" && typeof agent.name === "string");
  } catch {
    return [];
  }
}

export function presentAgents(agents: Agent[], prefs: AgentPrefs): Agent[] {
  const pinned = new Set(prefs.pinned);
  const unpinned = new Set(prefs.unpinned);
  return agents.map((agent) => {
    const name = prefs.names[agent.id]?.trim() || agent.name;
    const pin = pinned.has(agent.id) ? true : unpinned.has(agent.id) ? false : Boolean(agent.pinned);
    return { ...agent, name, pinned: pin };
  });
}

export function withPin(prefs: AgentPrefs, id: string, pinned: boolean): AgentPrefs {
  const keep = (list: string[]) => list.filter((item) => item !== id);
  return {
    ...prefs,
    pinned: pinned ? [...keep(prefs.pinned), id] : keep(prefs.pinned),
    unpinned: pinned ? keep(prefs.unpinned) : [...keep(prefs.unpinned), id],
  };
}

export function withHidden(prefs: AgentPrefs, id: string, hidden: boolean): AgentPrefs {
  const rest = prefs.hidden.filter((item) => item !== id);
  return { ...prefs, hidden: hidden ? [...rest, id] : rest };
}

export function withName(prefs: AgentPrefs, id: string, name: string): AgentPrefs {
  return { ...prefs, names: { ...prefs.names, [id]: name.trim() } };
}
