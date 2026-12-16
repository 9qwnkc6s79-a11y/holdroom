import { FoldGlyph, type FoldState } from "./FoldGlyph";

function isHatch(label: string, icon?: string | null) {
  const name = label.trim().toLowerCase();
  return icon === "brackets" || name === "hatch" || name === "general assistant";
}

export function HatchSphere({ size = 28, state = "ready" }: { size?: number; state?: FoldState }) {
  return <FoldGlyph size={size} state={state} still />;
}

export function AgentAvatar({
  label,
  icon,
  size = 48,
  live = false,
  state = "ready",
}: {
  label: string;
  icon?: string | null;
  size?: number;
  live?: boolean;
  state?: FoldState;
}) {
  if (isHatch(label, icon)) {
    return (
      <span className="blob agent-avatar" style={{ width: size, height: size, background: "transparent" }} aria-hidden="true">
        <HatchSphere size={size} state={state} />
        {live ? <span className="blob-badge" /> : null}
      </span>
    );
  }
  const letter = (label.trim().charAt(0) || "H").toUpperCase();
  return (
    <span
      className="letter-av"
      style={{ width: size, height: size, background: "var(--stone)", color: "var(--muted)", fontSize: Math.max(12, Math.round(size * 0.42)) }}
      aria-hidden="true"
    >
      {letter}
      {live ? <span className="blob-badge" /> : null}
    </span>
  );
}

export function BlobAvatar({
  label,
  icon,
  size = 48,
  badge,
  state = "ready",
}: {
  color?: string;
  size?: number;
  badge?: boolean;
  state?: FoldState;
  label?: string;
  icon?: string | null;
}) {
  return <AgentAvatar label={label || "Hatch"} icon={icon} size={size} live={Boolean(badge)} state={state} />;
}

export function InitialAvatar({ label, size = 36 }: { label: string; size?: number }) {
  const letters = label
    .split(/\s+/)
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
  return (
    <span className="initials" style={{ width: size, height: size, fontSize: Math.round(size * 0.34) }}>
      {letters || "H"}
    </span>
  );
}
