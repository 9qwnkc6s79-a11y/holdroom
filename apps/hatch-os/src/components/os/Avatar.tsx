const TINTS = [
  { bg: "#E3F3F2", fg: "#0B6E6D" },
  { bg: "#FBF0E1", fg: "#8F520C" },
  { bg: "#FBE7EE", fg: "#B4365E" },
  { bg: "#EEEAFC", fg: "#5B47C8" },
  { bg: "#E6F0FA", fg: "#22609A" },
  { bg: "#E5F2E9", fg: "#2B6B41" },
  { bg: "#ECECF2", fg: "#4A4A58" },
];

function isHatch(label: string, icon?: string | null) {
  const name = label.trim().toLowerCase();
  return icon === "brackets" || name === "hatch" || name === "general assistant";
}

export function HatchSphere({ size = 28 }: { size?: number }) {
  return <span className="sphere" style={{ width: size, height: size }} aria-hidden="true" />;
}

export function AgentAvatar({
  label,
  icon,
  size = 48,
  live = false,
}: {
  label: string;
  icon?: string | null;
  size?: number;
  live?: boolean;
}) {
  if (isHatch(label, icon)) {
    return (
      <span className="blob agent-avatar" style={{ width: size, height: size, background: "transparent" }} aria-hidden="true">
        <HatchSphere size={size} />
        {live ? <span className="blob-badge" /> : null}
      </span>
    );
  }
  const letter = (label.trim().charAt(0) || "H").toUpperCase();
  const tint = TINTS[letter.charCodeAt(0) % TINTS.length];
  return (
    <span
      className="letter-av"
      style={{ width: size, height: size, background: tint.bg, color: tint.fg, fontSize: Math.max(12, Math.round(size * 0.42)) }}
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
}: {
  color?: string;
  size?: number;
  badge?: boolean;
  label?: string;
  icon?: string | null;
}) {
  return <AgentAvatar label={label || "Hatch"} icon={icon} size={size} live={Boolean(badge)} />;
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
