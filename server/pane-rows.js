// Every screen reader (state-detector, dialog, cursor-state, codex-state, pi)
// clips each captured row to MAX_ROW characters before matching. A tmux
// capture-pane -p (no -J) row is at most the pane's width in cells, so real rows
// are a few hundred characters (a 4K screen at a small font is ~600 columns);
// the clip keeps every pattern's worst case on a hostile row (a 5000-digit line
// printed by a tool) to a few milliseconds per pass.
export const MAX_ROW = 1000;

export function clipRow(row) {
  const s = String(row ?? "");
  return s.length > MAX_ROW ? s.slice(0, MAX_ROW) : s;
}

export function clipRows(rows) {
  return Array.isArray(rows) ? rows.map(clipRow) : [];
}
