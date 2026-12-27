// claude's composer (its ❯ input box), found by structure: a ❯ row at column 0
// with a rule row right above it (or two rows up, the row between the short
// rest of that rule wrapped), the box's continuation rows
// (indented two spaces, or blank) under it, a rule row closing the box, and the
// footer rows below that rule down to the last drawn row — claude's own rows
// (mode line, statusline, task rows — any text), never an editor's chrome
// (below). claude draws the box
// only while no dialog is up — a dialog replaces it — so with the box on
// screen, nothing inside it (the draft the operator typed, a message Hadron
// just pasted) or in its footer (the permission-mode line says "shift+tab", a
// statusline says what the operator configured) is a dialog: detectState's verdict and the card skip those rows (the
// keystroke gate's parse guard reads them — state-detector.js claudeDialogHold).
import { HUD_RE } from "./dialog.js";

// A rule row: a pure run of ─, or one carrying a label ("──── name ────"; a named session's top
// border ends " name ─", one dash after the label).
const RULE_RE = /^(?:─{8,}|─{2,} \S.* ─+)$/;
// Rows under the box's closing rule are claude's footer — the mode line, task
// rows and the operator's own statusline, which may say anything ("● Opus ·
// Enter to select a task", "ctrl+g to edit", a lone "~"). They are never read
// for a dialog's hints or options; they disqualify the box only when they are
// an editor's chrome beyond doubt, which means the "box" above is text in an
// editor's buffer and no composer is drawn:
// - a nano key row: two or more key tokens ("^G Help  ^O Write Out", "M-U Undo  M-E Redo");
// - a vi mode row that is the whole row ("-- INSERT --", ruler allowed) or vi's
//   file message as the whole row ('"name" 12L, 340B');
// - a row naming claude's prompt-editor file (claude-prompt-<id>.md);
// - two or more "~" rows in a row (vi's filler).
const NANO_KEY_RE = /(?:^|\s)(?:\^[A-Z@\[\\\]^_]|M-[A-Za-z0-9])\s+[A-Za-z]/g;
const VI_ROW_RE = /^(?:-- [A-Z][A-Z ]* --(?:\s+\d+,\d+(?:-\d+)?\s+(?:All|Top|Bot|\d+%))?|"[^"]+" (?:\[New\] )?\d+L, \d+B(?: written)?)$/;
const PROMPT_FILE_RE = /claude-prompt-[a-f0-9-]+\.md/;
const chromeRow = (l) => {
  const t = (l || "").trim();
  return (t.match(NANO_KEY_RE) || []).length >= 2 || VI_ROW_RE.test(t) || PROMPT_FILE_RE.test(t);
};
export const editorChromeRows = (rows) => rows.some((l, k) => chromeRow(l) || ((l || "").trim() === "~" && (rows[k + 1] || "").trim() === "~"));
// A dialog's hint row: a row that begins with one of the hints claude draws
// under a dialog's options, or carries one after a "·" — read with the row
// under it joined, since a narrow pane wraps the hint row at any word ("Esc to"
// / "cancel"). The keystroke gate reads it only inside the box (options with a
// blank row between them read as a draft — the "box" may be a dialog's frame)
// or, with no rule pair on screen at all, in the bottom rows
// (state-detector.js claudeDialogHold) — never in the footer.
const HINT_PHRASE = "(?:Esc to cancel|Enter to (?:select|confirm)|Tab to amend|↑\\/↓ to navigate|Use arrow keys to navigate)";
const HINT_ROW_RE = new RegExp(`^${HINT_PHRASE}|· ${HINT_PHRASE}`);
const HINT_HEAD_RE = new RegExp(`^${HINT_PHRASE}`);
export const dialogHintRows = (rows) => rows.some((l, k) => {
  if (HUD_RE.test(l || "")) return false;
  const t = (l || "").trim(), next = (rows[k + 1] || "").trim();
  return HINT_ROW_RE.test(t) || (!!t && !!next && HINT_HEAD_RE.test(`${t} ${next}`));
});
const PROMPT_RE = /^❯(?: |\u00a0|$)/;
const FOOTER_MAX = 14;   // footer rows under the box's bottom rule
const BOX_MAX = 60;      // rows inside the box (a long draft)

export const isRule = (l) => RULE_RE.test((l || "").trim());
// Two separate rule rows on screen (rows of one wrapped border count once).
export const hasRulePair = (lines) => { let n = 0; lines.forEach((l, k) => { if (isRule(l) && !isRule(lines[k - 1])) n++; }); return n >= 2; };

// Numbered rows of a list: [{ i, n, marked }] for rows "  k. …" / "❯ k. …".
const NUM_ROW_RE = /^\s*(❯\s*)?(\d+)\.\s+\S/;
const numRows = (rows) => rows.flatMap((l, i) => { const m = (l || "").match(NUM_ROW_RE); return m ? [{ i, n: Number(m[2]), marked: !!m[1] }] : []; });
// A picker claude draws under the box ("❯ /model"): a run of two or more
// consecutively numbered rows, one of them marked ❯ — a structure, not a
// phrase; a statusline does not draw a selected numbered list.
export const footerPicker = (rows) => {
  const r = numRows(rows);
  for (let a = 0; a < r.length; a++) {
    let z = a;
    while (z + 1 < r.length && r[z + 1].n === r[z].n + 1) z++;
    if (z > a && r.slice(a, z + 1).some((x) => x.marked)) return true;
    a = z;
  }
  return false;
};

// { top, prompt, bottom, end } — row indexes of the top rule, the ❯ row, the
// bottom rule and one past the last drawn row — or null when the screen shows
// no composer.
export function findComposer(lines) {
  let end = lines.length;
  while (end > 0 && !(lines[end - 1] || "").trim()) end--;
  for (let b = end - 1; b >= Math.max(1, end - 1 - FOOTER_MAX); b--) {
    if (!isRule(lines[b])) continue;
    if (editorChromeRows(lines.slice(b + 1, end))) return null;
    for (let p = b - 1; p >= Math.max(0, b - BOX_MAX); p--) {
      const l = lines[p] || "";
      if (PROMPT_RE.test(l)) {
        // the upper rule right above the ❯ row, or two rows up when the row
        // between is the short rest of that rule wrapped (a border wider than
        // the pane) — any other row there is inside something else's frame
        const top = isRule(lines[p - 1]) ? p - 1 : isRule(lines[p - 2]) && /^─+$/.test(lines[p - 1] || "") ? p - 2 : -1;
        // a frame whose top rule closes a box with a ❯ row of its own (a
        // picker claude draws between rules under "❯ /model"): the box above
        // is the composer, this one is what it opened. The shared border may
        // have wrapped into several rule rows: all of them are skipped.
        let k = top - 1;
        while (k >= 0 && isRule(lines[k])) k--;
        if (top >= 0 && k >= 1 && PROMPT_RE.test(lines[k] || "") && (isRule(lines[k - 1]) || (isRule(lines[k - 2]) && /^─+$/.test(lines[k - 1] || "")))) break;
        // a numbered list on the ❯ row ("❯ 1.", two or more items numbered on)
        // whose next number is the first row under the closing rule: one list
        // cut by a rule of its own — AskUserQuestion draws one above "N. Chat
        // about this" — a dialog's frame, no composer
        if (top >= 0 && /^❯\s*1\.\s/.test(l)) {
          const inBox = numRows(lines.slice(p, b));
          const seq = inBox.length >= 2 && inBox.every((x, k) => x.n === k + 1);
          const firstFoot = lines.slice(b + 1, end).find((x) => (x || "").trim());
          const m = (firstFoot || "").match(/^\s+(\d+)\.\s+\S/);
          if (seq && m && Number(m[1]) === inBox.length + 1) return null;
        }
        if (top >= 0) return { top, prompt: p, bottom: b, end };
        break;
      }
      if (l.trim() && !l.startsWith("  ")) break; // not a continuation row
    }
  }
  return null;
}

// The dialog on screen as the card shows it — detectState's verdict, defined
// beside it (server/state-detector.js) and re-exported here for the routes.
export { liveDialog } from "./state-detector.js";
