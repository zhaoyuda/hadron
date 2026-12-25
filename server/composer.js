// claude's composer (its ❯ input box), found by structure: a ❯ row at column 0
// with a rule row right above it (or two rows up, the row between the short
// rest of that rule wrapped), the box's continuation rows
// (indented two spaces, or blank) under it, a rule row closing the box, and the
// footer rows below that rule down to the last drawn row — claude's own rows
// (mode line, statusline, task rows), never an editor's chrome or a row naming
// its prompt-editor file. claude draws the box
// only while no dialog is up — a dialog replaces it — so with the box on
// screen, nothing inside it (the draft the operator typed, a message Hadron
// just pasted) or in its footer (the permission-mode line says "shift+tab")
// is a dialog: detectState's verdict and the card skip those rows (the
// keystroke gate's parse guard reads them — state-detector.js claudeDialogHold).
import { DIALOG_HINT_SRC, HUD_RE } from "./dialog.js";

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
// A task row of the footer ("◯ name … 2/3 agents done") is claude's own row
// too: a task named "investigate ctrl+g" is no hint.
const TASK_ROW_RE = /^\s{0,4}(?:❯\s{1,3})?◯\s+\S/;
const dialogHint = (l) => !HUD_RE.test(l) && !TASK_ROW_RE.test(l) && DIALOG_HINT_RE.test(l);
// Rows claude never draws under its box: an editor's chrome (nano's key rows
// "^G Help  ^O Write Out" / "M-U Undo", vi's "~" filler, "-- INSERT --", its
// '"file" 3L, 40B' message) and any row naming claude's prompt-editor file (an
// editor's title or mode line). One of them under a rule means the "box" above
// is text in an editor's buffer and no composer is drawn. Only editor chrome is
// listed: a statusline under the box may begin with any glyph ("● Opus | main").
const EDITOR_CHROME_RE = /^(?:\^.|M-.) \S|^~$|^-- [A-Z ]+ --|^".*" \d+L, \d+B|claude-prompt-[a-f0-9-]+\.md/;
export const editorChrome = (l) => EDITOR_CHROME_RE.test((l || "").trim());
const foreignFooter = editorChrome;
// A dialog's hint row: a row that begins with one of the hints claude draws
// under a dialog's options, or carries one after a "·" — read with the row
// under it joined, since a narrow pane wraps the hint row at any word ("Esc to"
// / "cancel"). One inside the box or right under it means the "box" may be a
// dialog's frame (options with a blank row between them read as a draft): the
// keystroke gate holds on it (state-detector.js claudeDialogHold).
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

const isRule = (l) => RULE_RE.test((l || "").trim());

// { top, prompt, bottom, end } — row indexes of the top rule, the ❯ row, the
// bottom rule and one past the last drawn row — or null when the screen shows
// no composer.
export function findComposer(lines) {
  let end = lines.length;
  while (end > 0 && !(lines[end - 1] || "").trim()) end--;
  for (let b = end - 1; b >= Math.max(1, end - 1 - FOOTER_MAX); b--) {
    if (!isRule(lines[b])) continue;
    if (lines.slice(b + 1, end).some((l) => dialogHint(l) || foreignFooter(l))) return null;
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
