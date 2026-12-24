// claude's composer (its ❯ input box), found by structure: a ❯ row at column 0
// with a rule row right above it (within 2 rows), the box's continuation rows
// (indented two spaces, or blank) under it, a rule row closing the box, and the
// footer rows below that rule down to the last drawn row. claude draws the box
// only while no dialog is up — a dialog replaces it — so with the box on
// screen, nothing inside it (the draft the operator typed, a message Hadron
// just pasted) or in its footer (the permission-mode line says "shift+tab")
// is a dialog, and every dialog judgement skips those rows.
import { parseDialog, DIALOG_HINT_SRC, HUD_RE } from "./dialog.js";

// A rule row: a pure run of ─, or one carrying a label ("──── name ────").
const RULE_RE = /^(?:─{8,}|─{2,} \S.* ─{2,})$/;
// Hint rows claude draws under a DIALOG's options (dialog.js's list, without
// "shift+tab", which the box's own footer says): their presence in the
// "footer" means the rows above are a dialog, not the composer. "to navigate"
// also counts here — a select list's "Use arrow keys to navigate" — so a list
// hinted only that way is never taken for the box.
// The task HUD's own row ("↑/↓ to select · Enter to view") is claude's footer
// while a turn runs, never a dialog's hint.
const DIALOG_HINT_RE = new RegExp(`${DIALOG_HINT_SRC}|to navigate`);
const dialogHint = (l) => !HUD_RE.test(l) && DIALOG_HINT_RE.test(l);
const PROMPT_RE = /^❯(?: |\u00a0|$)/;
const FOOTER_MAX = 14;   // footer rows under the box's bottom rule
const BOX_MAX = 60;      // rows inside the box (a long draft)

const isRule = (l) => RULE_RE.test((l || "").trim());

// { top, prompt, bottom, end } — row indexes of the top rule, the ❯ row, the
// bottom rule and one past the last drawn row — or null when the screen shows
// no composer.
export function findComposer(lines) {
  let end = lines.length;
  while (end > 0 && !(lines[end - 1] || "").trim()) end--;
  for (let b = end - 1; b >= Math.max(1, end - 1 - FOOTER_MAX); b--) {
    if (!isRule(lines[b])) continue;
    if (lines.slice(b + 1, end).some((l) => dialogHint(l))) return null;
    for (let p = b - 1; p >= Math.max(0, b - BOX_MAX); p--) {
      const l = lines[p] || "";
      if (PROMPT_RE.test(l)) {
        const top = isRule(lines[p - 1]) ? p - 1 : isRule(lines[p - 2]) ? p - 2 : -1;
        if (top >= 0) return { top, prompt: p, bottom: b, end };
        break;
      }
      if (l.trim() && !l.startsWith("  ")) break; // not a continuation row
    }
  }
  return null;
}

// The dialog on screen, with the composer's rows (and its footer) out of the
// question: null whenever the composer is drawn.
export function liveDialog(lines) {
  return findComposer(lines) ? null : parseDialog(lines);
}
