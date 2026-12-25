/**
 * Dialog parser for the chat view's permission cards (G4).
 *
 * Claude Code draws its interactive dialogs (tool permission, plan approval,
 * AskUserQuestion, folder trust) as plain text at the bottom of the pane: a
 * body, usually fenced by ╌╌╌ rules, a question, a numbered option list with
 * the selection marked ❯, and a hint line ("Esc to cancel · Tab to amend").
 * parseDialog turns the pane capture into {kind, title, sections, question,
 * options, hints, …} so the card can show the ACTUAL operation and choices —
 * never generic "1 / 2 / Esc" buttons. A pane the parser cannot read gives
 * null and the card hands over to the terminal.
 *
 * `key` is a hash of the dialog's text (the selection marker excluded — it
 * moves): the answer route refuses an answer whose key is not the dialog on
 * screen (the dialog changed, another device answered first, claude moved on)
 * and re-reads the pane under the pane lock before typing. `render` hashes
 * the whole screen, so the same dialog shown again is a new showing.
 *
 * Pure: no tmux, no I/O. Shapes captured from Claude Code 2.1.304 are in
 * test/unit/fixtures/state-detector/blocked-dialog-*.txt.
 */

import { clipRows, MAX_ROW } from "./pane-rows.js";

export const DIALOG_MAX_BODY_LINES = 40;
export const DIALOG_MAX_LINE = 240;
export const DIALOG_MAX_BYTES = 8192;

const NUMBERED_RE = /^(\s*)(❯\s+)?(\d{1,2})\.\s(.*)$/;      // ` ❯ 1. Yes` / `   2. Yes, and …`
const UNNUMBERED_RE = /^(\s*)❯\s+(\S.*)$/;                   // ` ❯ No, exit` (folder trust)
const DASHED_RULE_RE = /^\s*╌{8,}\s*$/;                       // section fence inside a dialog
const SOLID_RULE_RE = /^\s*─{8,}\s*$/;                        // dialog boundary / separator
// Hint rows claude draws under a dialog's options. DIALOG_HINT_SRC is shared
// with server/composer.js; "shift+tab" is the dialog parser's only: claude's
// input-box footer says it too ("shift+tab to cycle"), so it cannot tell a
// dialog from the box there.
export const DIALOG_HINT_SRC = "Esc to cancel|Enter to (?:select|confirm)|Tab to amend|ctrl\\+g|↑\\/↓";
const HINT_RE = new RegExp(`${DIALOG_HINT_SRC}|shift\\+tab`);
// claude's permission-mode line under its input box ("⏵⏵ bypass permissions on
// (shift+tab to cycle)", "⏸ plan mode on (shift+tab to cycle)") names shift+tab
// too; it belongs to the composer and is never a dialog's hint row.
const MODE_LINE_RE = /\(shift\+tab to cycle\)/;
const isHint = (l) => HINT_RE.test(l) && !MODE_LINE_RE.test(l);
// The input box's rules: ─ only, or carrying a label on the top border
// ("──── refactor-auth ────").
function isBoxRule(l) {
  const t = (l ?? "").trim();
  return t.length >= 6 && t.startsWith("──") && t.endsWith("──");
}
// Rows claude draws under its input box: the mode line, the statusline, bash
// mode's "! for bash mode". The task HUD's "↑/↓ to select · Enter to view" row
// sits under them and is no dialog hint.
const BOX_FOOTER_RE = /\(shift\+tab to cycle\)|^\s*(?:⏵⏵|⏸)\s|\bctx \[|\s\|\s|^\s*! for bash mode/;
export const HUD_RE = /^\s*↑\/↓ to select · Enter to view/;
const isRuleLike = (l) => isBoxRule(l) || SOLID_RULE_RE.test(l) || DASHED_RULE_RE.test(l);
const DRAFT_ROWS = 40;
// A row that is claude's hint row rather than draft prose mentioning a key: it
// STARTS with the key ("Esc to cancel · Tab to amend", "Enter to confirm · …").
const HINT_ROW_RE = /^\s*(?:Esc to cancel|Enter to (?:select|confirm)|Tab to amend|ctrl\+g|shift\+tab|↑\/↓)/;
const isHintRow = (l) => HINT_ROW_RE.test(l ?? "") && !MODE_LINE_RE.test(l ?? "");
// Is the option block (rows first..last, continuation rows included) typed into
// claude's input box? Only when the box ENCLOSES it; anything less is the
// dialog — a missed dialog gets a queued message pasted into it, and a click on
// a card over a draft types a digit, Down/Up + Enter or Escape into it.
//   - The composer's row is "❯ " or bash mode's "!" at column 0 directly under a
//     box rule that is no other box's lower rule (a picker under "❯ /x" and its
//     box is a dialog).
//   - A composer row of its OWN above the list (non-option text): the rows up to
//     it hold no rule (a rule there is a dialog's top border), and the box closes
//     under the list — a box rule or claude's footer — with no hint row under
//     that closure. Blank and hint rows inside the enclosure are the draft's:
//     claude does not draw its input box with typed text above a dialog inside
//     the same pair of rules (an assumption from the fixtures, not from a
//     capture).
//   - A list ON the composer row: a numbered one is AskUserQuestion's shape
//     ("❯ 1. Red" at column 0 under its rule) — always the dialog. An unnumbered
//     one is the draft only when the box closes under it over non-blank rows
//     none of which is a hint row (prose naming a key, "and bind ctrl+g", is
//     draft text) and no hint row follows the closure.
// state-detector reads the same verdict through optionBlock, so the card and
// the state agree.
function listInInputBox(lines, first, last, numbered) {
  let c = -1;
  for (let k = first; k >= Math.max(0, first - DRAFT_ROWS); k--) {
    const l = lines[k] ?? "";
    if (k < first && isRuleLike(l)) return false;
    const composer = k === first ? /^❯\s/.test(l) : /^(?:❯\s|!)/.test(l) && !NUMBERED_RE.test(l);
    if (composer && isBoxRule(lines[k - 1])) { c = k; break; }
  }
  if (c < 0) return false;
  for (let k = c - 2; k >= Math.max(0, c - 2 - DRAFT_ROWS); k--) {
    const l = lines[k] ?? "";
    if (!l.trim() || isRuleLike(l)) break;
    if (/^(?:❯\s|!)/.test(l) && !NUMBERED_RE.test(l) && isBoxRule(lines[k - 1])) return false;
  }
  const onComposer = c === first;
  if (onComposer && numbered) return false;
  if (onComposer) for (let j = first; j <= last; j++) if (isHintRow(lines[j]) || (j > first && !(lines[j] ?? "").trim())) return false;
  let b = -1;
  for (let j = last + 1; j < Math.min(lines.length, last + 1 + DRAFT_ROWS); j++) {
    const l = lines[j] ?? "";
    if (isBoxRule(l) || BOX_FOOTER_RE.test(l)) { b = j; break; }
    if (onComposer && (!l.trim() || isHintRow(l))) return false;
    if (isRuleLike(l)) return false;
  }
  if (b < 0) return false;
  for (let j = b + 1; j < Math.min(lines.length, b + 5); j++) if (isHint(lines[j]) && !HUD_RE.test(lines[j])) return false;
  return true;
}
// Where a dialog's body ends going upwards: claude's own transcript bullets.
const TRANSCRIPT_MARK_RE = /^(\s*⎿|[●⏺✻]\s|❯\s(?!\d{1,2}\.\s))/;
const TIP_RE = /^\s*Tip: /;
// An option that opens a text field (or hands the typed text to claude).
// claude greys out an option it cannot take ("Opus 5.5 (disabled)    Update to
// 2.1.280+ …"): its digit is ignored, the dialog stays up.
const DISABLED_RE = /\(disabled\)/i;
const TEXT_OPTION_RE = /tell Claude what|Type something|Chat about this/i;

function hash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, "0");
}
const clip = (s) => (s.length > DIALOG_MAX_LINE ? `${s.slice(0, DIALOG_MAX_LINE - 1)}…` : s);

// Find the option block: the bottom-most run of numbered lines 1..k (or ❯-marked
// unnumbered lines) with their continuation lines. Returns {start, end, options,
// numbered} over indices into `lines`, or null. `gaps`: a single blank row
// between two numbered options does not end the block (the keystroke gate's
// reading — a framed dialog can draw one; the card does not read them).
function findOptions(lines, gaps = false) {
  // bottom-most numbered line
  let last = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 25); i--) {
    if (NUMBERED_RE.test(lines[i])) { last = i; break; }
  }
  if (last >= 0) {
    const rows = []; // {i, n, col, selected, label, detail}
    let i = last;
    let numCol = null;
    let pending = []; // continuation lines read before (= below) their numbered line
    for (; i >= 0; i--) {
      const line = lines[i];
      const m = NUMBERED_RE.exec(line);
      if (m) {
        const col = m[1].length + (m[2] ? m[2].length : 0);
        if (numCol !== null && Math.abs(col - numCol) > 2) break; // a numbered list further up is not this block
        numCol = col;
        rows.unshift({ i, n: Number(m[3]), col, selected: Boolean(m[2]), label: m[4].trim(), detail: pending });
        pending = [];
        if (Number(m[3]) === 1) break;
        continue;
      }
      if (!rows.length) break;
      if (SOLID_RULE_RE.test(line)) { rows[0].sepAbove = true; continue; }
      if (gaps && !line.trim() && !pending.length && i > 0) {
        const up = lines[i - 1] || "";
        if (NUMBERED_RE.test(up) || (up.trim() && up.length - up.trimStart().length > numCol)) continue;
      }         // "────" between option groups
      const indent = line.length - line.trimStart().length;
      if (line.trim() && numCol !== null && indent > numCol) { pending.unshift(line); continue; }
      break;
    }
    if (!rows.length || rows[0].n !== 1) return null;
    for (let k = 1; k < rows.length; k++) if (rows[k].n !== rows[k - 1].n + 1) return null;
    if (!rows.some((r) => r.selected)) return null;
    // continuation lines BELOW the last numbered line (… "from this project")
    let end = rows[rows.length - 1].i;
    for (let j = end + 1; j < lines.length; j++) {
      const l = lines[j];
      const indent = l.length - l.trimStart().length;
      if (l.trim() && indent > numCol) { rows[rows.length - 1].detail.push(l); end = j; } else break; // deeper than the number: still the option
    }
    // An option's label is its own row plus the continuation rows that are the
    // label WRAPPED. Indentation first: a wrapped label continues at the
    // label's own text column (past "N. "); a row at any other indent is a
    // description. A row at that column is a wrap only when the row above
    // reached the pane's edge (it plus the row's first word would not fit the
    // width, read off the dialog's rules — drawn edge to edge — else its
    // longest row). AskUserQuestion draws its description at the same column,
    // so doubt stays with the description: a row that holds a text-option
    // phrase ("Type something", "tell Claude what") by itself is a description,
    // and a phrase counts across the wrap only when it is split by it. A missing
    // text flag costs a click in Primary; a wrong one types text and Enter.
    // parseDialog takes the text / "(esc)" flags from the label alone where an
    // option can carry a description.
    const rules = lines.filter((l) => SOLID_RULE_RE.test(l));
    const width = Math.max(0, ...(rules.length ? rules : lines).map((l) => l.length));
    const labelRows = (r) => {
      const out = [r.label];
      let prev = lines[r.i];
      const textCol = prev.length - r.label.length - (prev.length - prev.trimEnd().length);
      for (const d of r.detail) {
        const t = d.trim(), w = t.split(/\s+/)[0];
        if (d.length - d.trimStart().length !== textCol) break;
        if (prev.length + 1 + w.length <= width - 2) break;
        if (TEXT_OPTION_RE.test(t) || /\(esc\)/.test(t)) break;
        out.push(t); prev = d;
      }
      return out.join(" ");
    };
    const full = (r) => [r.label, ...r.detail.map((d) => d.trim())].join(" ");
    const options = rows.map((r) => ({ n: r.n, label: r.label, selected: r.selected, ...(r.detail.length ? { detail: r.detail.map((d) => d.trim()).join(" ") } : {}), ...(r.sepAbove ? { sepAbove: true } : {}), ...(DISABLED_RE.test(full(r)) ? { disabled: true } : {}) }));
    const flagText = rows.map((r) => ({ label: labelRows(r), full: full(r) }));
    return { start: rows[0].i, end, options, flagText, numbered: true, inBox: listInInputBox(lines, rows[0].i, end, true) };
  }
  // unnumbered: a ❯ line with sibling lines at the same indent as its text
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12); i--) {
    const m = UNNUMBERED_RE.exec(lines[i]);
    if (!m) continue;
    const col = lines[i].indexOf(m[2]);
    const rows = [{ i, label: m[2].trim(), selected: true }];
    // a sibling run stops at any hint-shaped row — claude's mode line included
    // (it names shift+tab), so the composer's footer never joins as an option
    for (let j = i - 1; j >= 0; j--) { const l = lines[j]; if (l.trim() && l.length - l.trimStart().length === col && !UNNUMBERED_RE.test(l) && !HINT_RE.test(l)) rows.unshift({ i: j, label: l.trim(), selected: false }); else break; }
    for (let j = i + 1; j < lines.length; j++) { const l = lines[j]; if (l.trim() && l.length - l.trimStart().length === col && !UNNUMBERED_RE.test(l) && !HINT_RE.test(l)) rows.push({ i: j, label: l.trim(), selected: false }); else break; }
    if (rows.length < 2) return null;
    // a quoted "❯ something" with aligned neighbours is not a dialog: the real
    // list has claude's hint row ("Enter to confirm · Esc to cancel") under it;
    // the first hint-shaped row decides — the composer's mode line is no hint,
    // and a row past it (the task HUD's "↑/↓ to select") is the footer's
    const end = rows[rows.length - 1].i;
    const below = lines.slice(end + 1, end + 5).find((l) => HINT_RE.test(l));
    if (!below || !isHint(below)) return null;
    return { start: rows[0].i, end, options: rows.map((r, idx) => ({ n: idx + 1, label: r.label, selected: r.selected })), numbered: false, inBox: listInInputBox(lines, rows[0].i, end, false) };
  }
  return null;
}

// The bottom option block on the pane — {start, end, numbered, inBox} over row
// indices of rawLines — or null. inBox is listInInputBox's verdict, the one
// parseDialog drops a draft by: state-detector reads a selection row with it.
export function optionBlock(rawLines, opts = {}) {
  if (!Array.isArray(rawLines) || !rawLines.length) return null;
  const lines = clipRows(rawLines).map((l) => l.trimEnd());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  const opt = findOptions(lines, !!opts.draft);
  return opt ? { start: opt.start, end: opt.end, numbered: opt.numbered, inBox: opt.inBox } : null;
}

/**
 * @param {string[]} rawLines  a tmux capture-pane, top to bottom
 * @param {object} [opts]  { draft: true } also reads a list the input box
 *   encloses, and a blank row between two options (the keystroke gates'
 *   parse guard, state-detector.js)
 * @returns {object|null} the dialog, or null when the pane shows no readable one
 */
export function parseDialog(rawLines, opts = {}) {
  if (!Array.isArray(rawLines) || !rawLines.length) return null;
  const lines = clipRows(rawLines).map((l) => l.trimEnd());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  // The rows as captured (unclipped): the dialog's identity (key, render) is
  // its whole text — two dialogs that differ only past a row's MAX_ROW clip,
  // the 240-char line clip or the body's line cap are different dialogs, and
  // the answer route must never type into the other one.
  const full = rawLines.slice(0, lines.length).map((l) => String(l ?? "").trimEnd());
  const opt = findOptions(lines, !!opts.draft);
  if (!opt || (opt.inBox && !opts.draft)) return null;   // a draft the input box encloses is no dialog

  // hints: the few non-empty lines right under the options
  const hints = [];
  for (let j = opt.end + 1; j < lines.length && j <= opt.end + 4; j++) {
    const l = lines[j].trim();
    if (!l) continue;
    if (isHint(l)) hints.push(l);
    else if (!SOLID_RULE_RE.test(l)) break; // text that is not a hint: the options are not the last thing — read no further
  }

  // body: upwards from the options to a transcript bullet; the preamble above
  // the first ──── rule is not the dialog (claude's status lines, a previous
  // turn that had no bullet). A body longer than the cap keeps its LAST lines —
  // the question and the structure around it — and says so.
  let top = opt.start;
  for (let i = opt.start - 1; i >= 0; i--) {
    if (TRANSCRIPT_MARK_RE.test(lines[i])) break;
    top = i;
  }
  let body = lines.slice(top, opt.start);
  const firstRule = body.findIndex((l) => SOLID_RULE_RE.test(l));
  if (firstRule >= 0) body = body.slice(firstRule + 1);
  const bodyFrom = firstRule >= 0 ? top + firstRule + 1 : top;
  body = body.filter((l) => !TIP_RE.test(l));
  while (body.length && !body[0].trim()) body.shift();
  while (body.length && !body[body.length - 1].trim()) body.pop();
  let truncated = false, codeAtStart = false;
  if (body.length > DIALOG_MAX_BODY_LINES) {
    const dropped = body.slice(0, body.length - DIALOG_MAX_BODY_LINES);
    codeAtStart = dropped.filter((l) => DASHED_RULE_RE.test(l)).length % 2 === 1; // cut inside a fence
    body = body.slice(-DIALOG_MAX_BODY_LINES);
    truncated = true;
  }

  // sections: text / code, split on ╌╌╌ fences (odd segments are fenced)
  const sections = [];
  let cur = [], code = codeAtStart;
  const flush = () => {
    let text = cur.join("\n").replace(/^\n+|\n+$/g, "");
    if (code) { // code keeps its own indentation, minus the margin claude draws it with
      const ind = text.split("\n").filter((l) => l.trim()).map((l) => l.match(/^\s*/)[0].length);
      const m = ind.length ? Math.min(...ind) : 0;
      if (m) text = text.split("\n").map((l) => l.slice(m)).join("\n");
      // newer claude draws a long command with a │ border down its left edge
      const lines = text.split("\n");
      if (lines.every((l) => !l.trim() || /^│/.test(l))) text = lines.map((l) => l.replace(/^│ ?/, "")).join("\n");
    }
    if (text.trim()) sections.push({ code, text });
    cur = [];
  };
  for (const l of body) {
    if (DASHED_RULE_RE.test(l)) { flush(); code = !code; continue; }
    if (!code && SOLID_RULE_RE.test(l)) { flush(); continue; }
    // a code row (the command, the diff) goes out whole: a row is at most MAX_ROW
    // chars (clipRows), and the card must show what is being approved
    if (code) { cur.push(l); continue; }
    const raw = l.trim();
    if (raw.length > DIALOG_MAX_LINE) truncated = true;   // the card does not show the whole line
    cur.push(clip(raw));
  }
  flush();
  // a captured row longer than MAX_ROW (clipRows) lost its end before parsing
  if (full.slice(bodyFrom, opt.end + 1).some((l) => l.length > MAX_ROW)) truncated = true;
  const textSecs = sections.filter((s) => !s.code);
  const title = textSecs.length ? textSecs[0].text.split("\n")[0] : "";
  const lastText = textSecs.length ? textSecs[textSecs.length - 1].text.split("\n").filter(Boolean) : [];
  let question = lastText.length ? lastText[lastText.length - 1] : "";
  if (!/\?$|proceed|allow/i.test(question) || (question === title && textSecs.length === 1 && lastText.length === 1)) question = "";

  const bodyText = sections.map((s) => s.text).join("\n");
  const hintText = hints.join(" · ");
  // the rows under the options as one text: a hint row wrapped at a narrow
  // pane ("Esc to" / "cancel") still names its keys
  const hintFlat = lines.slice(opt.end + 1, opt.end + 6).map((l) => l.trim()).filter(Boolean).join(" ");
  let kind;
  if (/written up a plan|Here is Claude's plan|Ready to code\?/.test(bodyText)) kind = "plan";
  else if (!opt.numbered) kind = "select";
  else if (/↑\/↓/.test(hintText) || /^[☐☑]/.test(title)) kind = "question";
  else if (/^Do you want to|Allow or deny|wants to/i.test(question) || /Tab to amend/.test(hintText) || opt.options.some((o) => /^Yes\b/.test(o.label)) && opt.options.some((o) => /^No\b/.test(o.label))) kind = "permission";
  else kind = "select";

  // the "(esc)" cancel flag: from the label with its wrapped rows; in a
  // question (AskUserQuestion — the rows under an option are its description)
  // from the label alone, in any other dialog from every row of the option
  // (claude draws no description there). A wrong one only offers Cancel, which
  // sends Escape — claude's cancel in every dialog.
  const describes = kind === "question" || /↑\/↓/.test(hintFlat);
  const flagOf = (k) => (opt.flagText ? (describes ? opt.flagText[k].label : opt.flagText[k].full) : "");
  // the text flag: a numbered option's first label row alone — a phrase
  // wrapped onto the next row is no text field (a click in Primary), never a
  // description joined into one; an unnumbered list (folder trust, selects)
  // opens no text field
  const options = opt.options.map((o) => (opt.numbered && TEXT_OPTION_RE.test(o.label) ? { ...o, text: true } : o));
  const dialog = {
    kind, title, question, sections, options, hints,
    numbered: opt.numbered,
    cancel: /Esc to cancel/.test(hintText) || /Esc to cancel/.test(hintFlat) || opt.options.some((o, k) => /\(esc\)/.test(flagOf(k))),
    amend: /Tab to amend/.test(hintText) || /Tab to amend/.test(hintFlat),
    ...(truncated ? { truncated: true } : {}),
  };
  // size cap: drop sections from the top until the wire form fits
  while (JSON.stringify(dialog).length > DIALOG_MAX_BYTES && dialog.sections.length > 1) { dialog.sections.shift(); dialog.truncated = true; }
  if (JSON.stringify(dialog).length > DIALOG_MAX_BYTES && dialog.sections.length) { const s = dialog.sections[0]; s.text = `${s.text.slice(0, 2000)}…`; dialog.truncated = true; }
  // the selection marker is no part of it (it moves): ❯ becomes the blank it covers
  const identity = full.slice(bodyFrom, opt.end + 1).filter((l) => !TIP_RE.test(l)).map((l) => l.replace(/^(\s*)❯(?=\s)/, "$1 "));
  dialog.key = hash([bodyText, ...options.map((o) => `${o.n}:${o.label}:${o.detail || ""}`), hintText, ...identity].join("\n"));
  // `render` is the whole screen: the same dialog drawn again (a retried tool,
  // the ❯ moved) keeps its key and changes its render — the detector uses it
  // to tell "still the showing that was answered" from "shown again"
  dialog.render = hash(full.join("\n"));
  return dialog;
}
