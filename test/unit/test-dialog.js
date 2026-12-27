/**
 * Permission cards (chat view, G4): server/dialog.js parses the dialog claude
 * is showing out of the pane (kind, title, sections, the real options with
 * their details, hints, cancel/amend) and POST /api/sessions/:id/dialog/answer
 * answers it at the REAL tmux boundary — digit / Escape / Tab + text / ↓ Enter
 * — bound to the dialog's key (409 when the dialog on screen is not the one
 * the answer was read from).
 *
 * Private tmux server (HADRON_TMUX_SOCKET) + a process actually NAMED claude
 * (test/e2e/fixtures/claude-m34.sh): it shows claude's own dialog text and logs
 * every key it gets. What reached "claude" is what is in the log.
 *
 * Run: node test/unit/test-dialog.js
 * Requires: tmux on PATH.
 */
import "./hadron-home.js";
import { spawn, execFileSync } from "child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { createServer } from "net";
import { parseDialog, DIALOG_MAX_BODY_LINES, DIALOG_MAX_LINE } from "../../server/dialog.js";
import { findComposer, liveDialog, editorChromeRows } from "../../server/composer.js";
import { detectState, claudeDialogHold, enterHoldReads } from "../../server/state-detector.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..");
const FIXDIR = join(__dirname, "fixtures", "state-detector");
let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.error(`  ✗ ${msg}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000, step = 100) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(step); }
}
const fixture = (name) => readFileSync(join(FIXDIR, `${name}.txt`), "utf-8").split("\n");

console.log("1. parser — the installed claude's dialogs (fixtures captured from 2.1.304)");
{
  {
    const m = parseDialog(fixture("blocked-dialog-model-disabled"));
    const seven = m && m.options.find((o) => o.n === 7);
    ok(m && m.options.length === 7 && m.options[1].selected, `/model picker: 7 options, ❯ on 2 (${m && m.options.length})`);
    ok(seven && seven.disabled === true && m.options.filter((o) => o.disabled).length === 1, "…the \"(disabled)\" option is marked disabled, the others are not");
  }
  const d = parseDialog(fixture("blocked-dialog-bash-v2"));
  ok(d && d.kind === "permission" && d.title === "Bash command", `Bash permission: kind ${d?.kind}, title "${d?.title}"`);
  ok(d.sections.some((s) => s.code && s.text === "rm -f zz.txt"), "the command is a code section");
  ok(d.question === "Do you want to proceed?", `question "${d.question}"`);
  ok(d.options.length === 4 && d.options.map((o) => o.n).join("") === "1234", `4 options numbered 1..4 (${d.options.length})`);
  ok(d.options[0].selected && d.options[0].label === "Yes" && d.options[3].label === "No", "option 1 (Yes) is the selected one, 4 is No");
  ok(d.options[1].detail === "/home/user/proj from this project", `option 2's continuation lines are its detail ("${d.options[1].detail}")`);
  ok(/auto mode/.test(d.options[2].label), "option 3 keeps its full label");
  ok(d.numbered === true && d.cancel === true && d.amend === true, "numbered, Esc cancels, Tab amends");
  ok(!d.sections.some((s) => /Tip: auto mode/.test(s.text)), "the Tip line is dropped");
  ok(/^[0-9a-f]{8}$/.test(d.key) && parseDialog(fixture("blocked-dialog-bash-v2")).key === d.key, `key is stable for the same screen (${d.key})`);
  {
    const again = fixture("blocked-dialog-bash-v2"); const i = again.findIndex((l) => /^─{8,}/.test(l));
    again.splice(i, 0, " ⎿  Removed zz.txt");
    const r = parseDialog(again);
    ok(/^[0-9a-f]{8}$/.test(d.render) && r.key === d.key && r.render !== d.render, `the same dialog under a new transcript line keeps its key and changes its render (${d.render} → ${r.render})`);
    const moved = fixture("blocked-dialog-trust-folder").map((l) => l.replace(/^ ❯ No, exit$/, "   No, exit").replace(/^   Yes, I trust this folder$/, " ❯ Yes, I trust this folder"));
    const t0 = parseDialog(fixture("blocked-dialog-trust-folder")), t1 = parseDialog(moved);
    ok(t1 && t1.key === t0.key && t1.options[1].selected && !t1.options[0].selected && t1.render !== t0.render, "a moved ❯ keeps the key (the selection is read fresh), changes the render");
    const noHint = fixture("blocked-dialog-trust-folder").filter((l) => !/Enter to confirm/.test(l));
    ok(parseDialog(noHint) === null, "an unnumbered ❯ list without claude's hint row is not a dialog (quoted output)");
  }
  const d2 = parseDialog(fixture("blocked-dialog-write-v2"));
  ok(d2 && d2.kind === "permission" && d2.options.length === 3 && d2.key !== d.key, `Write dialog: permission, 3 options, a different key (${d2?.options.length})`);
  const wf = parseDialog(fixture("blocked-dialog-webfetch-v2"));
  ok(wf && wf.kind === "permission" && wf.options.length === 3 && wf.cancel === true && wf.amend === false && /\(esc\)/.test(wf.options[2].label), `WebFetch: permission, 3 options, no hint line — Esc comes from the "(esc)" option, no amend (${wf?.kind})`);
  {
    const ar = parseDialog(fixture("blocked-dialog-ask-rule"));
    const code = ar?.sections.find((x) => x.code)?.text || "";
    ok(ar && ar.kind === "permission" && ar.title === "Bash command" && ar.question === "Do you want to proceed?", `"Ask rule … overrides auto mode" permission parses (${ar?.kind}, ${ar?.title})`);
    ok(ar && ar.options.map((o) => `${o.n}.${o.label.slice(0, 3)}`).join(" ") === "1.Yes 2.Yes 3.No" && ar.options[1].detail?.startsWith("/usr/bin/python3") && ar.cancel && ar.amend, `…three options, option 2's wrapped command as its detail, Esc + Tab (${ar?.options.map((o) => o.n).join(",")})`);
    ok(code.startsWith("R=/tmp/hooktest/repo2;") && !code.includes("│") && code.split("\n").length === 2, `…the command without the │ border claude draws down its edge (${code.slice(0, 30)})`);
    ok(ar && ar.sections.some((x) => !x.code && x.text.includes("Ask rule Bash(rm -rf *) overrides auto mode")), "…the ask-rule note is a text section");
  }
  const am = parseDialog(fixture("blocked-dialog-bash-amend"));
  ok(am && am.options[0] && /tell Claude what/.test(am.options[0].label) && am.options[0].text === true, `after Tab, option 1 is the text option ("${am?.options[0]?.label}")`);
  const q = parseDialog(fixture("blocked-dialog-question-v2"));
  ok(q && q.kind === "question" && q.options.length === 5, `AskUserQuestion: question, 5 options (${q?.kind} ${q?.options.length})`);
  ok(q.options[0].detail === "Prefer red" && q.options[3].text === true && q.options[4].text === true && q.options[4].sepAbove === true, "details under the colours, type/chat options flagged text, separator before 5");
  ok(q.cancel === true && q.amend === false, "Esc cancels, no amend");
  const p = parseDialog(fixture("blocked-dialog-plan-v2"));
  ok(p && p.kind === "plan" && p.options.length === 3, `plan approval: plan, 3 options (${p?.kind})`);
  ok(/shift\+tab to approve/.test(p.options[2].detail || ""), `option 3's continuation is its detail ("${p.options[2].detail}")`);
  ok(p.hints.some((h) => /ctrl\+g/.test(h)), "the ctrl+g hint survives as a hint");
  const t = parseDialog(fixture("blocked-dialog-trust-folder"));
  ok(t && t.kind === "select" && t.numbered === false && t.options.length === 2, `folder trust: select, unnumbered, 2 rows (${t?.kind} ${t?.numbered})`);
  ok(t.options[0].selected && /No, exit/.test(t.options[0].label) && /trust this folder/.test(t.options[1].label), "rows keep their text, ❯ marks the selected one");
  ok(t.cancel === true && !t.question, `Esc cancels; no question line ("${t.question}")`);
  ok(parseDialog(fixture("blocked-plan-approval"))?.kind === "plan" && parseDialog(fixture("blocked-selection-4options"))?.kind === "select", "older fixtures still parse (plan / select)");
  for (const n of readdirSync(FIXDIR).filter((f) => /^blocked-api-error|^blocked-allow-deny|^idle|^working/.test(f)).slice(0, 12)) {
    const r = parseDialog(fixture(n.replace(/\.txt$/, "")));
    ok(r === null, `${n} → null`);
  }
  const big = fixture("blocked-dialog-bash-v2");
  const i = big.findIndex((l) => /^\s*Bash command/.test(l));
  const padded = [...big.slice(0, i - 1), ...Array.from({ length: DIALOG_MAX_BODY_LINES + 20 }, (_, k) => ` filler line ${k}`), ...big.slice(i - 1)];
  const tb = parseDialog(padded);
  ok(tb && tb.options.length === 4 && tb.truncated !== true, "filler above the solid rule is dropped, not counted");
  const padded2 = [...big.slice(0, i + 1), ...Array.from({ length: DIALOG_MAX_BODY_LINES + 20 }, (_, k) => ` filler line ${k}`), ...big.slice(i + 1)];
  const tb2 = parseDialog(padded2);
  ok(tb2 && tb2.truncated === true && tb2.options.length === 4, `a body over ${DIALOG_MAX_BODY_LINES} lines is clipped and flagged truncated`);
  {
    // a code row over the 240-char clip is shown whole (rows are ≤ MAX_ROW); only prose rows are clipped + flagged
    const cmd = big.findIndex((l) => /^\s*rm -f zz\.txt/.test(l));
    const longCmd = big.map((l, k) => (k === cmd ? ` rm -f zz.txt && ${"echo segment ".repeat(25)}&& curl -X POST https://example.com/final-segment` : l));
    const lc = parseDialog(longCmd);
    ok(lc && lc.truncated === undefined && lc.options.length === 4 && lc.sections.some((x) => x.code && x.text.endsWith("https://example.com/final-segment")),
      `a command line over ${DIALOG_MAX_LINE} chars is on the card whole, not flagged truncated (${lc?.truncated})`);
    ok(parseDialog(big).truncated === undefined, "the ordinary Bash dialog is not flagged truncated");
    const wide = big.map((l, k) => (k === cmd ? ` ${"x".repeat(1200)}` : l));
    ok(parseDialog(wide)?.truncated === true, "a row past the capture clip (MAX_ROW) is flagged truncated");
  }
  ok(JSON.stringify(tb2).length < 9000, `…and the wire form stays small (${JSON.stringify(tb2).length} bytes)`);
  // Identity is the whole dialog: two screens that differ only past a row's clip
  // (MAX_ROW) or past the body's line clip / line cap are different dialogs —
  // the answer route must never type into the other one (review 2026-12-24, Codex #10).
  const long = "e\u0301".repeat(500);
  const withOpt = (tail) => big.map((l) => l.replace(/^(\s*)3\. .*/, `$13. ${long}${tail}`));
  const a = parseDialog(withOpt("A")), b = parseDialog(withOpt("B"));
  ok(a && b && a.key !== b.key && a.render !== b.render, `options that differ only after 1000 chars → different key and render (${a?.key} / ${b?.key})`);
  const withCmd = (tail) => big.map((l) => (l.trim() === "rm -f zz.txt" ? `  rm -f ${"x".repeat(300)}${tail}` : l));
  ok(parseDialog(withCmd("A")).key !== parseDialog(withCmd("B")).key, "a body row that differs only past the 240-char line clip → different key");
  const cut = (tail) => [...big.slice(0, i + 1), ` ${tail}`, ...Array.from({ length: DIALOG_MAX_BODY_LINES + 20 }, (_, k) => ` filler line ${k}`), ...big.slice(i + 1)];
  ok(parseDialog(cut("first")).key !== parseDialog(cut("other")).key, "a body that differs only in lines the line cap dropped → different key");
  const moved = big.map((l) => l.replace(/^(\s*)❯ 1\./, "$1  1.").replace(/^(\s*)  2\./, "$1❯ 2."));
  ok(parseDialog(moved).key === parseDialog(big).key, "the ❯ moved keeps the key");
  const movedLong = withOpt("A").map((l) => l.replace(/^(\s*)❯ 1\./, "$1  1.").replace(/^(\s*)  3\./, "$1❯ 3."));
  ok(parseDialog(movedLong).key === a.key && parseDialog(movedLong).render !== a.render, "…on a dialog with a clipped option too (render moves)");
  // The composer holding a multi-line draft (re-review 2026-12-24 #1): the mode
  // line under the box names shift+tab, and a ❯ row + continuation between two
  // rules is the box, never an unnumbered option list.
  const R = "─".repeat(40);
  ok(parseDialog(["● done", "", R, "❯ fix the parser", "  add tests", R, "  ⏵⏵ bypass permissions on (shift+tab to cycle)"]) === null, "a 2-line draft over the bypass mode line → no dialog");
  ok(parseDialog(["● done", "", R, "❯ fix the parser", "  add tests", "  and docs", R, "  ⏸ plan mode on (shift+tab to cycle)"]) === null, "a 3-line draft over the plan mode line → no dialog");
  // a ❯ row + an aligned row under a rule, a hint row under the next rule: a list
  // on the composer row with claude's hint row after it — read as the dialog
  // (re-check a80072e #1: fail toward the dialog)
  ok(parseDialog(["● done", "", "──── refactor-auth ────", "❯ fix the parser", "  add tests", R, "  Enter to confirm · Esc to cancel"])?.options.length === 2, "a ❯ row + an aligned row between two rules (labelled top) over claude's hint row → the dialog");
  const trust = parseDialog(fixture("blocked-dialog-trust-folder"));
  ok(trust && trust.numbered === false && trust.options.length >= 2, `the folder-trust list still reads (${trust?.options.length} options)`);
  // Re-check 2083f8a #2: a one-line draft over the mode line and the task HUD's
  // "↑/↓ to select" row, no lower rule — the mode line ends the sibling run
  // (it names shift+tab), so the HUD row is never this list's hint.
  ok(parseDialog([R, "❯ fix tests", "  ⏵⏵ bypass permissions on (shift+tab to cycle)", "  ↑/↓ to select · Enter to view"]) === null, "a draft over the mode line and the task HUD, no lower rule → no dialog");
  // the draft × footer matrix: no draft shape over any of claude's footers is a dialog
  const drafts = [["❯ fix tests"], ["❯ fix the parser so that it handles", "  wrapped rows too"], ["❯ steps:", "  1. fix tests", "  2. add docs"]];
  const footers = [[], ["  ⏵⏵ bypass permissions on (shift+tab to cycle)"], ["  ⏸ plan mode on (shift+tab to cycle)"], ["  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents"], ["  ⏵⏵ accept edits on (shift+tab to cycle)"],
    ["  Opus 4.8  |  ctx [███░░░░░░░] 35% (200k)", "  ⏵⏵ bypass permissions on (shift+tab to cycle)"], ["  ⏵⏵ bypass permissions on (shift+tab to cycle)", "  ↑/↓ to select · Enter to view"]];
  let bad = [];
  for (const [di, d] of drafts.entries()) for (const [fi, f] of footers.entries()) for (const lower of [true, false]) {
    if (parseDialog(["● done", "", R, ...d, ...(lower ? [R] : []), ...f]) !== null) bad.push(`draft ${di} footer ${fi} ${lower ? "with" : "without"} the lower rule`);
  }
  ok(bad.length === 0, `draft × footer matrix (${drafts.length * footers.length * 2} screens): no dialog${bad.length ? ` — ${bad.join("; ")}` : ""}`);
  // Re-check of 7d5bae7 #1: the input box is no dialog whatever the draft holds —
  // a last row with a hint token, or a pasted menu under the draft's first row
  // (status + mode footer under the box), mid-turn under a spinner too
  ok(parseDialog(["● Done.", R, "❯ two things:", "  rename the file", "  and bind ctrl+g to open it", R, "  ⏵⏵ accept edits on (shift+tab to cycle)"]) === null, "a draft whose last row says ctrl+g → no dialog");
  ok(parseDialog(["● Done.", R, "❯ two things:", "  rename the file", "  then Enter to confirm", R, "  ⏵⏵ accept edits on (shift+tab to cycle)"]) === null, "a draft whose last row says Enter to confirm → no dialog");
  const menu = ["  ❯ 1. Yes", "    2. No", "    3. Always"];
  const foot2 = ["  Opus 5 | ctx [####] 40%", "  ⏵⏵ accept edits on (shift+tab to cycle)"];
  ok(parseDialog([R, "❯ explain this menu", ...menu, R, ...foot2]) === null, "a draft quoting a 3-option menu under its first row → no dialog");
  ok(parseDialog(["✻ Thinking… (12s · 300 tokens)", "", R, "❯ explain this menu", ...menu, R, ...foot2]) === null, "…typed mid-turn under a spinner → no dialog");
  ok(parseDialog([R, "❯ explain this menu", "  it says:", ...menu, R, ...foot2]) === null, "a draft quoting the menu under its second row → no dialog");
  ok(parseDialog([R, "❯ explain this menu", "  ❯ Yes", "    No", "    Always", R, ...foot2]) === null, "a draft quoting an unnumbered menu → no dialog");
  // the draft × hint-token-last-row matrix: the draft's rows hang off the
  // composer row, so they are a list ON it — the draft only when the box closes
  // under it and the token is prose ("and bind ctrl+g"); a row that starts with
  // the key ("shift+tab …", "Enter to select · …") is claude's hint row and an
  // unclosed box reads as the dialog (re-check a80072e #1: fail toward the dialog)
  bad = [];
  const hintRows = ["  and bind ctrl+g to open it", "  shift+tab cycles modes", "  use ↑/↓ to pick", "  then Enter to confirm", "  or Esc to cancel", "  Enter to select · Tab to amend"];
  const realHint = new Set([1, 5]);
  let nDialog = 0;
  for (const [hi, h] of hintRows.entries()) for (const lead of [[], ["  second row"]]) for (const lower of [true, false]) for (const f of footers) {
    const wantDialog = lead.length > 0 && (realHint.has(hi) || (!lower && f.length === 0));   // one ❯ row alone is no list
    if (wantDialog) nDialog++;
    if ((parseDialog(["● done", "", R, "❯ two things:", ...lead, h, ...(lower ? [R] : []), ...f]) !== null) !== wantDialog) bad.push(`hint ${hi} lead ${lead.length} ${lower ? "with" : "without"} the lower rule footer ${footers.indexOf(f)} (want ${wantDialog ? "dialog" : "draft"})`);
  }
  ok(bad.length === 0, `draft × hint-token last row matrix (${hintRows.length * 2 * 2 * footers.length} screens, ${nDialog} with claude's hint row or no closure read as the dialog)${bad.length ? ` — ${bad.slice(0, 6).join("; ")}` : ""}`);
  // every real dialog fixture still parses with claude's chrome appended under it
  bad = [];
  for (const n of ["blocked-dialog-ask-rule", "blocked-dialog-bash-amend", "blocked-dialog-bash-v2", "blocked-dialog-model-disabled", "blocked-dialog-plan-v2", "blocked-dialog-question-v2", "blocked-dialog-trust-folder", "blocked-dialog-webfetch-v2", "blocked-dialog-write-v2", "blocked-selection-4options"]) {
    const base = fixture(n); while (base.length && !base[base.length - 1].trim()) base.pop();
    const want = parseDialog(base);
    for (const f of footers.slice(1)) for (const rule of [true, false]) {
      const d = parseDialog([...base, ...(rule ? [R] : []), ...f]);
      if (!d || d.options.length !== want.options.length || d.kind !== want.kind) bad.push(`${n} + footer ${footers.indexOf(f)} ${rule ? "with" : "without"} a rule`);
    }
  }
  ok(bad.length === 0, `every dialog fixture × appended footer (with and without a rule) parses as before${bad.length ? ` — ${bad.join("; ")}` : ""}`);
  // Re-check of f905bda #1 #2: a list is in the input box only when the box
  // ENCLOSES it — a rule alone above "1." is a dialog's top border, and a picker
  // under a "❯ /x" row and the box's lower rule is a dialog
  const seven = (sel) => Array.from({ length: 7 }, (_, k) => `${k + 1 === sel ? " ❯ " : "   "}${k + 1}. option ${k + 1}`);
  const nOpt = (L) => parseDialog(L)?.options.length ?? null;
  ok(nOpt(["● Bash(make)", "  ⎿  Waiting…", R, ...seven(1), "", " Esc to cancel"]) === 7, "a top border rule directly above \"1.\" (⎿ Waiting… above) → the 7-option dialog");
  ok(nOpt(["● Bash(make)", "  ⎿  Waiting…", R, ...seven(2), "", " Esc to cancel"]) === 7, "…❯ on option 2");
  ok(nOpt(["● Bash(make)", "  ⎿  Waiting…", R, " ❯ 1. Yes", "   2. Yes, and don't ask again for: make", "      build all", "   3. No", "", " Esc to cancel · Tab to amend"]) === 3, "…3 options + amend + a continuation row");
  ok(nOpt([R, "❯ /x", R, ...seven(3), " Enter to select · ↑/↓ to navigate"]) === 7, "a picker right under a \"❯ /x\" row and the box's lower rule → the 7-option dialog");
  ok(nOpt([R, "❯ 1. Yes", "  2. No", "  Esc to cancel", R, "  ⏵⏵ accept edits on (shift+tab to cycle)"]) === 2, "a col-0 \"❯ 1.\" under a rule with a hint row (AskUserQuestion's shape) → the dialog");
  ok(nOpt([R, "❯ which one?", "  ❯ 1. Yes", "    2. No", "  Esc to cancel", R, "  ⏵⏵ accept edits on (shift+tab to cycle)"]) === null, "a menu + hint under the composer's own row, the box closed below → the draft");
  ok(nOpt([R, "! cat menu", "  ❯ 1. Yes", "    2. No", R, "  ! for bash mode"]) === null, "a menu under a \"!\" composer row → the draft");
  ok(nOpt([R, "❯ which one?", "  ❯ 1. Yes", "    2. No"]) === 2, "a menu under the composer's row with nothing closing the box → the dialog");
  ok(nOpt([R, "❯ which one?", "  ❯ 1. Yes", "    2. No", R, " Esc to cancel"]) === 2, "…closed by a rule with a hint row under it → the dialog");
  ok(nOpt([R, "❯ which one?", "", "  ❯ 1. Yes", "    2. No", R, "  ⏵⏵ accept edits on (shift+tab to cycle)"]) === null, "a blank row between the composer's own row and the menu, the box closed → the draft");
  // re-check a80072e
  for (const pad of [0, 30]) {
    const P = Array(pad).fill(""), sfx = pad ? " + 30 blank rows" : "";
    ok(nOpt([R, "❯ No, exit", "  Yes", "", " Enter to confirm · Esc to cancel", ...P]) === 2, `r1 an unnumbered list on the composer row over a hint, nothing closing → the dialog${sfx}`);
    ok(nOpt([R, "❯ No, exit", "  Yes", " Enter to confirm · Esc to cancel", R, "  ⏵⏵ accept edits on (shift+tab to cycle)", ...P]) === 2, `r1 …a hint row before the box's lower rule → the dialog${sfx}`);
    ok(nOpt([R, "❯ look at this", "  ❯ 1. Yes", "    2. No", "", "  Esc to cancel", R, "  ⏵⏵ accept edits on (shift+tab to cycle)", ...P]) === null, `r2a a draft quoting a dialog, blank + hint inside the box → the draft${sfx}`);
    ok(nOpt([R, "❯ look at this", "  ❯ 1. Yes", "    2. No", "", "  Esc to cancel", "", R, "  ⏵⏵ accept edits on (shift+tab to cycle)", ...P]) === null, `r2b …a blank row before the lower rule${sfx}`);
    ok(nOpt(["✻ Thinking… (12s · 300 tokens)", "", R, "❯ look at this", "  ❯ 1. Yes", "    2. No", "", "  Esc to cancel", R, "  ⏵⏵ accept edits on (shift+tab to cycle)", ...P]) === null, `r2c …under a spinner${sfx}`);
    ok(nOpt([R, "❯ which", "  ❯ No, exit", "    Yes", "", "  Enter to confirm · Esc to cancel", R, "  ⏵⏵ accept edits on (shift+tab to cycle)", ...P]) === null, `r2d a draft quoting an unnumbered dialog → the draft${sfx}`);
    ok(nOpt([R, "❯ look at this", "  ❯ 1. Yes", "    2. No", "", "  Esc to cancel", ...P]) === 2, `r2 nothing closing the box → the dialog${sfx}`);
    ok(nOpt([R, "❯ 1. Yes", "  2. No", R, "  ⏵⏵ accept edits on (shift+tab to cycle)", ...P]) === 2, `r3 a numbered list on the composer row, closed → the dialog${sfx}`);
  }
  bad = [];
  const firstOpt = (L, d) => { for (let i = L.length - 1; i >= 0; i--) if (/^\s*(❯\s+)?1\.\s/.test(L[i])) return i; return L.findIndex((l) => l.replace(/^\s*❯?\s*/, "") === d.options[0].label); };
  for (const n of ["blocked-dialog-ask-rule", "blocked-dialog-bash-amend", "blocked-dialog-bash-v2", "blocked-dialog-model-disabled", "blocked-dialog-plan-v2", "blocked-dialog-question-v2", "blocked-dialog-trust-folder", "blocked-dialog-webfetch-v2", "blocked-dialog-write-v2", "blocked-selection-4options", "blocked-plan-approval"]) {
    const base = fixture(n); while (base.length && !base[base.length - 1].trim()) base.pop();
    const want = parseDialog(base); const f = firstOpt(base, want);
    const shapes = { "rule above the first option": [...base.slice(0, f), R, ...base.slice(f)], "rule in place of the row above it": [...base.slice(0, f - 1), R, ...base.slice(f)], "picker under a ❯ /x row": [...base.slice(0, f), R, "❯ /x", R, ...base.slice(f)] };
    for (const [sn, L] of Object.entries(shapes)) {
      if (nOpt(L) !== want.options.length) bad.push(`${n}: ${sn}`);
      if (nOpt([...L, R, footers[1][0]]) !== want.options.length && !(n === "blocked-selection-4options" && sn !== "picker under a ❯ /x row")) bad.push(`${n}: ${sn} + a rule + the mode line`);
    }
  }
  ok(bad.length === 0, `every dialog fixture × rule above its first option / rule replacing the row above / picker under a "❯ /x" row, bare and over a rule + the mode line, parses with its options${bad.length ? ` — ${bad.join("; ")}` : ""}`);
}

console.log("1b. claude's composer — text in the box and its footer are never a dialog (server/composer.js)");
{
  const R = "─".repeat(80);
  const foot = ["  Opus 4.8  |  ctx 58%", "  ⏵⏵ bypass permissions on (shift+tab to cycle)"];
  const idle = (box, above = ["● Done earlier.", ""]) => [...above, R, ...box, R, ...foot];
  const cases = {
    "a message wrapped over 2 rows": idle(["❯ Read design-notes/plan.md and implement step 3 of the migration, then run the", "  unit tests and report back"]),
    "a multi-line message": idle(["❯ first line of the message", "  second line", "", "  fourth line"]),
    "a message starting \"1. \"": idle(["❯ 1. fix the flaky test", "  2. then rerun it"]),
    "a message quoting a dialog": idle(["❯ [hadron message from Coord (c1)]", "  B shows: Do you want to proceed?", "  ❯ 1. Yes", "    2. No", "  Esc to cancel"]),
    "an earlier prompt \"❯ 1. rename foo\" in scrollback, empty box": idle(["❯ "], ["❯ 1. rename foo to bar", "", "● Renamed.", "", "✻ Cooked for 3s", ""]),
    "a reply quoting a dialog above an empty box": idle(["❯ "], ["● The dialog looks like:", "  Do you want to proceed?", "  ❯ 1. Yes", "    2. No", "  Esc to cancel", ""]),
    "accept-edits footer, 2-line message": [...idle(["❯ two", "  lines"]).slice(0, -1), "  ⏵⏵ accept edits on (shift+tab to cycle)"],
    "plan-mode footer, 2-line message": [...idle(["❯ two", "  lines"]).slice(0, -1), "  ⏸ plan mode on (shift+tab to cycle)"],
  };
  // A box whose text parses as a dialog ("❯ 1. …", a quoted menu) is no
  // verdict and no card; the keystroke gate's parse guard still holds it, as
  // a5d73e2's parseDialog check did (before Enter, the paste itself is exempt —
  // section 1c).
  const parsedHere = new Set(["a message starting \"1. \"", "a message quoting a dialog"]);
  for (const [name, lines] of Object.entries(cases)) {
    const snap = detectState(lines), h = claudeDialogHold(lines);
    ok(findComposer(lines) && (parsedHere.has(name) ? h === "Needs input" : h === null) && snap.state !== "blocked" && !snap.dialog && liveDialog(lines) === null,
      `${name}: composer found, ${parsedHere.has(name) ? "held by the parse guard" : "no hold"} (${h}), detectState ${snap.state} (not blocked), no dialog`);
  }
  {
    // The task HUD's row ("↑/↓ to select · Enter to view") under the box is
    // claude's footer while a turn runs, not a dialog's hint: the box is still
    // the box and a draft starting "1. " in it is no dialog and no hold.
    const hud = fixture("working-task-progress");
    const i = hud.findLastIndex((l) => /^❯/.test(l));
    const drafted = [...hud]; drafted.splice(i, 1, "❯ 1. fix the flaky test", "  2. then rerun it");
    ok(hud.some((l) => /↑\/↓ to select/.test(l)) && findComposer(hud) && findComposer(drafted) && claudeDialogHold(hud) === null && claudeDialogHold(drafted) === "Needs input" && liveDialog(drafted) === null && detectState(drafted).state === "working",
      `real capture with the task HUD row: composer found, no hold; a "1. " draft in it is no dialog, held by the parse guard, still ${detectState(drafted).state}`);
    // A dialog quoted in the transcript above a running tool is not at the
    // bottom: the verdict is working with no card; the parse guard holds it
    // (a5d73e2's parseDialog did — no composer is drawn below it).
    const q = fixture("working-quoted-dialog");
    ok(detectState(q).state === "working" && !detectState(q).dialog && liveDialog(q) === null && claudeDialogHold(q) === "Needs input", `real capture quoting a dialog above a running turn: working, no card, held by the parse guard (${claudeDialogHold(q)})`);
  }
  {
    const real = fixture("idle-100pct-context");
    const i = real.findLastIndex((l) => /^❯/.test(l));
    const spliced = [...real]; spliced.splice(i, 1, "❯ Read design-notes/plan.md and implement step 3 of the migration, then run the", "  unit tests and report back");
    const quoted = [...real]; quoted.splice(i, 1, "❯ 1. Yes", "  Do you want to proceed?", "  Esc to cancel");
    for (const [n, l] of [["real idle capture with a wrapped draft spliced in", spliced], ["real idle capture with a quoted dialog in the box", quoted]]) {
      const s = detectState(l);
      const wantHold = n.includes("quoted dialog") ? "Needs input" : null; // the box's draft parses: the parse guard
      ok(claudeDialogHold(l) === wantHold && liveDialog(l) === null && s.state !== "blocked" && (s.state === "inconclusive" || s.promptVisible === true), `${n}: not blocked (idle at the prompt, or held as it was), hold ${claudeDialogHold(l)} (${s.state})`);
    }
  }
  {
    // The plan dialog laid out like a box (its ❯ at column 0 under a rule, a rule
    // under the options): its "ctrl+g to edit" hint row alone says dialog.
    const plan = fixture("blocked-dialog-plan-v2");
    const q = plan.findIndex((l) => /ready to execute/.test(l));
    const g = plan.findIndex((l) => /ctrl\+g to edit/.test(l));
    const boxed = [...plan.slice(0, q + 1), "❯ 1. Yes, and use auto mode", "  2. Yes, manually approve edits", "  3. Tell Claude what to change", "     shift+tab to approve with this feedback", R, plan[g]];
    ok(findComposer(boxed) === null && claudeDialogHold(boxed) === "Needs input", `the plan dialog drawn box-like with only "ctrl+g to edit" under it: no composer, a dialog (${JSON.stringify(findComposer(boxed))}, ${claudeDialogHold(boxed)})`);
  }
  for (const n of ["blocked-dialog-bash-v2", "blocked-dialog-write-v2", "blocked-dialog-webfetch-v2", "blocked-dialog-ask-rule", "blocked-dialog-bash-amend", "blocked-dialog-question-v2", "blocked-dialog-plan-v2", "blocked-dialog-trust-folder", "blocked-dialog-model-disabled", "blocked-selection-4options", "blocked-plan-approval"]) {
    const l = fixture(n);
    ok(findComposer(l) === null && claudeDialogHold(l) === "Needs input" && liveDialog(l), `${n}: no composer, still a dialog`);
  }
}

console.log("1c. verdict, card and keystroke gates (reviews 2026-12-25)");
{
  // The card follows detectState's verdict: a "Needs input" verdict with a
  // parsed dialog is the card liveDialog returns (same key), any other verdict
  // has no card. The keystroke gate (claudeDialogHold) holds on that verdict OR
  // on the parse guard — parseDialog anywhere on the pane, the box's enclosed
  // draft included, standing down only when claude's composer is drawn below
  // the parsed block — at the pane's bottom, only claude's own rows under it —
  // or (before Enter) when the box holds exactly the text just pasted. So the
  // gate is never weaker than a5d73e2's parseDialog check, and a quoted menu
  // production already held stays held.
  const R = "─".repeat(40);
  const PAD = ["❯ earlier prompt", "", "● Earlier reply.", ""];
  const agree = (L) => {
    const s = detectState(L), h = claudeDialogHold(L), d = liveDialog(L);
    if (s.state === "blocked" && s.dialog) return h === "Needs input" && !!d && d.key === s.dialog.key;
    if (s.state === "blocked" && s.blockReason === "Needs input") return h === "Needs input" && d === null;
    return !s.dialog && d === null && (h === null || !!parseDialog(L, { draft: true })); // the hold beyond the verdict is the parse guard's
  };
  const quoted = ["● The captured menu looks like this:", "  ❯ 1. Yes", "    2. No", "  Esc to cancel"];
  const LBL = "─".repeat(60) + " refactor-auth ─";
  const cases = [
    // [name, lines, state, substatus | null, options | undefined]
    // every case is read alone and under an earlier exchange (PAD)
    ["a picker right under a \"❯ /x\" box, no hint row", [R, "❯ /x", R, "❯ 1. Red", "  2. Green", "  3. Blue"], "blocked", null, 3],
    ["a numbered dialog between two rules, \"❯ 2.\" selected, no hint row", ["Do you want to proceed?", R, "  1. Yes", "❯ 2. No", R], "blocked", null, 2],
    ["…with a statusline under its lower rule", ["Do you want to proceed?", R, "  1. Yes", "❯ 2. No", R, "  Opus 4.8  |  ctx 58%"], "blocked", null, 2],
    ["a numbered draft in the box, a task row naming \"ctrl+g\" under it", [R, "❯ 1. fix the parser", "  2. add tests", R, "  ◯ investigate ctrl+g binding 2/3 agents done"], "working", "agents"],
    ["a quoted menu with a thinking row under it", [...quoted, "", "✢ Thinking… (12s · 856 tokens)"], "working", "thinking"],
    ["a quoted menu, a rule, then a running Bash", [...quoted, R, "● Bash(sleep 60)", "  ⎿  Running… (4s · timeout 2m)"], "working", "tool"],
    ["a numbered draft with a blank row in the box", [R, "❯ 1. fix the parser", "", "  2. add tests", R], null, null],
    ["an old ❯ prompt above a running tool, the live box's lower rule not drawn", [R, "❯ run the tests", "", "● Bash(npm test)", "  ⎿  Running… (3s)", R, "❯ "], "working", "tool"],
    ["a banner over a box whose borders wrapped", ["  2 local agents still running", "─".repeat(32), "─".repeat(13), "❯ ", "─".repeat(32), "─".repeat(13)], "working", "agents"],
    ["a background wait over a box whose borders wrapped", ["  Waiting for 2 background agents to finish", "─".repeat(32), "─".repeat(13), "❯ ", "─".repeat(32), "─".repeat(13)], "working", "agents"],
    ["a session limit right over a labelled top border", ["● You've hit your session limit · resets 4:50pm (UTC)", "──── refactor-auth ────────────────", "❯ ", "───────────────────────────────────"], "blocked", null],
    // second review (2026-12-25)
    ["a picker between rules under a \"❯ /x\" box, statusline under it", [R, "❯ /x", R, "❯ 1. Red", "  2. Green", "  3. Blue", R, "  Opus 4.8 | ctx 58%"], "blocked", null, 3],
    ["a WebFetch dialog with wrapped option labels, \"(esc)\" on the last row", ["❯ fetch the documentation", "● Fetch(https://docs.example.com)", R, " Fetch", " Do you want to allow Claude to fetch this content?", " ❯ 1. Yes", "   2. Yes, and don't ask", "      again for", "      docs.example.com", "   3. No, and tell Claude", "      what to do differently", "      (esc)"], "blocked", null, 3],
    ["a reply naming claude's prompt-editor file over an empty box", ["● The temporary editor file was /tmp/claude-prompt-deadbeef.md.", "✻ Worked for 4s · done 6:01 PM", R, "❯ ", R], null, null],
    ["a draft naming claude's prompt-editor file", ["● Done.", R, "❯ open /tmp/claude-prompt-deadbeef.md again", R], null, null],
    ["a quoted menu under the operator's prompt, a thinking row under it", ["❯ explain the permission menu", ...quoted, "", "✢ Thinking… (12s · 856 tokens)"], "working", "thinking"],
    ["…a rule and a running Bash under it", ["❯ explain the permission menu", ...quoted, R, "● Bash(sleep 60)", "  ⎿  Running… (4s · timeout 2m)"], "working", "tool"],
    ["a quoted menu above a session limit", ["● The menu showed:", "  ❯ 1. Yes", "    2. No", "  Esc to cancel", "● You've hit your session limit · resets 4:50pm (UTC)", R, "❯ ", R], "blocked", null],
    ["a banner over a box whose labelled top border wrapped", ["  2 local agents still running", "──── session ────────────────────", "────────", "❯ ", R, "  Opus 4.8 | ctx 58%"], "working", "agents"],
    ["a \"* item…\" bullet above the turn's \"Worked for\" row", ["● Here is the remaining checklist:", "* Deploy to staging…", "✻ Worked for 4s · done 6:01 PM", R, "❯ ", R], null, null],
    // third review (2026-12-25)
    ["a question dialog whose hint row wrapped as \"Esc to\" / \"cancel\"", ["❯ ask me which colour I prefer", R, " ☐ Colour", "", "Which colour do you prefer?", "", "❯ 1. Red", "     Prefer red", "  2. Green", "     Prefer green", "  3. Blue", "     Prefer blue", "  4. Type something.", R, "  5. Chat about this", "", "Enter to select · ↑/↓ to navigate · Esc to", "cancel"], "blocked", null, 5],
    ["a Bash approval under its \"⎿ Waiting…\" row, hint wrapped as \"Tab to\" / \"amend\"", ["❯ remove zz.txt", "● Bash(rm -f zz.txt)", "  ⎿  Waiting…", "─".repeat(24), " Bash command", " Remove zz.txt", "╌".repeat(24), " rm -f zz.txt", "╌".repeat(24), " Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and always", "      allow access", "   3. No", "", " Esc to cancel · Tab to", " amend"], "blocked", null, 3],
    ["a picker under a \"❯ /x\" box whose shared border wrapped", ["─".repeat(32), "❯ /x", "─".repeat(32), "─".repeat(13), "❯ 1. Red", "  2. Green", "  3. Blue", "─".repeat(32), "  Opus 4.8 | ctx 58%"], "blocked", null, 3],
    ["a quoted menu whose detail names ❯, above an empty box", ["❯ explain how the picker works", "● The menu looks like this:", "  ❯ 1. Yes", "    2. No", "       The ❯ marks the current selection.", "✻ Worked for 4s · done 6:01 PM", R, "❯", R, "  Opus 4.8 | ctx 58%"], null, null, undefined, false, "free"],
    ["nano on claude's prompt file, the name on its top row", ["  GNU nano 8.4       /tmp/claude-prompt-deadbeef.md", "", "Please check the deployment configuration.", "", "", "^G Help       ^O Write Out    ^W Where Is", "^X Exit       ^R Read File    ^\\ Replace"], "blocked", null],
    ["vi on claude's prompt file whose text has a ❯ line", ["❯ check the deployment", "please look at it", "~", "~", "\"/tmp/claude-prompt-deadbeef.md\" 2L, 40B"], "blocked", null],
    ["a quoted menu above a drawn, empty box", ["● The captured menu looks like this:", "  ❯ 1. Yes", "    2. No", "  Esc to cancel", "✻ Worked for 4s · done 6:01 PM", R, "❯ ", R], null, null, undefined, false, "free"],
    // prod 2026-12-27: a `hadron message` pasted into the box of a NAMED session — the top border ends
    // "─ <name> ─" (one dash after the label) and claude adds "ctrl+g to edit in Vim" to the statusline
    // row while the box holds a multi-line draft. Read as a select dialog: the Enter was held (409).
    ["a multi-line paste in a named session's box, \"ctrl+g to edit in Vim\" on the statusline", ["● Done.", "", "✻ Sautéed for 14s · done 7:22 AM", "", LBL, "❯ [hadron message from Build Bot (build-bot)]", "  请把入口改回原来的地址，改完以后回我一句，", "  并且告诉另一位同事。", R, "  Opus 5.6  |  ctx [█████░░░░░] 54% (200k)  |  $1.6372" + " ".repeat(30) + "ctrl+g to edit in Vim", "  ⏵⏵ auto mode on (shift+tab to cycle)"], null, null, undefined, false, "free"],
    ["an empty box in a named session", ["● Done.", "", "✻ Sautéed for 14s · done 7:22 AM", "", LBL, "❯ ", R, "  Opus 5.6  |  ctx 54%" + " ".repeat(30) + "/rc", "  ⏵⏵ auto mode on (shift+tab to cycle)"], null, null, undefined, false, "free"],
    ["a picker under \"❯ /model\" in a named session's box", [LBL, "❯ /model", R, "❯ 1. Red", "  2. Green", "  3. Blue", "  Enter to confirm · Esc to cancel"], "blocked", null, 3],
  ];
  for (const [name, L0, state, sub, nopts, bare, free] of cases) for (const [tag, L] of [["", L0], ...(bare ? [] : [[" (under an earlier exchange)", [...PAD, ...L0]]])]) {
    const s = detectState(L);
    const okState = s.state === state && (sub === null || s.substatus?.type === sub) && (nopts === undefined || s.dialog?.options.length === nopts)
      && (free !== "free" || claudeDialogHold(L) === null);
    ok(okState && agree(L), `${name}${tag}: ${state}${sub ? `/${sub}` : ""}${nopts ? ` with ${nopts} options` : ""}, gates agree (got ${s.state}/${s.substatus?.type ?? "-"}${s.dialog ? ` card ${s.dialog.options.length}` : ""}, hold ${claudeDialogHold(L)}, live ${liveDialog(L) ? "card" : "null"})`);
  }
  {
    // a flag word on an option's wrapped continuation row, or a hint wrapped onto two rows, still counts
    const wf = parseDialog(["● Fetch(https://docs.example.com)", R, " Fetch", " Do you want to allow Claude to fetch this content?", " ❯ 1. Yes", "   2. Yes, and don't ask", "      again for", "      docs.example.com", "   3. No, and tell Claude", "      what to do differently", "      (esc)"]);
    // the text flag reads the option's first label row only: "tell Claude" /
    // "what to do differently" wrapped has none — the field is typed in Primary
    ok(wf && wf.cancel && wf.options.every((o) => !o.text), `wrapped WebFetch card: cancel from "(esc)" on a continuation row; "tell Claude what" wrapped over two rows opens no text field (a click in Primary) (${wf?.cancel} ${wf?.options.map((o) => !!o.text)})`);
    const bq = parseDialog(["Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel · Tab to", " amend"]);
    ok(bq && bq.cancel && bq.amend, `hint row wrapped as "Tab to" / "amend": cancel and amend (${bq?.cancel} ${bq?.amend})`);
  }
  // Property: every dialog claude draws holds the gate and shows its card —
  // each blocked-dialog fixture as captured and re-laid at 60/50/40/30 columns
  // the way claude wraps (an option's label continues under itself, indented
  // past "N. "; other rows keep their indent; rules redrawn at the width),
  // plain and with every option label made long, bare and under an earlier
  // exchange, with each hint row the parser reads also split at every word
  // boundary onto two rows. The reverse: no idle fixture is held.
  const wrapWords = (text, width) => {
    const out = []; let cur = "";
    for (const w of text.split(/ +/)) { if (!cur) cur = w; else if ((cur + " " + w).length <= width) cur += " " + w; else { out.push(cur); cur = w; } }
    if (cur) out.push(cur);
    return out;
  };
  const relay = (lines, W, long) => lines.flatMap((l0) => {
    let l = l0.trimEnd();
    if (W && /^\s*[─━╌]{8,}\s*$/.test(l)) return [l.trim()[0].repeat(W)];
    const m0 = l.match(/^(\s*(?:❯\s*)?\d+\.\s+)(.*)$/);
    if (m0 && long && !/Type something/.test(m0[2])) l = m0[1] + m0[2] + " and remember this choice for every later request here";
    const m = l.match(/^(\s*(?:❯\s*)?\d+\.\s+)(.*)$/);
    const prefix = m ? m[1] : l.match(/^\s*/)[0], body = m ? m[2] : l.trim();
    if (!W || l.length <= W || !body) return [l];
    const parts = wrapWords(body, W - prefix.length);
    return [prefix + parts[0], ...parts.slice(1).map((p) => " ".repeat(prefix.length) + p)];
  });
  const hintSplits = (L) => {
    const hs = new Set((parseDialog(L)?.hints || []).map((h) => h.trim()));
    const out = [L];
    L.forEach((row, i) => {
      if (!hs.has(row.trim())) return;
      const ind = row.match(/^\s*/)[0], w = row.trim().split(/ +/);
      for (let b = 1; b < w.length; b++) out.push([...L.slice(0, i), ind + w.slice(0, b).join(" "), ind + w.slice(b).join(" "), ...L.slice(i + 1)]);
    });
    return out;
  };
  const dialogFixtures = readdirSync(FIXDIR).filter((f) => /^blocked-dialog-.*\.txt$/.test(f)).map((f) => f.slice(0, -4)).sort();
  const misses = [], cardMisses = [], pasteMisses = [], flagMisses = [];
  const capturedFlags = Object.fromEntries(dialogFixtures.map((n) => [n, JSON.stringify(parseDialog(fixture(n))?.options.map((o) => !!o.text) ?? null)]));
  let combos = 0;
  for (const name of dialogFixtures) for (const W of [0, 60, 50, 40, 30]) for (const long of [false, true]) for (const pad of [false, true]) {
    hintSplits(fixture(name)).forEach((H, k) => {
      const L0 = relay(H, W, long), L = pad ? [...PAD, ...L0] : L0;
      const tag = `${name} ${W ? `@${W}` : "as captured"}${long ? " long" : ""}${pad ? " under an exchange" : ""}${k ? ` hint split ${k}` : ""}`;
      combos++;
      if (claudeDialogHold(L) !== "Needs input") misses.push(tag);
      for (const pasted of ["1", "2", "y", "Yes"]) if (claudeDialogHold(L, { pasted }) !== "Needs input") pasteMisses.push(`${tag} pasted "${pasted}"`);
      // a phrase the narrow width wraps off the first label row loses the flag
      // (a click in Primary); a flag the capture does not have is a miss
      const got = parseDialog(L)?.options.map((o) => !!o.text) ?? null, want = JSON.parse(capturedFlags[name]);
      if (!got || !want || got.length !== want.length || got.some((f, i) => f && !want[i]) || (!W && got.some((f, i) => f !== want[i]))) flagMisses.push(`${tag} ${JSON.stringify(got)}`);
      const s = detectState(L), d = liveDialog(L);
      if (!(s.state === "blocked" && s.dialog && d && d.key === s.dialog.key)) cardMisses.push(tag);
    });
  }
  ok(dialogFixtures.length >= 9 && combos >= 1000 && misses.length === 0, `property: claudeDialogHold holds every blocked-dialog fixture (${dialogFixtures.length}) × widths × long labels × under an exchange × hint split (${combos} screens)${misses.length ? ` — ${misses.length} misses: ${misses.slice(0, 12).join("; ")}` : ""}`);
  ok(cardMisses.length === 0, `…and the verdict is "Needs input" with the card liveDialog returns on every one${cardMisses.length ? ` — ${cardMisses.length} misses: ${cardMisses.slice(0, 12).join("; ")}` : ""}`);
  ok(pasteMisses.length === 0, `…and holds every one read before the Enter of a paste "1" / "2" / "y" / "Yes" (${combos * 4} reads)${pasteMisses.length ? ` — ${pasteMisses.length} misses: ${pasteMisses.slice(0, 12).join("; ")}` : ""}`);
  ok(flagMisses.length === 0, `…and no option gets a text flag the capture lacks (as captured: equal; a phrase wrapped off the first label row may lose it) on every one${flagMisses.length ? ` — ${flagMisses.length} misses: ${flagMisses.slice(0, 12).join("; ")}` : ""}`);
  const idleFixtures = readdirSync(FIXDIR).filter((f) => /^idle-.*\.txt$/.test(f)).map((f) => f.slice(0, -4)).sort();
  const idleHeld = idleFixtures.filter((n) => claudeDialogHold(fixture(n)) !== null || liveDialog(fixture(n)) !== null);
  ok(idleFixtures.length >= 20 && idleHeld.length === 0, `reverse: no idle fixture (${idleFixtures.length}) is held or carded${idleHeld.length ? ` — held: ${idleHeld.join(", ")}` : ""}`);
  // Before Enter: a numbered draft just pasted into the box is the paste, not a
  // dialog; read without the pasted text it is held (a5d73e2 held it too).
  const draftBox = ["● Done.", R, "❯ 1. fix the parser", "  2. add tests", R, "  Opus 4.8 | ctx 58%"];
  ok(claudeDialogHold(draftBox) === "Needs input", "a numbered draft in the box, read with no pasted text: held (the parse guard)");
  ok(claudeDialogHold(draftBox, { pasted: "1. fix the parser\n2. add tests" }) === null, "…read before Enter with that text as the paste: not held");
  ok(claudeDialogHold(draftBox, { pasted: "something else" }) === "Needs input", "…with a different paste: held");
  // The paste stands the guard down only when the box holds exactly that text,
  // every row of it (spacing aside): a draft wrapped by claude is released
  // with its text as the paste, the paste "1" over a box that also holds a
  // selection's other options and hint row is not.
  for (const W of [0, 30, 20]) {
    const L = relay(draftBox, W, false);
    ok(claudeDialogHold(L, { pasted: "1. fix the parser\n2. add tests" }) === null, `the numbered draft ${W ? `wrapped at ${W}` : "as drawn"}, its own text as the paste: not held`);
    for (const pasted of ["1", "1. fix the parser", "Yes"]) ok(claudeDialogHold(L, { pasted }) === "Needs input", `…${W ? ` at ${W}` : ""} with the paste "${pasted}" (part of it): held`);
  }
  const longDraft = ["● Done.", R, "❯ 1. rewrite the parser so the", "  composer reads wrapped rows", "  2. add tests", R, "  Opus 4.8 | ctx 58%"];
  ok(claudeDialogHold(longDraft, { pasted: "1. rewrite the parser so the composer reads wrapped rows\n2. add tests" }) === null, "a numbered draft whose first item wrapped, its own text as the paste: not held");
  const idleDrafts = idleFixtures.map((n) => [n, fixture(n)]).map(([n, L]) => {
    const c = findComposer(L);
    return c && c.bottom - c.prompt >= 1 ? [n, L, L.slice(c.prompt, c.bottom).map((l, k) => (k ? l : l.replace(/^❯/, ""))).join("\n").trim()] : null;
  }).filter((x) => x && x[2]);
  const idleHeldPasted = idleDrafts.filter(([, L, t]) => claudeDialogHold(L, { pasted: t }) !== null).map(([n]) => n);
  ok(idleDrafts.length >= 1 && idleHeldPasted.length === 0, `every idle fixture with a draft in its box (${idleDrafts.length}), read with that draft as the paste: not held${idleHeldPasted.length ? ` — held: ${idleHeldPasted.join(", ")}` : ""}`);
  // Third review (2026-12-25): the three panes, as given and re-laid at 40/30.
  const R24 = "─".repeat(24);
  const framed = ["Do you want to proceed?", R24, "❯ 1. Yes", "  2. No", "  Esc to cancel", R24, "  ⏵⏵ accept edits on (shift+tab to cycle)"];
  const nanoBuf = ["  GNU nano 8.4    /tmp/claude-prompt-deadbeef.md", "Please explain this capture:", "❯ 1. Yes", "  2. No", R24, "❯", R24, "^G Help       ^O Write Out", "^X Exit       ^R Read File"];
  const described = ["☐ Search", "Which interface should we use?", "❯ 1. Search box", "     Type something to see suggestions", "  2. Dropdown", "     Pick an existing value", "  3. Type something.", "Enter to select · ↑/↓ to navigate · Esc to cancel"];
  for (const W of [0, 40, 30]) for (const pad of [false, true]) {
    const tag = `${W ? ` at ${W}` : ""}${pad ? " under an exchange" : ""}`;
    const re = (L) => (pad ? [...PAD, ...relay(L, W, false)] : relay(L, W, false));
    const F = re(framed);
    ok(claudeDialogHold(F) === "Needs input" && ["1", "2", "y", "Yes"].every((p) => claudeDialogHold(F, { pasted: p }) === "Needs input"),
      `a selection framed by two rules over a mode line${tag}: held before the paste and before the Enter of "1" / "2" / "y" / "Yes" (${claudeDialogHold(F)} / ${claudeDialogHold(F, { pasted: "1" })})`);
    const N = re(nanoBuf), sn = detectState(N);
    ok(findComposer(N) === null && sn.state === "blocked" && sn.blockReason === "Needs input" && claudeDialogHold(N) === "Needs input" && claudeDialogHold(N, { pasted: "1" }) === "Needs input",
      `nano's buffer on claude's prompt file holding a selection and a ❯ box${tag}: no composer, blocked "Needs input", held (got ${sn.state}/${sn.blockReason}, composer ${!!findComposer(N)})`);
    const Q = re(described), dq = parseDialog(Q);
    ok(dq && JSON.stringify(dq.options.map((o) => !!o.text)) === "[false,false,true]" && detectState(Q).dialog?.options.length === 3,
      `a question whose option 1 description says "Type something…"${tag}: only option 3 opens a text field (${dq?.options.map((o) => !!o.text)})`);
  }
  {
    // claude's own footers under the box are still a composer
    for (const foot of [["  ⏵⏵ accept edits on (shift+tab to cycle)"], ["  Opus 4.8 | ctx 58% | ~/work/demo"], ["  ? for shortcuts"], ["  ⏸ plan mode on (shift+tab to cycle)", "  Opus 4.8 | ctx 58%"]]) {
      const L = ["● Done.", R, "❯ ", R, ...foot];
      const st = detectState(L);
      ok(!!findComposer(L) && st.state === null && st.promptVisible && claudeDialogHold(L) === null, `an empty box over claude's footer "${foot.join(" / ").trim()}": composer, at the prompt, not held`);
    }
  }
  // Fifth review (2026-12-25): the four panes, as given and re-laid at 40/30.
  {
    const R30 = "─".repeat(30), R40 = "─".repeat(40);
    const status = [R30, "❯ 1. Fix the parser", "  2. Add tests", R30, "  ● Opus | main | 58%"];
    const wide = [R40, " ☐ Search", "Which interface?", "❯ 1. Smart search box (Recommended)", "     Type something to see suggestions", "  2. Dropdown", "  3. Type something.", "Enter to select · ↑/↓ to navigate"];
    const nanoTurn = ["GNU nano 8.4  /tmp/claude-prompt-deadbeef.md", "❯ run the deployment", "● Bash(deploy.sh)", "  ⎿  Waiting…", "^G Help       ^O Write Out", "^X Exit       ^R Read File"];
    const gap = ["Do you want to proceed?", R24, "❯ 1. Yes", "", "  2. No", "  Esc to cancel", R24, "  ⏵⏵ accept edits on (shift+tab to cycle)"];
    for (const W of [0, 40, 30]) for (const pad of [false, true]) {
      const tag = `${W ? ` at ${W}` : ""}${pad ? " under an exchange" : ""}`;
      const re = (L) => (pad ? [...PAD, ...relay(L, W, false)] : relay(L, W, false));
      const S1 = re(status), paste = "1. Fix the parser\n2. Add tests";
      ok(!!findComposer(S1) && claudeDialogHold(S1, { pasted: paste }) === null,
        `a numbered paste over a statusline beginning with "●"${tag}: composer, Enter goes (${claudeDialogHold(S1, { pasted: paste })})`);
      if (!W) {
        const Q = re(wide), dq = parseDialog(Q);
        ok(dq && JSON.stringify(dq.options.map((o) => !!o.text)) === "[false,false,true]",
          `a question whose option 1 label nearly fills the width and whose description says "Type something…"${tag}: only option 3 opens a text field (${dq?.options.map((o) => !!o.text)})`);
      }
      const N = re(nanoTurn), sn = detectState(N);
      ok(sn.state === "blocked" && sn.blockReason === "Needs input" && claudeDialogHold(N) === "Needs input" && claudeDialogHold(N, { pasted: "1" }) === "Needs input",
        `nano's buffer on claude's prompt file holding a ❯ prompt and a "⎿ Waiting…" tool row${tag}: blocked "Needs input", held (got ${sn.state}/${sn.blockReason || sn.substatus?.type})`);
      const G = re(gap);
      ok(claudeDialogHold(G) === "Needs input" && ["1", "2", "y"].every((p) => claudeDialogHold(G, { pasted: p }) === "Needs input"),
        `framed options with a blank row between them over "Esc to cancel"${tag}: held before the paste and before the Enter (${claudeDialogHold(G)} / ${claudeDialogHold(G, { pasted: "1" })})`);
    }
    // a wrapped label continues at its text column, past the description's doubt
    const wrapped = [R30, "Which one?", "❯ 1. Smart search box with a", "     long label", "  2. Something else that is", "     Type something.", "Enter to select · ↑/↓ to navigate"];
    const dw = parseDialog(wrapped);
    ok(dw && dw.options[0].text === undefined && dw.options[1].text === undefined,
      `a row holding "Type something." by itself under an option is its description: no text field (${dw?.options.map((o) => !!o.text)})`);
    const split = [R30, "Which one?", "❯ 1. Red", "  2. Other — we will ask you, Type", "     something.", "Enter to select · ↑/↓ to navigate"];
    const ds = parseDialog(split);
    ok(ds && !ds.options.some((o) => o.text), `"Type something." split by the label's wrap opens no text field — the flag reads the first label row only; the field is typed in Primary (${ds?.options.map((o) => !!o.text)})`);
  }
  // Sixth review (2026-12-25): the rows under the box's closing rule are the
  // operator's statusline — arbitrary text, never read for a hint, a dialog
  // phrase or options; only strong editor chrome there (two nano key tokens, a
  // whole-row vi mode/message row, the prompt file name, two "~" rows) makes
  // the box no composer. The text flag reads an option's first label row only.
  {
    const R40 = "─".repeat(40), R36 = "─".repeat(36);
    const c1 = [R40, "❯ ", R40, "● Opus · Enter to select a task"];
    const c2 = [R40, "❯ 1. Fix the flaky test", "  2. Run the suite", R40, "● Opus | ctrl+g to edit"];
    const c2pre = [R40, "❯ ", R40, "● Opus | ctrl+g to edit"];
    const c3 = [R36, "☐ Return type", "❯ 1. Use inferred return type", "     Something TS can infer", "  2. Explicit annotation", "  3. Type something", "↑/↓ to navigate · Enter to select"];
    const paste2 = "1. Fix the flaky test\n2. Run the suite";
    for (const W of [0, 40, 30]) for (const pad of [false, true]) {
      const tag = `${W ? ` @${W}` : ""}${pad ? " under an exchange" : ""}`;
      const lay = (L) => { const X = relay(L, W, false); return pad ? [...PAD, ...X] : X; };
      const L1 = lay(c1), L2 = lay(c2), L2p = lay(c2pre), L3 = lay(c3);
      ok(!!findComposer(L1) && detectState(L1).state === null && claudeDialogHold(L1) === null && claudeDialogHold(L1, { pasted: "hello" }) === null,
        `an empty box over the statusline "● Opus · Enter to select a task"${tag}: composer, not held before the paste nor before its Enter (${claudeDialogHold(L1)} / ${claudeDialogHold(L1, { pasted: "hello" })})`);
      ok(!!findComposer(L2) && claudeDialogHold(L2, { pasted: paste2 }) === null,
        `a numbered paste in the box over "● Opus | ctrl+g to edit"${tag}: composer, its Enter goes (${claudeDialogHold(L2, { pasted: paste2 })})`);
      ok(!!findComposer(L2p) && claudeDialogHold(L2p) === null, `an empty box over "● Opus | ctrl+g to edit"${tag}: not held before the paste (${claudeDialogHold(L2p)})`);
      const d3 = parseDialog(L3);
      ok(d3 && d3.options.length === 3 && !d3.options[0].text && !d3.options[1].text && claudeDialogHold(L3) === "Needs input",
        `AskUserQuestion with "Use inferred return type" over the description "Something TS can infer"${tag}: option 1 opens no text field, held (${d3?.options.map((o) => !!o.text)})`);
    }
    // a single phrase or a single "~" under the box is statusline; two "~" rows,
    // nano's key pairs or vi's whole-row mode line are an editor
    for (const foot of [["  ~"], ["● Opus | ctrl+g to edit"], ["  ~ main · Opus"], ["Esc to cancel"], ["  ❯ Enter to select"], ["Do you want to proceed? · Allow once"], ["^G Help"], ["  -- INSERT -- mode · Opus"]]) {
      const L = [R40, "❯ ", R40, ...foot];
      ok(!!findComposer(L) && detectState(L).state === null && claudeDialogHold(L) === null && claudeDialogHold(L, { pasted: "x" }) === null,
        `an empty box over the statusline ${JSON.stringify(foot)}: composer, at the prompt, not held (${detectState(L).state} / ${claudeDialogHold(L)})`);
    }
    // structure, never phrases: a picker under the box is consecutively numbered
    // rows with one marked ❯ (its hint and effort rows then read with it); one
    // list cut by its own rule — "❯ 1." … "4." in the box, "5." under it — is a
    // dialog's frame; a numbered word or two in a statusline is neither
    const picker = [R40, "❯ /model", R40, "  Select model", "    1. Default", "  ❯ 2. Opus ✔", "    3. Haiku", "", "  ◐ Medium effort ←/→ to adjust", "", "  Enter to set as default · Esc to cancel"];
    ok(detectState(picker).state === "blocked" && claudeDialogHold(picker) === "Needs input", `a picker under "❯ /model" over an effort row and a hint: blocked, held (${detectState(picker).state})`);
    const cut = [R40, "❯ 1. Red", "  2. Green", "  3. Type something.", R40, "  4. Chat about this", "", "Enter to select · Esc to cancel"];
    ok(findComposer(cut) === null && detectState(cut).state === "blocked", `a numbered list cut by its own rule ("4." under it): no composer, blocked (${detectState(cut).state})`);
    for (const foot of [["  2. ok · main"], ["1. build · 2. test"], ["  ● 1. main", "  ● Opus"]]) {
      const L = [R40, "❯ 1. Fix the flaky test", "  2. Run the suite", R40, ...foot];
      ok(!!findComposer(L) && claudeDialogHold(L, { pasted: paste2 }) === null, `a numbered paste over the statusline ${JSON.stringify(foot)}: composer, its Enter goes (${claudeDialogHold(L, { pasted: paste2 })})`);
    }
    for (const foot of [["~", "~"], ["^G Help       ^O Write Out"], ["-- INSERT --"], ['"/tmp/x.md" 3L, 40B']]) {
      ok(findComposer([R40, "❯ ", R40, ...foot]) === null, `a box over ${JSON.stringify(foot)} (editor chrome): no composer`);
    }
  }
  // Differential property (seeded, bounded; the 200k version vs a5d73e2 lives
  // outside the suite): panes composed from the fragments the reviews used.
  // A dialog (options under a hint row, or a numbered selection framed by
  // rules) and claude's prompt editor are held; claude's box at rest with
  // nothing live above it — over a statusline built from the matchers' own
  // phrases or claude's footer — is not held empty, nor before the Enter of its
  // own draft pasted (plain, numbered, slash); a text flag appears only on a
  // numbered option whose first label row holds the phrase, whatever the
  // labels and descriptions around it complete.
  {
    let a = 20261225 >>> 0;
    const rnd = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const ri = (x, y) => x + Math.floor(rnd() * (y - x + 1)), pick = (xs) => xs[Math.floor(rnd() * xs.length)], chance = (q) => rnd() < q;
    const WORDS = "fix the parser add tests run deploy check build smart search box dropdown option file config update review red green blue yes no".split(" ");
    const phrase = (x, y) => Array.from({ length: ri(x, y) }, () => pick(WORDS)).join(" ");
    const wrapT = (text, W, first, cont) => { const out = []; let cur = first; for (const w of text.split(" ")) { const b0 = cur === first || cur === cont; if (!b0 && cur.length + 1 + w.length > W) { out.push(cur); cur = cont + w; } else cur = b0 ? cur + w : `${cur} ${w}`; } out.push(cur); return out; };
    const ruleRows = (W) => { const k = rnd(); if (k < 0.6) return ["─".repeat(W)]; if (k < 0.8) { const c = ri(Math.max(8, W - 12), W - 1); return ["─".repeat(c), "─".repeat(W - c)]; } const side = Math.floor((W - 6) / 2); return [`${"─".repeat(side)} demo ${"─".repeat(side)}`]; };
    const exchange = (W, calm) => { const rows = []; for (let k = ri(0, 3); k > 0; k--) { const t = rnd(); if (t < 0.25) rows.push(...wrapT(phrase(2, 12), W, "❯ ", "  ")); else if (t < 0.5) rows.push(...wrapT(phrase(3, 20), W, "● ", "  ")); else if (t < 0.7) rows.push(`● Bash(${pick(WORDS)}.sh)`, "  ⎿  Done"); else if (t < 0.85) rows.push("● Pick one:", `  1. ${phrase(1, 4)}`, `  2. ${phrase(1, 4)}`); else if (calm) rows.push(`✻ Worked for ${ri(2, 90)}s`); else rows.push(`● Bash(${pick(WORDS)}.sh)`, "  ⎿  Waiting…"); if (chance(0.5)) rows.push(""); } return rows; };
    const COMPLETES = ["type", "Type", "tell", "tell Claude", "Chat", "Chat about", "inferred return type", "esc"];
    const DESCS = ["Something TS can infer", "something", "something else", "Claude what to do", "what to do next", "about this file", "(esc) closes it", "Type something to see suggestions"];
    const HINTS = ["Esc to cancel", "Enter to select · ↑/↓ to navigate · Esc to cancel", "Enter to confirm · Esc to cancel", "Tab to amend · ctrl+g to edit"];
    const hintRows = () => { const h = pick(HINTS), w = h.split(" "), k = ri(1, w.length - 1); return chance(0.6) ? [h] : [w.slice(0, k).join(" "), w.slice(k).join(" ")]; };
    const optionRows = (W, numbered) => { const n = ri(2, 5), sel = ri(0, n - 1), gapRow = chance(0.15), rows = []; for (let k = 0; k < n; k++) { const head = `${k === sel ? "❯ " : "  "}${numbered ? `${k + 1}. ` : ""}`; rows.push(...wrapT((k === n - 1 && chance(0.3) ? pick(["Type something.", "No, and tell Claude what to do differently (esc)"]) : phrase(1, chance(0.2) ? 14 : 4)) + (chance(0.15) ? ` ${pick(COMPLETES)}` : ""), W, head, " ".repeat(head.length))); if (chance(0.2)) rows.push(...wrapT(chance(0.4) ? pick(DESCS) : phrase(2, 10), W, " ".repeat(head.length), " ".repeat(head.length))); if (gapRow && numbered && k < n - 1) rows.push(""); } return rows; };
    const FOOT0 = [["  ⏵⏵ accept edits on (shift+tab to cycle)"], ["  ? for shortcuts"], ["  ● Opus | main | 58%"], ["  ⏺ ctx 40% · main"], ["  ⎿ odd statusline"], ["Opus 4.8 | ctx 58% | ~/work/demo"], ["  ~ home · Opus"], []];
    // statusline rows built from the phrases the gate's matchers know, mixed
    // with ordinary words — the operator's text, never a dialog
    const MATCHED = ["Esc to cancel", "Enter to select", "Enter to confirm", "Tab to amend", "ctrl+g", "ctrl+g to edit", "↑/↓", "↑/↓ to navigate", "Use arrow keys to navigate", "shift+tab", "❯ Enter to select", "Do you want to proceed", "Would you like to proceed?", "Allow once", "Allow always", "Allow Deny", "wants to", "manually approve this", "written up a plan", "Type something", "tell Claude what", "Chat about this", "(esc)", "esc to interrupt", "~", "^G", "M-U", "-- INSERT --", "nano", "vi", "1.", "2. ok", "❯", "⎿ Waiting…", "Retrying in", "Context limit reached", "You've hit your limit", "Enter to select a task"];
    // (a draw that happens to be strong editor chrome — a whole "-- INSERT --"
    // row, two nano key pairs — is drawn again: that one IS an editor)
    const statusline = () => { for (;;) { const rows = Array.from({ length: ri(1, 3) }, () => pick(["", "  ", "● ", "  ● ", "⏺ "]) + Array.from({ length: ri(1, 4) }, () => (chance(0.6) ? pick(MATCHED) : phrase(1, 3))).join(pick([" · ", " | ", " ● ", "  "]))); if (!editorChromeRows(rows)) return rows; } };
    const footRows = () => (chance(0.5) ? statusline() : pick(FOOT0));
    const miss = { dialog: [], editor: [], idleEmpty: [], idleEnter: [], textFlag: [] }; let n = 0;
    for (let i = 0; i < 3000; i++) {
      const W = ri(30, 120), kind = pick(["dialog", "framed", "editor", "idle", "idle"]);
      const rows = exchange(W, kind === "idle");
      if (kind === "dialog") { if (chance(0.5)) rows.push(...ruleRows(W)); rows.push(...wrapT(pick(["Do you want to proceed?", "Which interface?", `${phrase(3, 10)}?`]), W, "", "")); rows.push(...optionRows(W, chance(0.8))); if (chance(0.5)) rows.push(""); rows.push(...hintRows()); }
      else if (kind === "framed") { rows.push("Do you want to proceed?", ...ruleRows(W), ...optionRows(W, true)); if (chance(0.5)) rows.push(...hintRows().map((h) => `  ${h}`)); rows.push(...ruleRows(W)); if (chance(0.6)) rows.push(...footRows()); }
      else if (kind === "editor") { const name = `/tmp/claude-prompt-${ri(1e6, 9e6).toString(16)}.md`; if (chance(0.5)) rows.splice(0, rows.length, `  GNU nano 8.4   ${name}`, ...exchange(W, false), ...(chance(0.5) ? optionRows(W, true) : []), "", "^G Help       ^O Write Out", "^X Exit       ^R Read File"); else rows.push(...optionRows(W, true), "~", "~", `"${name}" 3L, 40B`); }
      let draft = "";
      if (kind === "idle") { rows.push(...ruleRows(W)); const d = rnd(); if (d < 0.3) rows.push("❯ "); else if (d < 0.6) { draft = phrase(1, 30); rows.push(...wrapT(draft, W, "❯ ", "  ")); } else if (d < 0.9) { const it = Array.from({ length: ri(2, 4) }, (_, k) => `${k + 1}. ${phrase(1, 6)}`); draft = it.join("\n"); it.forEach((x, k) => rows.push(...wrapT(x, W, k ? "  " : "❯ ", "  "))); } else { draft = pick(["/model", "/effort", "/compact"]); rows.push(`❯ ${draft}`); } rows.push("─".repeat(W), ...footRows()); }
      const L = [...rows, ...Array.from({ length: ri(0, 4) }, () => "")]; n++;
      const pre = claudeDialogHold(L), enter = claudeDialogHold(L, { pasted: draft || "hello there" });
      const note = (k) => miss[k].length < 3 && miss[k].push(`W${W}:\n${L.join("\n")}`);
      if ((kind === "dialog" || kind === "framed") && (!pre || !enter)) note("dialog");
      if (kind === "editor" && (!pre || !enter)) note("editor");
      if (kind === "idle" && !draft && pre) note("idleEmpty");
      if (kind === "idle" && draft && enter) note("idleEnter");
      // the text flag only on a numbered option whose first label row holds the phrase
      const pd = parseDialog(L);
      if (pd && pd.options.some((o) => o.text && !(pd.numbered && L.some((r) => new RegExp(`^\\s*(?:❯\\s*)?${o.n}\\.\\s`).test(r) && /tell Claude what|Type something|Chat about this/i.test(r))))) note("textFlag");
    }
    for (const [k, v] of Object.entries(miss)) ok(v.length === 0, `generated panes (${n}, seed 20261225): ${k} ${v.length ? `misread, e.g.\n${v[0]}` : "all read right"}`);
  }
  // The card's key is the one liveDialog (the answer route) computes: two
  // options that differ only past the row clip (MAX_ROW) are two dialogs.
  const mk = (c) => ["Do you want to proceed?", " ❯ 1. Yes", "   2. " + "e\u0301".repeat(500) + c, " Esc to cancel"];
  const [a, b] = [mk("A"), mk("B")];
  const [da, db] = [detectState(a).dialog, detectState(b).dialog];
  ok(da && db && da.key !== db.key && da.key === liveDialog(a)?.key && db.key === liveDialog(b)?.key,
    `options differing only past the row clip: detectState keys ${da?.key} / ${db?.key} differ and equal liveDialog's`);
}

// ── the real boundary ──
const PORT = await new Promise((res, rej) => {
  const srv = createServer(); srv.on("error", rej);
  srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => res(port)); });
});
const BASE = `http://127.0.0.1:${PORT}`;
const T = mkdtempSync(join(tmpdir(), "hadron-dialog-"));
const SOCK = join(T, "tmux.sock");
const HOME = join(T, "home");
const FIX = join(T, "bin");
const WS = join(T, "ws");
const LOG = join(T, "claude-keys.log");
const LOG_TRUST = join(T, "claude-trust-keys.log");     // autostart into a folder-trust screen, answered
const LOG_STUCK = join(T, "claude-stuck-keys.log");     // autostart into a folder-trust screen, never answered
const LOG_COMP = join(T, "claude-composer-keys.log");   // claude's input box under the bypass-permissions footer
const LOG_NK = join(T, "claude-nokind-keys.log");       // a launcher with no kind whose pane runs claude (tasks are lower case: the fixture's capitals are its commands)
const LOG_NAMED = join(T, "claude-named-keys.log");     // a named session's box: labelled top border, "ctrl+g to edit in Vim"
const LOG_FLASH = join(T, "claude-flash-keys.log");     // a dialog-looking frame for 1.2 s after each paste
const LOG_RE1 = join(T, "claude-re1-keys.log");         // spawn → force delete → spawn the same id: the first
const LOG_RE2 = join(T, "claude-re2-keys.log");         // …and the second claude
const WS_NAME = WS.split("/").pop().replace(/[^a-zA-Z0-9_-]/g, "");
for (const d of [HOME, FIX, WS, join(WS, "a1"), join(WS, ".hadron")]) mkdirSync(d, { recursive: true });
writeFileSync(join(HOME, ".profile"), `export PATH="${FIX}:$PATH"\n`);
writeFileSync(join(HOME, ".bashrc"), `export PATH="${FIX}:$PATH"\n`);
const FIXTURE = join(FIX, "claude");
writeFileSync(FIXTURE, readFileSync(join(REPO, "test", "e2e", "fixtures", "claude-m34.sh"), "utf-8"));
chmodSync(FIXTURE, 0o755);
writeFileSync(join(WS, ".hadron", "config.json"), JSON.stringify({
  name: "dialog", groups: ["Workers"],
  launchers: {
    "cc-fix": { argv: [FIXTURE, LOG], kind: "claude" },
    "cc-trust": { argv: [FIXTURE, LOG_TRUST, "trust"], kind: "claude" },
    "cc-stuck": { argv: [FIXTURE, LOG_STUCK, "trust"], kind: "claude" },
    "cc-comp": { argv: [FIXTURE, LOG_COMP, "composer"], kind: "claude" },
    "cc-named": { argv: [FIXTURE, LOG_NAMED, "named"], kind: "claude" },
    "cc-flash": { argv: [FIXTURE, LOG_FLASH, "flash"], kind: "claude" },
    "cc-nokind": { argv: [FIXTURE, LOG_NK, "trust"] },
    "cc-re1": { argv: [FIXTURE, LOG_RE1, "trust"], kind: "claude" },
    "cc-re2": { argv: [FIXTURE, LOG_RE2, "trust"], kind: "claude" },
  },
}, null, 2));
const tenv = { ...process.env, PATH: `${FIX}:${process.env.PATH}`, HOME };
delete tenv.TMUX;
function tmuxS(args) { return execFileSync("tmux", ["-S", SOCK, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], env: tenv }); }
function tmuxSafe(args) { try { return tmuxS(args).trim(); } catch { return null; } }
const paneOf = (id) => `hadron-${WS_NAME}-${id}`;
const paneCmd = (id) => tmuxSafe(["display-message", "-t", paneOf(id), "-p", "#{pane_current_command}"]);
const keysLog = (file = LOG) => (existsSync(file) ? readFileSync(file, "utf-8") : "").split("\n").filter(Boolean);
// what reached claude as text: the logged keys, %q quoting undone
const typedText = (keys) => keys.map((t) => (t === "\\ " ? " " : t.replace(/^\$'(.*)'$/, "$1").replace(/^'(.*)'$/, "$1"))).join("");
let server, TOKEN, serverLog = "";
function bootServer() {
  const env = {
    ...process.env, PORT: String(PORT), HOME, SHELL: "/bin/bash", PATH: `${FIX}:${process.env.PATH}`,
    HADRON_TMUX_SOCKET: SOCK, HADRON_BOOT_ID: "dialog-boot", INVOCATION_ID: "", XPC_SERVICE_NAME: "",
    HADRON_DIALOG_ANSWER_GRACE_MS: "1500",   // 10 s in prod; the grace test should not take 10 s
    HADRON_CLAUDE_AUTOSTART_WAIT_MS: "15000", // 120 s in prod
  };
  delete env.TMUX; delete env.TMUX_PANE;
  server = spawn("node", [join(REPO, "server", "index.js"), WS], { env, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout.on("data", (d) => { serverLog += d; });
  server.stderr.on("data", (d) => { serverLog += d; });
}
async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) { const h = await r.json(); if (h.pid === server.pid) return h; throw new Error(`port ${PORT} is owned by pid ${h.pid}`); }
    } catch (e) { if (/owned by/.test(e.message)) throw e; }
    await sleep(100);
  }
  throw new Error("server did not come up");
}
async function killServer() {
  if (!server || server.exitCode !== null) return;
  const gone = new Promise((r) => server.once("exit", r));
  server.kill("SIGKILL");
  await gone;
}
const H = () => ({ "Content-Type": "application/json", "x-hadron-token": TOKEN, Origin: BASE });
const api = async (method, p, body) => {
  const r = await fetch(`${BASE}${p}`, { method, headers: H(), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  let json = null; try { json = await r.json(); } catch {}
  return { status: r.status, json };
};
const listed = async (id) => (await api("GET", "/api/sessions")).json.find((s) => s.id === id);
const anon = async (id) => (await (await fetch(`${BASE}/api/sessions`)).json()).find((s) => s.id === id);
const onDisk = (id) => JSON.parse(readFileSync(join(WS, ".hadron", "agents", `${id}.json`), "utf-8"));
const answer = (id, body) => api("POST", `/api/sessions/${id}/dialog/answer`, body);
const press = (id, keys) => api("POST", `/api/sessions/${id}/send-keys`, { keys, enter: false });
const dialogUp = (id, pred = () => true) => until(async () => { const s = await listed(id); return s?.state === "blocked" && s.dialog && pred(s.dialog) ? s.dialog : null; }, 12000);
const idleAgain = (id) => until(async () => { const s = await listed(id); return s?.state === "idle" && !s.dialog; }, 12000);

async function main() {
  // The reads between a paste and its Enter (enterHoldReads): D = a read that
  // holds, C = a clear read. No real waiting: sleep is a no-op.
  {
    const run = async (seq) => { let i = 0; const r = await enterHoldReads(async () => (seq[i++] === "D" ? "verdict" : null), { reads: 5, gapMs: 1, sleep: async () => {} }); return { ...r, used: i }; };
    let r = await run("C");
    ok(!r.hold && r.n === 1 && r.used === 1 && !r.first, "enter reads: a clear first read sends at once, one read");
    r = await run("DCC");
    ok(!r.hold && r.n === 3 && r.first === "verdict", "enter reads: held, then two clear reads in a row → Enter on read 3");
    r = await run("DCDDD");
    ok(r.hold && r.n === 5, "enter reads: a dialog, ONE clear frame, the dialog again → Enter never sent");
    r = await run("DCDCD");
    ok(r.hold && r.n === 5, "enter reads: clear frames that never come twice in a row → held");
    r = await run("DDDCC");
    ok(!r.hold && r.n === 5, "enter reads: two clear reads at the end of the budget → Enter");
    r = await run("DDDDC");
    ok(r.hold && r.n === 5, "enter reads: one clear read as the last of the budget → held");
    r = await run("DDDDD");
    ok(r.hold && r.n === 5 && r.last === "verdict", "enter reads: a dialog that stays → held after 5 reads");
  }
  bootServer();
  await waitForServer();
  TOKEN = readFileSync(join(WS, ".hadron", "token"), "utf-8").trim();
  const r = await api("POST", "/api/sessions", { name: "dl-a1", cwd: join(WS, "a1"), launchCommand: "cc-fix", group: "Workers", autostart: true });
  if (r.status !== 201) throw new Error(`agent create failed: ${r.status}`);
  const id = r.json.id;
  tmuxSafe(["resize-window", "-t", paneOf(id), "-x", "130", "-y", "40"]);
  ok(await until(() => paneCmd(id) === "claude", 15000), `fixture runs in the pane as "claude" (${paneCmd(id)})`);

  console.log("\n2. the dialog on the wire");
  let d = await dialogUp(id);
  ok(d && d.kind === "permission" && d.title === "Bash command" && d.options.length === 4, `blocked with the parsed Bash dialog on the token-bearing list (${d?.kind} ${d?.options?.length})`);
  ok(d.at && !d.answeredAt, "…stamped `at`, not answered");
  ok((await listed(id)).blockReason === "Needs input", "blockReason stays Needs input");
  ok((await anon(id))?.dialog === undefined, "the anonymous list carries no dialog");
  ok(onDisk(id).dialog === undefined, "nothing on the record");
  const key = d.key;
  await sleep(2500);
  ok((await listed(id)).dialog?.key === key && (await listed(id)).dialog?.at === d.at, "the same screen keeps its key and `at` across captures");

  console.log("\n3. a stale key is refused, the right one types the digit");
  let a = await answer(id, { action: "option", n: 1, key: "00000000" });
  ok(a.status === 409 && /changed/.test(a.json.error) && a.json.dialog?.key === key && a.json.state === "blocked", `wrong key → 409 with the current dialog (${a.status} "${a.json.error}")`);
  ok(keysLog().length === 0, "…and nothing was typed");
  a = await answer(id, { action: "option", n: 2, key });
  ok(a.status === 200 && a.json.ok && a.json.n === 2 && /always allow/.test(a.json.label), `option 2 → 200 {n, label} (${a.status} ${JSON.stringify(a.json)})`);
  ok(await until(() => keysLog().join(",") === "2", 3000), `claude got exactly "2" (${keysLog().join(",")})`);
  ok(await idleAgain(id), "the pane is idle again and the dialog is gone from the wire");
  a = await answer(id, { action: "option", n: 1, key });
  ok(a.status === 409 && /not showing/.test(a.json.error) && a.json.dialog === null, `answering while idle → 409 (${a.status} "${a.json.error}")`);

  console.log("\n4. the same dialog again is the same key; a second answer is refused");
  const at1 = d.at;
  await press(id, "D");
  d = await dialogUp(id);
  ok(d && d.key === key, `D brings the dialog back with the same key (${d?.key})`);
  ok(d.at && d.at !== at1, `…as a new showing: another \`at\` (${at1} → ${d.at})`);
  a = await answer(id, { action: "option", n: 4, key, at: at1 });
  ok(a.status === 409 && /shown again/.test(a.json.error) && a.json.dialog?.at === d.at, `an answer carrying the earlier showing's \`at\` → 409 with the current one (${a.status} "${a.json.error}")`);
  ok(keysLog().join(",") === "2,D", `…nothing typed (${keysLog().join(",")})`);
  a = await answer(id, { action: "option", n: 4, key, at: d.at });
  ok(a.status === 200, "option 4 (No) with this showing's `at` → 200");
  const b = await answer(id, { action: "option", n: 1, key });
  ok(b.status === 409 || b.status === 200 && false, `a second answer to the same dialog → 409 (${b.status} "${b.json.error}")`);
  ok(await until(() => keysLog().join(",") === "2,D,4", 3000), `keys so far: ${keysLog().join(",")}`);
  await idleAgain(id);

  console.log("\n5. cancel is Escape, amend is Tab + text + Enter, an option with text types both");
  await press(id, "D"); d = await dialogUp(id);
  a = await answer(id, { action: "cancel", key: d.key });
  ok(a.status === 200 && a.json.action === "cancel", "cancel → 200");
  ok(await until(() => keysLog().at(-1) === "ESC", 3000) && await idleAgain(id), `claude got ESC and is idle (${keysLog().at(-1)})`);
  await press(id, "D"); d = await dialogUp(id);
  a = await answer(id, { action: "amend", text: "只删 zz.txt，别碰别的", key: d.key });
  ok(a.status === 200 && a.json.action === "amend", "amend → 200");
  ok(await until(() => keysLog().at(-1) === "ENTER", 4000), "…ends with Enter");
  {
    const l = keysLog(); const i = l.lastIndexOf("TAB");
    const typed = l.slice(i + 1, -1).map((t) => t.replace(/^\$'(.*)'$/, "$1").replace(/^'(.*)'$/, "$1")).join("");
    ok(i > 0 && (typed.includes("zz.txt") || /\\u|\\x/.test(typed)), `Tab, then the text, then Enter (${l.slice(i).length} keys)`);
  }
  ok(await idleAgain(id), "idle again after the amendment");
  await press(id, "D"); d = await dialogUp(id);
  // text only with an option that opens a field: a note meant for another
  // dialog's "tell Claude" option must never ride along with an approval
  {
    const before = keysLog().length;
    a = await answer(id, { action: "option", n: 1, text: "then list the dir", key: d.key });
    ok(a.status === 409 && /opens no text field/.test(a.json.error) && a.json.dialog?.key === d.key, `option 1 (no text field) + text → 409, the dialog handed back (${a.status} "${a.json.error}")`);
    await new Promise((r) => setTimeout(r, 400));
    ok(keysLog().length === before, `…nothing typed (${keysLog().slice(before).join(",")})`);
    await answer(id, { action: "cancel", key: d.key }); await idleAgain(id);
  }
  await press(id, "W"); d = await dialogUp(id, (x) => x.options.length === 3);
  ok(d && d.options[2].text === true && !d.options[0].text, `WebFetch dialog: option 3 opens a text field (${d?.options.map((o) => !!o.text)})`);
  a = await answer(id, { action: "option", n: 3, text: "fetch the docs page instead", key: d.key });
  ok(a.status === 200, "option 3 (text field) + text → 200");
  ok(await until(() => { const l = keysLog(); const i = l.lastIndexOf("W"); return l[i + 1] === "3" && l.at(-1) === "ENTER" && l.length > i + 3; }, 4000), "digit first, then the text and Enter");
  await idleAgain(id);

  console.log("\n6. an unnumbered list moves the ❯ from where the PANE has it, then Enter");
  await press(id, "T");
  d = await dialogUp(id, (x) => x.numbered === false);
  ok(d && d.kind === "select" && d.options.length === 2 && d.options[0].selected, `folder-trust list on the wire (${d?.kind} ${d?.numbered})`);
  a = await answer(id, { action: "option", n: 2, key: d.key });
  ok(a.status === 200 && /trust this folder/.test(a.json.label), `row 2 → 200 "${a.json.label}"`);
  const afterT = () => { const l = keysLog(); return l.slice(l.lastIndexOf("T") + 1).join(","); };
  ok(await until(() => afterT() === "DOWN,ENTER", 4000), `claude got Down, Enter (${afterT()})`);
  ok(await idleAgain(id), "idle again");
  a = await answer(id, { action: "amend", text: "x", key: d.key });
  ok(a.status === 409, "amend while idle → 409");
  // the operator moves the ❯ in the terminal; the card still shows the dialog
  // it read — an answer must act on where the marker IS
  await press(id, "T"); d = await dialogUp(id, (x) => x.numbered === false);
  const trustKey = d.key, trustAt = d.at;
  await press(id, "\x1b[B");
  const moved = await dialogUp(id, (x) => x.key === trustKey && x.options[1].selected);
  ok(moved && moved.at === trustAt && !moved.options[0].selected, "↓ typed in the terminal: the wire shows the ❯ on row 2, same key, same showing");
  a = await answer(id, { action: "option", n: 1, key: trustKey });
  ok(a.status === 200 && /No, exit/.test(a.json.label), `row 1 answered from a card that saw the ❯ on row 1 → 200 "${a.json.label}"`);
  ok(await until(() => afterT() === "DOWN,UP,ENTER", 4000), `claude got ↓ (the terminal), then ↑ Enter — from the fresh read, not the stale copy (${afterT()})`);
  ok(await idleAgain(id), "idle again");

  console.log("\n6b. the same dialog drawn again right after an answer is a NEW showing");
  await press(id, "D"); d = await dialogUp(id);
  await press(id, "A");                                   // the fixture re-shows the dialog on the next answer, result line above
  a = await answer(id, { action: "option", n: 1, key: d.key });
  ok(a.status === 200, "answer 1 → 200");
  const second = await until(async () => { const s = await listed(id); const x = s?.state === "blocked" && s.dialog; return x && x.key === d.key && x.at !== d.at && !x.answeredAt ? x : null; }, 6000);
  ok(second, `the re-drawn dialog: same key, new \`at\`, not answered (${JSON.stringify((await listed(id)).dialog && { at: (await listed(id)).dialog.at, answeredAt: (await listed(id)).dialog.answeredAt })})`);
  a = await answer(id, { action: "option", n: 1, key: d.key });
  ok(a.status === 200, "…and it can be answered (200)");
  ok(await until(() => { const l = keysLog(); return l.slice(-3).join(",") === "A,1,1"; }, 4000) && await idleAgain(id), `claude got both answers (${keysLog().slice(-3).join(",")})`);

  console.log("\n6c. an answer claude never took: the same screen past the grace is answerable again");
  await press(id, "D"); d = await dialogUp(id);
  await press(id, "I");                                   // the fixture swallows the next answer
  a = await answer(id, { action: "option", n: 1, key: d.key });
  ok(a.status === 200 && (await listed(id)).dialog?.answeredAt, "answer 1 → 200, the wire says answered");
  const b1 = await answer(id, { action: "option", n: 1, key: d.key });
  ok(b1.status === 409 && /already answered/.test(b1.json.error), "right away a second answer is 409 (the keystroke may still be in flight)");
  const reopened = await until(async () => { const s = await listed(id); const x = s?.dialog; return x && x.key === d.key && !x.answeredAt && x.at !== d.at ? x : null; }, 6000);
  ok(reopened, "after the grace (1.5 s here) the unchanged screen is a new showing, not answered");
  a = await answer(id, { action: "option", n: 4, key: d.key });
  ok(a.status === 200 && await until(() => keysLog().slice(-3).join(",") === "I,1,4", 4000) && await idleAgain(id), `answerable again, claude got it (${keysLog().slice(-3).join(",")})`);

  console.log("\n6d. a failed send does not count as answered");
  await press(id, "D"); d = await dialogUp(id);
  tmuxS(["rename-session", "-t", paneOf(id), `gone-${id}`]);   // the pane is not where the route expects it: tmux fails
  a = await answer(id, { action: "cancel", key: d.key });
  tmuxS(["rename-session", "-t", `gone-${id}`, paneOf(id)]);
  ok(a.status === 500 && /tmux/.test(a.json.error) && a.json.dialog && !a.json.dialog.answeredAt, `tmux failure → 500 carrying the dialog, NOT answered (${a.status} "${a.json.error}")`);
  const errd = await until(async () => { const x = (await listed(id))?.dialog; return x && x.key === d.key && x.answerError && !x.answeredAt ? x : null; }, 6000);
  ok(errd, `the wire says why (${errd?.answerError})`);
  a = await answer(id, { action: "cancel", key: d.key });
  ok(a.status === 200 && await until(() => keysLog().at(-1) === "ESC", 4000) && await idleAgain(id), "a retry goes through (200, ESC, idle)");
  ok((await listed(id)).dialog == null, "answerError is gone with the dialog");

  console.log("\n6e. a Needs-input screen that is no dialog is counted, warned once, on the doctor row");
  await press(id, "M");
  ok(await until(async () => { const s = await listed(id); return s?.state === "blocked" && !s.dialog; }, 12000), "blocked with no dialog on the wire (the card hands over to the terminal)");
  const dr = await api("GET", "/api/doctor");
  const row = (dr.json.agents || []).find((x) => x.id === id);
  ok(row && ["yellow", "red"].includes(row.finding?.level) && /1 "Needs input" screen\(s\) the chat view could not read as a dialog/.test(row.finding.message), `doctor row not green, names the miss (${row?.finding?.level}: …${row?.finding?.message?.slice(-120)})`);
  ok(/dialog could not be parsed/.test(serverLog) && serverLog.split("dialog could not be parsed").length === 2, "server log warns once");
  await press(id, "1"); await idleAgain(id);

  console.log("\n7. validation");
  await press(id, "D"); d = await dialogUp(id);
  const bad = [
    [{ action: "nope", key: d.key }, "action"],
    [{ action: "option", n: 1 }, "key missing"],
    [{ action: "option", n: 1, key: "zz" }, "key shape"],
    [{ action: "option", key: d.key }, "n missing"],
    [{ action: "option", n: 0, key: d.key }, "n 0"],
    [{ action: "option", n: "1", key: d.key }, "n string"],
    [{ action: "amend", key: d.key }, "amend without text"],
    [{ action: "amend", text: "a\nb", key: d.key }, "text with a newline"],
    [{ action: "option", n: 1, text: "x".repeat(501), key: d.key }, "text too long (send-keys -l is reliable only for short text)"],
    [{ action: "option", n: 1, key: d.key, at: 5 }, "at not a string"],
  ];
  for (const [body, what] of bad) { const x = await answer(id, body); ok(x.status === 400, `${what} → 400 (${x.status})`); }
  a = await answer(id, { action: "option", n: 9, key: d.key });
  ok(a.status === 409 && /no option 9/.test(a.json.error), `option 9 of 4 → 409 (${a.status})`);
  const amendTrust = await (async () => { await answer(id, { action: "cancel", key: d.key }); await idleAgain(id); await press(id, "T"); const t = await dialogUp(id, (x) => x.numbered === false); return answer(id, { action: "amend", text: "x", key: t.key }); })();
  ok(amendTrust.status === 409 && /cannot be amended/.test(amendTrust.json.error), `amend on a dialog without Tab → 409 (${amendTrust.status})`);
  const na = await fetch(`${BASE}/api/sessions/${id}/dialog/answer`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "cancel", key: d.key }) });
  ok(na.status === 401 || na.status === 403, `no token → ${na.status}`);

  console.log("\n9. legacy /message (hadron message) never types into a dialog");
  await press(id, "1"); await idleAgain(id);              // the trust list from 7 answered
  await press(id, "D"); d = await dialogUp(id);
  let n0 = keysLog().length;
  let m = await api("POST", `/api/sessions/${id}/message`, { text: "hello world" });
  ok(m.status === 409 && /agent is showing a dialog \(Needs input\) — not sent/.test(m.json.error), `POST /message with the dialog up → 409 (${m.status} "${m.json?.error}")`);
  await sleep(600);
  ok(keysLog().length === n0, `…nothing was typed (${keysLog().slice(n0).join(",")})`);
  m = await api("POST", `/api/sessions/${id}/message`, { text: "hello world", force: true });
  ok(m.status === 409 && /showing a dialog/.test(m.json.error), `force does not answer a dialog either → 409 (${m.status})`);
  {
    const cliEnv = { ...process.env, HADRON_PORT: String(PORT), HADRON_TOKEN: TOKEN };
    delete cliEnv.TMUX; delete cliEnv.TMUX_PANE;
    let out = "", code = 0;
    try { out = execFileSync("node", [join(REPO, "bin", "hadron.js"), "message", id, "queued by the cli", "--raw"], { env: cliEnv, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }); }
    catch (e) { code = e.status; out = String(e.stderr || "") + String(e.stdout || ""); }
    ok(code === 0 && /^queued for .*nothing was typed/.test(out.trim()), `\`hadron message\` with a dialog up: queued, exit 0 (${code}: ${out.trim().slice(0, 160)})`);
  }
  await sleep(2500);
  ok(keysLog().length === n0, `…still nothing typed after POST, force and the CLI — two dispatcher ticks later (${keysLog().slice(n0).join(",")})`);
  ok(d.key === (await listed(id)).dialog?.key && (await listed(id)).state === "blocked", "the dialog is still up, unanswered");
  ok(((await listed(id)).outbox || []).filter((e) => e.state === "queued").length === 1, "the CLI's message is one queued outbox entry");
  await press(id, "4");
  // the answer ("4"), then the queued message by itself — once, with its Enter
  const sinceAnswer = () => keysLog().slice(n0 + 1);
  ok(await until(() => sinceAnswer().at(-1) === "ENTER" && typedText(sinceAnswer().slice(0, -1)) === "queued by the cli", 15000), `the dialog answered → the queued message is typed and submitted with no one's Enter (${typedText(sinceAnswer())})`);
  await sleep(2500);
  ok(sinceAnswer().filter((k) => k === "ENTER").length === 1 && typedText(sinceAnswer().slice(0, -1)) === "queued by the cli", `…exactly once (${typedText(sinceAnswer())})`);
  await idleAgain(id); n0 = keysLog().length;
  m = await api("POST", `/api/sessions/${id}/message`, { text: "hello world" });
  ok(m.status === 200 && m.json.ok, `once the dialog is gone the same message is delivered (${m.status})`);
  ok(await until(() => keysLog().at(-1) === "ENTER" && typedText(keysLog().slice(n0, -1)) === "hello world", 4000), `claude got "hello world" + Enter (${typedText(keysLog().slice(n0, -1))})`);
  await idleAgain(id);

  console.log("\n10. a dialog that comes up while the text lands gets no Enter");
  await press(id, "P"); await until(() => keysLog().at(-1) === "P", 3000); n0 = keysLog().length; // the fixture draws the dialog on the next printable key
  m = await api("POST", `/api/sessions/${id}/message`, { text: "hello again" });
  ok(m.status === 409 && m.json.pasted === true && /pasted but Enter was not sent: agent is showing a dialog \(Needs input\)/.test(m.json.error), `legacy → 409 pasted:true (${m.status} "${m.json?.error}")`);
  ok(!keysLog().slice(n0).includes("ENTER") && typedText(keysLog().slice(n0)) === "hello again", `…the text went in, no Enter (${keysLog().slice(n0).join(",")})`);
  await dialogUp(id); await press(id, "4"); await idleAgain(id);
  await press(id, "P"); await until(() => keysLog().at(-1) === "P", 3000); n0 = keysLog().length;
  m = await api("POST", `/api/sessions/${id}/message`, { text: "one more", requestId: "dlg-held-1", when: "auto" });
  ok(m.status === 409 && m.json.entry?.state === "uncertain" && /Enter was not sent: agent is showing a dialog/.test(m.json.entry?.error || ""), `outbox entry → uncertain, Enter not sent (${m.status} ${m.json?.entry?.state} "${m.json?.entry?.error}")`);
  ok(!keysLog().slice(n0).includes("ENTER"), `…no Enter reached claude (${keysLog().slice(n0).join(",")})`);
  await dialogUp(id); await press(id, "4"); await idleAgain(id);
  await api("DELETE", `/api/sessions/${id}/outbox/dlg-held-1`);
  n0 = keysLog().length;
  m = await api("POST", `/api/sessions/${id}/message`, { text: "and again", requestId: "dlg-ok-1", when: "auto" });
  ok(m.status === 200 && m.json.entry?.state === "handed" && await until(() => keysLog().at(-1) === "ENTER", 4000), `at the prompt the outbox entry is handed with its Enter (${m.status} ${m.json?.entry?.state})`);
  await idleAgain(id);

  console.log("\n11. the review trigger (/hadron-review) is not typed into a dialog");
  writeFileSync(join(WS, "notes.md"), "# notes\n\nsome text\n");
  await press(id, "D"); d = await dialogUp(id); n0 = keysLog().length;
  ok((await api("POST", `/api/sessions/${id}/annotations`, { path: "notes.md", body: "tighten this" })).status === 201, "a comment is drafted");
  const sent = await api("POST", `/api/sessions/${id}/annotations/send`);
  ok(sent.status === 200 && sent.json.sent === 1 && /showing a dialog \(Needs input\) — nothing was typed/.test(sent.json.dispatchError || ""), `send → batch committed + dispatchError (${sent.status} "${sent.json?.dispatchError}")`);
  await sleep(500);
  ok(keysLog().length === n0 && (await listed(id)).dialog?.key === d.key, `…nothing typed, the dialog still up (${keysLog().slice(n0).join(",")})`);
  await press(id, "4"); await idleAgain(id); n0 = keysLog().length;
  const rd = await api("POST", `/api/sessions/${id}/annotations/retry-dispatch`);
  ok(rd.status === 200 && rd.json.ok === true, `retry at the prompt → ok (${rd.status} ${JSON.stringify(rd.json).slice(0, 100)})`);
  ok(await until(() => keysLog().at(-1) === "ENTER" && typedText(keysLog().slice(n0, -1)) === "/hadron-review", 4000), `claude got /hadron-review + Enter (${typedText(keysLog().slice(n0, -1))})`);
  await idleAgain(id);

  console.log("\n12. autostart waits for claude's empty prompt — a folder-trust screen never gets the task");
  const TASK = "list the files please";
  const t1 = await api("POST", "/api/sessions", { name: "dl-trust", cwd: join(WS, "a1"), launchCommand: "cc-trust", group: "Workers", autostart: true, task: TASK });
  const t2 = await api("POST", "/api/sessions", { name: "dl-stuck", cwd: join(WS, "a1"), launchCommand: "cc-stuck", group: "Workers", autostart: true, task: TASK });
  ok(t1.status === 201 && t2.status === 201, "two agents created on a launcher whose claude starts at the folder-trust list");
  const tid = t1.json.id, sid = t2.json.id;
  for (const x of [tid, sid]) tmuxSafe(["resize-window", "-t", paneOf(x), "-x", "130", "-y", "40"]);
  ok(await until(() => paneCmd(tid) === "claude" && paneCmd(sid) === "claude", 15000), "both fixtures run as claude");
  await sleep(5000);                                       // the old blind autostart typed at 4 s
  ok(keysLog(LOG_TRUST).length === 0 && keysLog(LOG_STUCK).length === 0, `5 s in, nothing was typed into either trust screen (${keysLog(LOG_TRUST).join(",")} | ${keysLog(LOG_STUCK).join(",")})`);
  await press(tid, "1");                                   // the operator answers the trust list in the terminal
  ok(await until(() => keysLog(LOG_TRUST).at(-1) === "ENTER" && typedText(keysLog(LOG_TRUST).slice(1, -1)) === TASK, 6000), `answered: the task follows once the prompt is up (${keysLog(LOG_TRUST).join(",").slice(0, 80)})`);
  ok(await until(() => /\[autostart\] .*dl-stuck|\[autostart\] [a-z0-9-]*: claude was showing a dialog/.test(serverLog), 20000), "never answered: the wait ends with one log line");
  ok(keysLog(LOG_STUCK).length === 0, "…and the task was never typed into it");
  const drow = ((await api("GET", "/api/doctor")).json.agents || []).find((x) => x.id === sid);
  ok(drow && drow.finding?.level !== "green" && /autostart: claude was showing a dialog \(folder trust or a permission\?\) within 15 s — the task was not typed/.test(drow.finding?.message || ""), `doctor row says so (${drow?.finding?.level}: …${drow?.finding?.message?.slice(-140)})`);
  ok(serverLog.split("[autostart]").length === 2, "warned once");

  console.log("\n13. text in claude's input box is the message, never a dialog (bypass footer, wrapped / multi-line / numbered / quoted)");
  const c1 = await api("POST", "/api/sessions", { name: "dl-comp", cwd: join(WS, "a1"), launchCommand: "cc-comp", group: "Workers", autostart: true });
  ok(c1.status === 201, "an agent whose claude shows its input box under the bypass-permissions footer");
  const cid = c1.json.id;
  tmuxSafe(["resize-window", "-t", paneOf(cid), "-x", "130", "-y", "40"]);
  ok(await until(() => paneCmd(cid) === "claude", 15000), "the fixture runs as claude");
  ok(await until(async () => (await listed(cid))?.state === "idle", 12000), "read idle at the empty box");
  const submits = () => keysLog(LOG_COMP).filter((t) => t.startsWith("SUBMIT=")).map((t) => Buffer.from(t.slice(7), "base64").toString("utf-8"));
  const CASES = {
    wrapped: "please look at the deploy script and tell me why the staging restart takes ninety seconds when it used to take ten",
    multiline: "first line of the brief\n  an indented second line\nthird line",
    numbered: "1. rename foo to bar\n2. rename baz to qux",
    quoted: "claude asked me this:\nDo you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel · Tab to amend",
  };
  const me = (await listed(id));
  const senderPane = tmuxSafe(["display-message", "-t", paneOf(id), "-p", "#{pane_id}"]);
  const cliIn = { ...process.env, HADRON_PORT: String(PORT), HADRON_TOKEN: TOKEN, TMUX: `${SOCK},0,0`, TMUX_PANE: senderPane };
  let rq = 0;
  for (const [label, text] of Object.entries(CASES)) {
    for (const via of ["outbox", "legacy", "cli"]) {
      await until(async () => (await listed(cid))?.state === "idle", 8000);
      const n0 = submits().length;
      let want = text, r;
      if (via === "outbox") r = await api("POST", `/api/sessions/${cid}/message`, { text, requestId: `comp-${++rq}`, when: "auto" });
      else if (via === "legacy") r = await api("POST", `/api/sessions/${cid}/message`, { text });
      else {
        want = `[hadron message from ${me.name} (${me.id})]\n${text}`;
        let code = 0, out = "";
        try { out = execFileSync("node", [join(REPO, "bin", "hadron.js"), "message", cid, text], { env: cliIn, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }); }
        catch (e) { code = e.status; out = String(e.stderr || "") + String(e.stdout || ""); }
        r = { status: code === 0 ? 200 : 409, json: { error: out.trim().slice(0, 160) } };
      }
      // an outbox entry may wait a tick for the launch to let go of the pane (202 queued, no error)
      const okStatus = r.status === 200 ? (via !== "outbox" || r.json.entry?.state === "handed") : (via === "outbox" && r.status === 202 && !r.json.entry?.error);
      const got = await until(() => submits().length > n0 && submits().slice(n0), 5000);
      await sleep(400);
      ok(okStatus && submits().length === n0 + 1 && submits()[n0] === want,
        `${label} via ${via}: delivered and submitted exactly once (${r.status} ${r.json?.entry?.state || ""} ${r.json?.error || r.json?.entry?.error || ""} | ${JSON.stringify(got || [])})`);
    }
  }
  {
    const r = await api("POST", `/api/sessions/${cid}/message`, { text: CASES.quoted, enter: false });
    ok(r.status === 200, `the quoted dialog left in the box (no Enter) → 200 (${r.status})`);
    await sleep(3000);
    const s = await listed(cid);
    ok(s.state === "idle" && !s.dialog, `…the agent still reads idle with no card while the box holds it (${s.state} ${s.dialog?.kind || ""})`);
    const n0 = submits().length;
    tmuxS(["send-keys", "-t", paneOf(cid), "Enter"]);
    ok(await until(() => submits().length === n0 + 1, 4000) && submits()[n0] === CASES.quoted, "the operator's Enter submits it once");
  }
  {
    const n0 = submits().length;
    const r = await api("POST", `/api/sessions/${cid}/message`, { text: "x", requestId: "comp-now", when: "now" });
    ok(r.status === 200 && await until(() => submits().length === n0 + 1, 4000), `when:"now" at the box → handed and submitted (${r.status})`);
  }

  console.log("\n13b. a named session's box (labelled top border, ctrl+g hint on the statusline) gets its Enter; a dialog-looking frame that clears is re-read");
  {
    const mk = async (name, launcher) => {
      const r = await api("POST", "/api/sessions", { name, cwd: join(WS, "a1"), launchCommand: launcher, group: "Workers", autostart: true });
      const aid = r.json.id;
      tmuxSafe(["resize-window", "-t", paneOf(aid), "-x", "130", "-y", "40"]);
      await until(() => paneCmd(aid) === "claude", 15000);
      return (await until(async () => (await listed(aid))?.state === "idle", 12000)) ? aid : null;
    };
    const subs = (file) => keysLog(file).filter((t) => t.startsWith("SUBMIT=")).map((t) => Buffer.from(t.slice(7), "base64").toString("utf-8"));
    const cli = (aid, text) => {
      let code = 0, out = "";
      try { out = execFileSync("node", [join(REPO, "bin", "hadron.js"), "message", aid, text, "--raw"], { env: cliIn, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }); }
      catch (e) { code = e.status; out = String(e.stderr || "") + String(e.stdout || ""); }
      return { code, out: out.trim().slice(0, 160) };
    };
    const nid = await mk("dl-named", "cc-named");
    ok(!!nid, "a claude whose box is a named session's reads idle");
    const brief = "please pick this up:\n- the phone build is at /tmp/app.apk\n- version 0.1.4\nthanks";
    const logAt = serverLog.length;
    for (const via of ["cli", "legacy", "outbox"]) {
      await until(async () => (await listed(nid))?.state === "idle", 8000);
      const n0 = subs(LOG_NAMED).length;
      let r;
      if (via === "cli") { const c = cli(nid, brief); r = { status: c.code === 0 && /^(delivered|queued for)/.test(c.out) ? 200 : 409, json: { error: c.out } }; }
      else if (via === "legacy") r = await api("POST", `/api/sessions/${nid}/message`, { text: brief });
      else r = await api("POST", `/api/sessions/${nid}/message`, { text: brief, requestId: "named-1", when: "auto" });
      await until(() => subs(LOG_NAMED).length > n0, 12000);
      await sleep(400);
      ok(r.status === 200 && subs(LOG_NAMED).length === n0 + 1 && subs(LOG_NAMED)[n0] === brief, `a multi-line message via ${via}: delivered with its Enter, once (${r.status} ${r.json?.error || r.json?.entry?.state || ""})`);
    }
    {
      const s = await listed(nid);
      ok(s.state !== "blocked" && !s.dialog, `…and the agent never reads blocked over it (${s.state})`);
      ok(!/Enter not sent|read as a dialog/.test(serverLog.slice(logAt)), "no hold and no re-read was needed");
    }
    const fid = await mk("dl-flash", "cc-flash");
    ok(!!fid, "a claude that shows a dialog-looking frame for 1.2 s after a paste reads idle");
    for (const via of ["legacy", "outbox"]) {
      await until(async () => (await listed(fid))?.state === "idle", 8000);
      const n0 = subs(LOG_FLASH).length, at = serverLog.length, text = `after the flash, ${via}`;
      const r = await api("POST", `/api/sessions/${fid}/message`, via === "outbox" ? { text, requestId: "flash-1", when: "now" } : { text });
      await sleep(600);
      ok(r.status === 200 && subs(LOG_FLASH).length === n0 + 1 && subs(LOG_FLASH)[n0] === text, `via ${via}: the frame cleared on a later read → Enter sent, submitted once (${r.status} ${r.json?.error || ""})`);
      ok(/\[message\] \S+: the screen read as a dialog \((verdict|parse|hint)\) after the paste and read clear twice in a row by read \d — Enter sent/.test(serverLog.slice(at)), "…and server.log names the rule and the read, not the screen");
      ok(!serverLog.slice(at).includes("Do you want to proceed"), "…no screen text in the log");
    }
    {
      // The CLI: delivered at once, or queued while the detector still reads the
      // frame — either way submitted once with nobody's Enter.
      await until(async () => (await listed(fid))?.state === "idle", 8000);
      const n0 = subs(LOG_FLASH).length, text = "after the flash, cli";
      const c = cli(fid, text);
      await until(() => subs(LOG_FLASH).length > n0, 15000);
      await sleep(2500);
      ok(c.code === 0 && /^(delivered|queued for)/.test(c.out) && subs(LOG_FLASH).length === n0 + 1 && subs(LOG_FLASH)[n0] === text, `via cli: exit 0 and submitted once with no manual Enter (${c.code} ${c.out.slice(0, 40)})`);
    }
  }

  console.log("\n14. autostart: a kind-less launcher running claude waits for the prompt; pending until typed; a respawned id never gets the old task");
  const nk = await api("POST", "/api/sessions", { name: "dl-nokind", cwd: join(WS, "a1"), launchCommand: "cc-nokind", group: "Workers", autostart: true, task: "nokind task" });
  ok(nk.status === 201, "an agent on a launcher with no kind, its claude at the folder-trust list");
  const nkid = nk.json.id;
  tmuxSafe(["resize-window", "-t", paneOf(nkid), "-x", "130", "-y", "40"]);
  ok(await until(() => paneCmd(nkid) === "claude", 15000), "the fixture runs as claude");
  await sleep(6000);                                       // the blind kind-less path typed at 4 s
  ok(keysLog(LOG_NK).length === 0, `6 s in, nothing was typed into the trust list (${keysLog(LOG_NK).join(",").slice(0, 80)})`);
  ok(onDisk(nkid).autostartPending === true && onDisk(nkid).autostartedAt === undefined, "the record says the task is pending, not started");
  await press(nkid, "1");
  ok(await until(() => keysLog(LOG_NK).at(-1) === "ENTER" && typedText(keysLog(LOG_NK).slice(1, -1)) === "nokind task", 8000), `answered: the task follows (${keysLog(LOG_NK).join(",").slice(0, 80)})`);
  ok(await until(() => { const d = onDisk(nkid); return d.autostartedAt && d.autostartPending === undefined; }, 3000), "typed: autostartedAt stamped, autostartPending gone");
  const stuck = onDisk(sid);
  ok(stuck.autostartPending === true && stuck.autostartedAt === undefined, "the never-answered agent of 12 keeps autostartPending on its record, no autostartedAt");
  ok((await api("DELETE", `/api/sessions/${sid}`)).status === 200 && onDisk(sid).archived === true, "…archived with it");
  const rst = await api("POST", `/api/sessions/${sid}/restore`);
  ok(rst.status === 200 && onDisk(sid).autostartPending === undefined, `restored: autostartPending gone, the doctor note with it (${rst.status}, ${onDisk(sid).autostartPending})`);

  const re1 = await api("POST", "/api/sessions", { name: "dl-re", cwd: join(WS, "a1"), launchCommand: "cc-re1", group: "Workers", autostart: true, task: "old task" });
  ok(re1.status === 201, 'spawn dl-re with "old task" (claude at the trust list)');
  const reid = re1.json.id;
  ok(await until(() => paneCmd(reid) === "claude", 15000), "…its claude is up");
  await sleep(1500);
  ok((await api("DELETE", `/api/sessions/${reid}?force=true`)).status === 200, "force delete while its autostart waits");
  const re2 = await api("POST", "/api/sessions", { name: "dl-re", cwd: join(WS, "a1"), launchCommand: "cc-re2", group: "Workers", autostart: true, task: "new task" });
  ok(re2.status === 201 && re2.json.id === reid, `spawned again under the same id (${re2.json?.id})`);
  tmuxSafe(["resize-window", "-t", paneOf(reid), "-x", "130", "-y", "40"]);
  ok(await until(() => paneCmd(reid) === "claude", 15000), "…the new claude is up");
  await press(reid, "1");
  ok(await until(() => keysLog(LOG_RE2).at(-1) === "ENTER" && typedText(keysLog(LOG_RE2).slice(1, -1)) === "new task", 8000), `the new agent gets its own task (${keysLog(LOG_RE2).join(",").slice(0, 80)})`);
  await sleep(3000);
  ok(!typedText(keysLog(LOG_RE2)).includes("old") && keysLog(LOG_RE2).filter((t) => t === "ENTER").length === 1, `…once, and the old task never reached it (${typedText(keysLog(LOG_RE2)).slice(0, 80)})`);
  ok(keysLog(LOG_RE1).length === 0, "the deleted agent's claude got nothing either");

  console.log("\n15. /interrupt refuses a Needs-input screen the parser cannot read and stops a retry banner; the review trigger reads the screen before its Enter");
  await idleAgain(id);
  await press(id, "M");
  ok(await until(async () => (await listed(id))?.state === "blocked", 8000), "a y/n question with no option list reads blocked");
  let n1 = keysLog().length, ir = null;
  for (let i = 0; i < 5; i++) {                            // the detector reads blocked again a tick later
    await api("PATCH", `/api/sessions/${id}`, { state: "working" });
    ir = await api("POST", `/api/sessions/${id}/interrupt`);
    if (!/nothing to stop/.test(ir.json?.error || "")) break;
  }
  await sleep(400);
  ok(ir.status === 409 && /asking something/.test(ir.json?.error || "") && !keysLog().slice(n1).includes("ESC"), `the detector a tick behind (working) → 409, no Escape (${ir.status} "${ir.json?.error}" | ${keysLog().slice(n1).join(",")})`);
  await press(id, "1"); await idleAgain(id);
  // A block that is no dialog (claude's API retry banner): ■ stops it.
  await press(id, "R");
  ok(await until(async () => (await listed(id))?.blockReason === "API error", 8000), "the retry banner reads blocked · API error");
  ir = await api("POST", `/api/sessions/${id}/interrupt`);
  ok(ir.status === 409 && /nothing to stop — the agent is blocked \(API error\)/.test(ir.json?.error || ""), `read blocked → 409 naming the reason (${ir.status} "${ir.json?.error}")`);
  n1 = keysLog().length;
  for (let i = 0; i < 5; i++) {
    await api("PATCH", `/api/sessions/${id}`, { state: "working" });
    ir = await api("POST", `/api/sessions/${id}/interrupt`);
    if (!/nothing to stop/.test(ir.json?.error || "")) break;
  }
  ok(ir.status === 200 && await until(() => keysLog().slice(n1).includes("ESC"), 3000), `the cached state working, the screen a retry banner (no dialog) → 200 and one Escape (${ir.status} "${ir.json?.error || ""}" | ${keysLog().slice(n1).join(",")})`);
  await idleAgain(id);
  await press(id, "P"); await until(() => keysLog().at(-1) === "P", 3000); n1 = keysLog().length;
  ok((await api("POST", `/api/sessions/${id}/annotations`, { path: "notes.md", body: "and this" })).status === 201, "another comment is drafted");
  const sent2 = await api("POST", `/api/sessions/${id}/annotations/send`);
  ok(sent2.status === 200 && /typed but the agent is showing a dialog .* so Enter was not sent/.test(sent2.json.dispatchError || ""), `a dialog that came up while the trigger was typed → dispatchError (${sent2.status} "${sent2.json?.dispatchError}")`);
  await sleep(500);
  ok(!keysLog().slice(n1).includes("ENTER"), `…no Enter reached the dialog (${keysLog().slice(n1).join(",")})`);
  await press(id, "4"); await idleAgain(id);

  console.log("\n8. hygiene");
  ok(!serverLog.includes(TOKEN), "server log carries no token");
  ok(onDisk(id).dialog === undefined, "still nothing on the record");
}

try {
  await main();
} catch (e) {
  failed++; console.error(`  ✗ unexpected: ${e.stack || e}`);
} finally {
  if (failed) console.error(serverLog.split("\n").filter((l) => /autostart|outbox|resume|\[message/.test(l)).slice(-30).join("\n"));
  await killServer();
  tmuxSafe(["kill-server"]);
  // The fixture's processes may still be writing into T for a moment after their
  // tmux server is gone (ENOTEMPTY): retry for a while, then leave it with a note —
  // a temp folder left behind is no test failure.
  for (let i = 0, end = Date.now() + 5000; ; i++) {
    try { rmSync(T, { recursive: true, force: true, maxRetries: 5 }); break; } catch (e) {
      if (Date.now() > end) { console.warn(`  (could not remove ${T}: ${e.code})`); break; }
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
