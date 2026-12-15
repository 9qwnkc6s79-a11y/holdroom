/** Deliberately accepts decimal arithmetic only, never code or identifiers. */
export function calculate(expression: unknown): number | undefined {
  if (typeof expression !== "string" || expression.length > 200 || !/^[\d.()+*/\s-]+$/.test(expression)) return;
  const tokens = expression.match(/\d+(?:\.\d*)?|\.\d+|[()+*/-]/g) || [];
  let pos = 0;
  const atom = (): number => {
    const token = tokens[pos++];
    if (token === "+") return atom();
    if (token === "-") return -atom();
    if (token === "(") {
      const value = sum();
      return tokens[pos++] === ")" ? value : NaN;
    }
    return token !== undefined && /^[\d.]/.test(token) ? Number(token) : NaN;
  };
  const product = (): number => {
    let value = atom();
    while (tokens[pos] === "*" || tokens[pos] === "/") {
      const op = tokens[pos++];
      const right = atom();
      value = op === "*" ? value * right : value / right;
    }
    return value;
  };
  const sum = (): number => {
    let value = product();
    while (tokens[pos] === "+" || tokens[pos] === "-") {
      const op = tokens[pos++];
      const right = product();
      value = op === "+" ? value + right : value - right;
    }
    return value;
  };
  const result = sum();
  if (pos === tokens.length && Number.isFinite(result)) return Number(result.toPrecision(14));
}

export function isCalculatorRequest(query: string): boolean {
  return /\d/.test(query) && (/\b(?:arithmetic|calculate|calculation|compute|break[- ]?even|profit or loss|percentage)\b/i.test(query) ||
    /^\s*[\d.()+*/\s-]+\s*\??\s*$/.test(query));
}


/** The model selects the formula, but cannot rewrite a computed numeric result. */
export function renderCalculatorResults(calls: { expression?: unknown; label?: unknown }[]): string | undefined {
  const lines: string[] = [];
  let failed = 0;
  for (const call of calls.slice(0, 3)) {
    const value = calculate(call.expression);
    if (value === undefined || typeof call.expression !== "string") { failed += 1; continue; }
    const expression = call.expression.trim().replace(/\s+/g, " ");
    // A label is a short description, not a second source of numbers.
    const label = typeof call.label === "string" && /^[\p{L} ._-]{1,60}$/u.test(call.label.trim()) ? call.label.trim() : "";
    const formatted = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 14 }).format(value);
    lines.push("- " + (label ? label + ": " : "") + "`" + expression + "` = **" + formatted + "**");
  }
  if (!lines.length) return undefined;
  return [lines.length === 1 ? "Calculation:" : "Calculations:", ...lines, ...(failed ? ["I couldn't verify one of the requested calculations."] : [])].join("\n");
}
