import type { CSSProperties } from "react";

export type FoldState = "ready" | "working" | "approval";

/** The text beside the presence glyph is authoritative; this is decorative. */
export function FoldGlyph({ state = "ready", size = 28, still = false }: {
  state?: FoldState;
  size?: number;
  still?: boolean;
}) {
  return <span className="fold-glyph" aria-hidden="true" data-fold={state}
    data-still={still ? "" : undefined} style={{ "--fold-size": `${size}px` } as CSSProperties} />;
}
