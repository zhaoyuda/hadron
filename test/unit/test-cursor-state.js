/**
 * Cursor backend (cursor-agent) — the screen reader, process identity, the
 * paste guard and the reducer's handling of a cursor snap.
 *
 * Fixtures in fixtures/cursor/ are real `tmux capture-pane -p` captures of
 * cursor-agent 2026.11.x (OCI, 2026-11-15 and 2026-11-23): trust box, fresh and
 * follow-up composers, a typed draft, a turn running, the approval box (with a
 * right-aligned hint under it), a mid-turn follow-up, the prompt put back after
 * Ctrl+C, and a bad --model (cursor-agent printed its model list and exited:
 * nothing it would draw as its own screen → "unknown").
 *
 * grok-*.txt are Grok Build 2.0.13 captures (cursor-agent's successor, OCI
 * 2026-12-05, launched --no-alt-screen): sign-in chooser and browser wait, the
 * fresh / idle / drafted box composer, a turn thinking and waiting, the
 * permission dialog (rm), the ask_user_question dialog, the prompt after a
 * rejected permission, the question dialog after Esc (focus left it: "Tab:question"),
 * a permission-rule approval with the "← widen scope" line and options 2-4 + a keyless row.
 *
 * Run: node test/unit/test-cursor-state.js
 */
import { readFileSync, mkdtempSync, writeFileSync, chmodSync, mkdirSync, rmSync, symlinkSync } from "fs";
import { join, dirname, relative } from "path";
import { tmpdir } from "os";
import { fileURLToPath } from "url";
import { detectCursorState, cursorUnderPid, cursorPasteHold, resolveCursorAgent, cursorCmdCandidate, CURSOR_CMD_RE, cursorDialect, launcherDialect, grokTitle, grokTitleHold, grokHoldApplies, GROK_BLINK_HOLD_MS } from "../../server/cursor-state.js";
import { nextState, StateDetector, CURSOR_UNKNOWN_POLLS } from "../../server/state-detector.js";
import { firedWarnings, resetWarnOnce } from "../../server/log.js";

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.error(`  ✗ ${msg}`); }
}
const here = dirname(fileURLToPath(import.meta.url));
const fx = (name) => readFileSync(join(here, "fixtures", "cursor", `${name}.txt`), "utf8").split("\n");
const read = (name) => detectCursorState(fx(name));

console.log("\n── screens ──");
{
  const s = read("01-trust");
  ok(s.state === "blocked" && s.cursorDialog?.kind === "trust" && s.blockReason === "Needs input", "trust box → blocked (trust)");
}
{
  const s = read("02-idle");
  ok(s.state === null && s.promptVisible, "fresh composer → at the prompt");
  ok(s.composer?.empty === true && s.composer.text === "Plan, search, build anything", "fresh placeholder reads as an empty box");
}
{
  const s = read("04-typed");
  ok(s.state === null && s.composer?.empty === false && /^Fix the bug in calc\.py/.test(s.composer.text), "typed draft → at the prompt, box NOT empty, text read");
}
{
  const s = read("05-run-1");
  ok(s.state === "working" && !s.stale, "\"ctrl+c to stop\" on the composer row → working (strong)");
  ok(s.composer?.empty === true, "the box under a running turn is empty (follow-up placeholder)");
}
{
  const s = read("05-run-2");
  ok(s.state === "working" && s.footer?.model === "Auto" && s.footer.contextPct === 5, "working with the footer → model Auto, context 5%");
}
{
  const s = read("05-run-10");
  ok(s.state === null && s.composer?.empty && s.footer?.contextPct === 5, "turn over → at the prompt, empty box, footer read");
}
{
  const s = read("07-perm-1");
  ok(s.state === "working" && s.stale === true, "a spinner above the composer without the stop hint → working, stale (content decides)");
}
{
  const s = read("10-pasted");
  ok(s.state === null && s.composer?.empty === false && /pong/.test(s.composer.text), "pasted, not yet sent → box holds text");
}
{
  const s = read("12-perm-1");
  ok(s.state === "blocked" && s.cursorDialog?.kind === "approval", "approval box with a right-aligned hint under it → blocked (approval)");
  const opts = s.cursorDialog?.options || [];
  ok(opts.length >= 2 && opts.filter((o) => o.selected).length === 1, "approval options read, exactly one selected");
  ok(opts.some((o) => o.key === "y") && opts.some((o) => /esc/.test(o.key)), "option keys read (y … esc or n)");
}
{
  const s = read("v0-04-working");
  ok(s.state === "blocked" && s.cursorDialog?.kind === "approval" && /\?$/.test(s.cursorDialog.question || ""), "v0 approval → blocked with its question");
}
{
  const s = read("v0-05-midturn-enter");
  ok(s.state === "working" && s.composer?.empty === true, "mid-turn follow-up queued → still working, box empty");
}
{
  const s = read("v0-17-ctrlc-working");
  ok(s.state === null && s.composer?.empty === false, "Ctrl+C put the prompt back in the box → at the prompt with text (not empty)");
}
{
  const s = read("v0-20-badmodel");
  ok(s.state === "unknown", "bad --model (model list printed) → unknown");
}
ok(detectCursorState([]).state === "unknown" && detectCursorState(["", "  "]).state === "unknown", "blank pane → unknown");
ok(detectCursorState(fx("05-run-1"), { altScreen: true }).altScreen === true, "alt screen → editor (working), never read as a composer");
{
  // A ghost: an old composer row with the stop hint far above, a shell prompt at the bottom.
  const lines = [...fx("05-run-1"), ...Array(20).fill("some output line"), "$ "];
  ok(detectCursorState(lines).state === "unknown", "a composer row above the bottom window is a ghost → unknown");
}

{
  // A long command wraps between the box's ──── rule and "Run this command?",
  // pushing the rule 30+ rows above the bottom: anchored on the options instead.
  const lines = fx("12-perm-1"), cmd = lines.findIndex((l) => /^[─━]{20,}\s*$/.test(l)) + 1; // the box's "$  mkdir …" row
  const long = [...lines.slice(0, cmd + 1), ...Array.from({ length: 40 }, (_, i) => `  && echo step ${i} > /tmp/out-${i}.txt`), ...lines.slice(cmd + 1)];
  const s = detectCursorState(long);
  ok(s.state === "blocked" && s.cursorDialog?.kind === "approval" && s.cursorDialog.question === "Run this command?" && s.cursorDialog.options.length === 4,
    `approval box under a 40-row command → blocked approval with its question and 4 options (${s.state}/${s.cursorDialog?.kind})`);
  const opt = (re) => lines.findIndex((l) => re.test(l));
  const wrapLast = lines.slice(); wrapLast.splice(opt(/Skip & tell/), 1, "    Skip & tell the agent what to do", "    instead (esc or n)");
  const w1 = detectCursorState(wrapLast).cursorDialog;
  ok(w1?.kind === "approval" && w1.options.length === 4 && w1.options[3].label === "Skip & tell the agent what to do instead (esc or n)" && w1.options[3].key === "esc or n",
    "the last option wrapped on a narrow pane → still the approval, its label joined");
  const wrapMid = lines.slice(); wrapMid.splice(opt(/Add Shell\(rm\)/), 1, "    Add Shell(mkdir, touch, rm) to", "    allowlist? (tab)");
  const w2 = detectCursorState(wrapMid).cursorDialog;
  ok(w2?.kind === "approval" && w2.options.length === 4 && w2.options[1].key === "tab" && w2.question === "Run this command?", "a middle option wrapped → 4 options, the question kept");
  const wrapSel = lines.slice(); wrapSel.splice(opt(/→ Run \(once\)/), 1, "  → Run (once) and", "    report back (y)");
  const w3 = detectCursorState(wrapSel).cursorDialog;
  ok(w3?.options[0].selected && w3.options[0].label === "Run (once) and report back (y)", "the marked option wrapped → still the selected one");
  const bare = lines.slice(); bare.splice(opt(/Add Shell\(rm\)/), 1, "    Add Shell(mkdir, touch, rm) to allowlist?", "    (tab)");
  const w4 = detectCursorState(bare).cursorDialog;
  ok(w4?.options.length === 4 && w4.options[1].label === "Add Shell(mkdir, touch, rm) to allowlist? (tab)" && w4.question === "Run this command?", "a key wrapped alone onto its own row → joined to its \"…?\" first part");
  const gap = lines.slice(); gap.splice(opt(/Run Everything/), 0, "");
  ok(detectCursorState(gap).cursorDialog?.options.length === 4, "a blank row between options → still the approval");
  const cmdRow = lines.findIndex((l) => /^[─━]{20,}\s*$/.test(l)) + 1;
  const pwd = lines.slice(); pwd.splice(cmdRow + 1, 0, "    && cd $(pwd)", "    && grep -c '(y)' log && echo (n)");
  const p1 = detectCursorState(pwd).cursorDialog;
  ok(p1?.kind === "approval" && p1.options.length === 4 && p1.question === "Run this command?", "a command row ending in \"(n)\" / \"(pwd)\" → never an option, the box still read");
  const arrow = lines.map((l) => l.replace("→ Run (once)", "  Run (once)").replace("  Run Everything", "→ Run Everything"));
  arrow.splice(cmdRow + 1, 0, "    → echo done");
  const a1 = detectCursorState(arrow).cursorDialog;
  ok(a1?.options.length === 4 && a1.options.filter((o) => o.selected).length === 1 && a1.options[2].selected && a1.options[0].label === "Run (once) (y)",
    "a \"→\" row in the command, selection on option 3 → one selected option, labels clean");
  const unmarked = long.map((l) => l.replace(/→ Run \(once\)/, "  Run (once)"));
  ok(detectCursorState(unmarked).cursorDialog?.kind !== "approval", "…no option marked → not an approval");
}

console.log("\n── Grok Build screens ──");
{
  const s = read("grok-signin-menu");
  ok(s.state === "blocked" && s.blockReason === "Login needed" && s.cursorDialog?.kind === "login", "sign-in chooser → blocked Login needed");
  ok(read("grok-signin-wait").blockReason === "Login needed", "browser sign-in wait → Login needed");
  ok(detectCursorState(fx("grok-signin-menu"), { altScreen: true }).blockReason === "Login needed", "…read on the alternate screen too (a hand-started grok)");
}
{
  // Grok 2.0.13's trust screen, captured live in a 46-row pane: the question is
  // centred, the key after the label ("Yes, proceed      y"), the version footer
  // 27 rows below on the bottom row.
  const s = read("grok-trust");
  ok(s.state === "blocked" && s.blockReason === "Needs input" && s.cursorDialog?.kind === "trust" && s.dialect === "grok", "grok trust screen (2.0.13, label then key, footer far below) → blocked trust");
  ok(detectCursorState(fx("grok-trust"), { altScreen: true }).cursorDialog?.kind === "trust", "…on the alternate screen too");
  ok(/trust/.test(cursorPasteHold(s) || ""), "…and a paste is held");
  const lines = fx("grok-trust"), yes = lines.findIndex((l) => /Yes, proceed/.test(l)), no = lines.findIndex((l) => /No, quit/.test(l));
  const keyFirst = lines.slice(); keyFirst[yes] = "   y Yes, proceed"; keyFirst[no] = "   n No, quit"; keyFirst.splice(no + 1, 0, "   Enter or y to trust | n or Esc to quit");
  ok(detectCursorState(keyFirst).cursorDialog?.kind === "trust", "key before the label + the hint row → trust as well");
  const below = lines.slice(); below[no + 3] = "  some other output under the options";
  ok(detectCursorState(below).cursorDialog?.kind !== "trust", "anything else under the options → not the trust screen");
  const marked = lines.slice(); marked[no] = marked[no].replace("No, quit", "❯ No, quit");
  ok(detectCursorState(marked).cursorDialog?.kind === "trust", "a selection glyph on the no-row → still trust");
  const twice = [...lines.slice(0, 5), "  Do you trust the contents of this directory?", ...lines.slice(5)];
  ok(detectCursorState(twice).cursorDialog?.kind === "trust", "an earlier copy of the question above → the last one is read");
  const far = lines.slice(); far.splice(yes, 0, ...Array(10).fill(""));
  ok(detectCursorState(far).cursorDialog?.kind !== "trust", "the yes-option more than 10 rows under the question → not trust");
  const quoted = [...lines.slice(0, lines.length - 2), ...fx("grok-fresh")];
  ok(detectCursorState(quoted).cursorDialog?.kind !== "trust", "the trust screen above a drawn composer box → transcript, not trust");
  const noYes = lines.slice(); noYes[yes] = ""; noYes[no] = "";
  ok(detectCursorState(noYes).cursorDialog?.kind !== "trust", "the question without its options → not the trust screen");
}
{
  const s = read("grok-fresh");
  ok(s.state === null && s.promptVisible && s.composer?.empty === true && s.composer.text === "", "fresh box composer → at the prompt, empty");
  ok(s.footer?.model === "Grok 4.7" && s.footer.contextPct === 0, "model from the box border, context from \"0 / 256k\"");
  ok(s.dialect === "grok", "snap says the dialect");
  const i = read("grok-idle");
  ok(i.state === null && i.composer.empty && i.footer.contextPct === 6, "after a turn: idle, 16k / 256k → 6%");
  const d = read("grok-draft");
  ok(d.state === null && !d.composer.empty && d.composer.text === "Run the shell command: touch made-by-grok.txt", "a draft in the box");
  ok(read("grok-rejected").state === null, "after a rejected permission → at the prompt");
}
{
  ok(read("grok-thinking").state === "working" && read("grok-waiting").state === "working", "Ctrl+c:cancel under the box → working (Thinking / Waiting for response)");
  const noHint = fx("grok-waiting").map((l) => l.replace(/Ctrl\+c:cancel\s+│\s+/, ""));
  const s = detectCursorState(noHint);
  ok(s.state === "working" && s.stale === true, "the [stop] line above the box without the hint → working (fresh content only)");
}
{
  const s = read("grok-approval");
  const d = s.cursorDialog;
  ok(s.state === "blocked" && s.blockReason === "Needs input" && d?.kind === "approval", "permission dialog → blocked Needs input (approval)");
  ok(d.question === "Remove the specified b.txt file", "…its question is the › title");
  ok(d.options.length === 5 && d.options[1].label === "Yes, proceed" && d.options[1].key === "3" && d.options[1].selected, "…options with keys, the ● one selected");
  ok(d.options[4].key === null && /always-approve/.test(d.options[4].label), "…the keyless always-approve row is kept with key null");
  const q = read("grok-question");
  ok(q.state === "blocked" && q.cursorDialog?.kind === "question" && q.cursorDialog.question === "Which color do you prefer?", "ask_user_question → blocked (question)");
  ok(q.cursorDialog.options.map((o) => o.key).join("") === "12z", "…keys 1, 2, z (type your answer)");
}
{
  // The hint row is not required: a dialog Grok words differently must still block.
  const qa = fx("grok-question");
  const qEnd = qa.map((l) => l.trim()).lastIndexOf(qa.map((l) => l.trim()).filter(Boolean).pop());
  const noHint = qa.slice(0, qEnd).concat(["  Esc:scrollback  │  Shift+x:dismiss"]);
  const s1 = detectCursorState(noHint);
  ok(s1.state === "blocked" && s1.cursorDialog?.kind === "question" && s1.cursorDialog.options.length === 3, `question with another hint row → still blocked (${s1.state})`);
  const ap = fx("grok-approval").map((l) => l.replace(/1\/5:select\s+│\s+Tab:next option/, "↑/↓:select │ Enter:confirm"));
  const s2 = detectCursorState(ap);
  ok(s2.state === "blocked" && s2.cursorDialog?.kind === "approval", `approval with another hint row → blocked approval (option labels) (${s2.state})`);
  const bare = ["  ┃  › Allow write to x.rs?", "  ┃", "  ┃  1 (●) Yes", "  ┃  2 (○) No", "  ┃"];
  ok(detectCursorState(bare).state === "blocked", "a gutter dialog with no hint row at all → blocked");
  const multi = ["  ┃  Pick files", "  ┃  a [x] a.rs", "  ┃  b [ ] b.rs", "", "  Space:toggle  │  Enter:submit"];
  const s3 = detectCursorState(multi);
  ok(s3.state === "blocked" && s3.cursorDialog.options.map((o) => `${o.key}${o.selected ? "+" : "-"}`).join(" ") === "a+ b-", "multi-select [x] / [ ] options → blocked, checked rows selected");
  ok(detectCursorState(["  ┃  quoted line", "  ┃  1 (●) only one"]).state !== "blocked", "one option row is not a dialog");
}
{
  // Grok on the alternate screen (started without --no-alt-screen) is Grok: mid-turn stays working.
  const s = detectCursorState(fx("grok-waiting"), { altScreen: true });
  ok(s.state === "working" && !s.altScreen, "grok working on the alternate screen → working, no altScreen flag");
  const d = nextState({ current: "working", blockReason: undefined, notWorking: 0, inconclusive: 0, blockedHits: 0, shellHits: 0 }, { cmd: "agent-host", snap: s, contentChanged: true, canTransition: true, agent: true });
  ok(!d || d.state === undefined || d.state === "working", `…and the reducer keeps it working (${JSON.stringify(d)})`);
  // A tall pane: the sign-in text pinned to the top, the footer to the bottom.
  for (const name of ["grok-signin-wait", "grok-signin-menu"]) {
    const l = fx(name), fi = l.findIndex((x) => /Quit Ctrl\+q/.test(x));
    const tall = [...l.slice(0, fi), ...Array(40).fill(""), ...l.slice(fi)];
    const st = detectCursorState(tall);
    ok(st.state === "blocked" && st.blockReason === "Login needed", `${name} on a ${tall.length}-row pane → Login needed (${st.state})`);
  }
  // A reply quoting a stats-like line does not move the context reading (the header's wins).
  const ctx = fx("grok-idle"), top = ctx.findIndex((x) => /╭/.test(x));
  const quoted = [...ctx.slice(0, top), "  | 150k / 200k │ x |", ...ctx.slice(top)];
  ok(detectCursorState(quoted).footer?.contextPct === detectCursorState(ctx).footer?.contextPct, "a quoted '150k / 200k │' line under the header leaves contextPct alone");
  // A sign-in phrase far above the bottom (transcript) with no composer is not a sign-in.
  ok(detectCursorState(["Sign in with your Cursor account", ...Array(30).fill("text")]).blockReason !== "Login needed", "sign-in text 30 rows up → not Login needed");
}
{
  // Transcript text quoting a dialog or a sign-in is not one while the composer is up.
  const quote = fx("grok-idle").slice();
  const at = quote.findIndex((l) => /╭/.test(l));
  quote.splice(at, 0, "  Sign in with your Cursor account in your browser.", "  ┃  3 (●) Yes, proceed", "  ┃  4 (○) No, reject");
  ok(detectCursorState(quote).state === null, "sign-in / dialog text above the composer is transcript → at the prompt");
}

console.log("\n── paste guard ──");
ok(cursorPasteHold(read("grok-idle")) === null && cursorPasteHold(read("grok-waiting")) === null, "grok: empty box idle or mid-turn → paste (Grok queues it)");
ok(/approval/.test(cursorPasteHold(read("grok-approval")) || "") && /question/.test(cursorPasteHold(read("grok-question")) || "") && /sign-in/.test(cursorPasteHold(read("grok-signin-menu")) || ""), "grok: approval / question / sign-in → hold");
ok(/holds text/.test(cursorPasteHold(read("grok-draft")) || ""), "grok: a draft → hold");
ok(cursorPasteHold(detectCursorState(fx("grok-idle"), { altScreen: true })) === null, "grok on the alternate screen at its empty box → paste");
ok(cursorPasteHold(read("02-idle")) === null, "empty composer at the prompt → paste");
ok(cursorPasteHold(read("05-run-1")) === null, "working with an empty box → paste (cursor-agent queues it as a follow-up)");
ok(/approval/.test(cursorPasteHold(read("12-perm-1")) || ""), "approval box → hold (Enter would answer it)");
ok(/trust/.test(cursorPasteHold(read("01-trust")) || ""), "trust box → hold");
ok(/holds text/.test(cursorPasteHold(read("04-typed")) || ""), "draft in the box → hold (the paste would join it)");
ok(/cannot read/.test(cursorPasteHold(read("v0-20-badmodel")) || ""), "unknown screen → hold");
ok(cursorPasteHold(null) !== null, "no snap → hold");
ok(cursorPasteHold(detectCursorState(fx("02-idle"), { altScreen: true })) !== null, "alt screen → hold");

console.log("\n── process identity ──");
ok(CURSOR_CMD_RE.test("cursor-agent") && CURSOR_CMD_RE.test("agent") && !CURSOR_CMD_RE.test("node"), "Linux pane command cursor-agent / agent is the process");
ok(cursorCmdCandidate("node") && cursorCmdCandidate("cursor-agent") && !cursorCmdCandidate("zsh") && !cursorCmdCandidate("claude"), "node is a candidate (macOS), shells and claude are not");
const MAC_ARGS = "/Users/x/.local/bin/cursor-agent --use-system-ca /Users/x/.local/share/cursor-agent/versions/2026.11.22-e9042b2/index.js";
{
  const ps = ` 100     1 -zsh\n 101   100 ${MAC_ARGS}\n 102   101 /bin/zsh -c ls\n`;
  ok(cursorUnderPid(ps, 100), "macOS: cursor-agent's index.js one level under the pane's shell → found");
  ok(cursorUnderPid(` 100     1 ${MAC_ARGS}\n`, 100), "macOS: the pane pid itself is cursor-agent (exec'd) → found");
  ok(!cursorUnderPid(` 100     1 -zsh\n 101   100 node /usr/lib/node_modules/npm/bin/npm-cli.js run dev\n`, 100), "an unrelated node under the pane → not cursor-agent");
  ok(!cursorUnderPid(` 100     1 -zsh\n 101   100 ${MAC_ARGS}\n`, 999), "another pane's cursor-agent → not this pane's");
  const deep = ` 100 1 a\n 101 100 b\n 102 101 c\n 103 102 d\n 104 103 ${MAC_ARGS}\n`;
  ok(!cursorUnderPid(deep, 100) && cursorUnderPid(deep, 100, 4), "deeper than 3 levels → not found (bounded walk)");
  ok(cursorUnderPid(` 100 1 -bash\n 101 100 /home/u/.local/bin/cursor-agent --trust\n`, 100), "Linux launcher path by name → found");
  ok(!cursorUnderPid("", 100) && !cursorUnderPid(null, 100), "no ps table → not found");
  ok(!cursorUnderPid(` 100 1 -zsh\n 101 100 tail -f /tmp/cursor-agent\n`, 100), "a file named cursor-agent in another program's args → not found");
  ok(!cursorUnderPid(` 100 1 -zsh\n 101 100 grep -r x /h/.local/share/cursor-agent/versions/2026.11.22-e9042b2/index.js\n`, 100), "a tool reading cursor's index.js → not found");
  ok(cursorUnderPid(` 100 1 -zsh\n 101 100 /h/.local/share/cursor-agent/versions/2026.11.22-e9042b2/node --use-system-ca /h/.local/share/cursor-agent/versions/2026.11.22-e9042b2/index.js\n`, 100), "node (with flags) running the versioned index.js → found");
}

ok(["agent-host", "grok"].every((c) => CURSOR_CMD_RE.test(c) && cursorCmdCandidate(c)), "Grok Build's agent-host / grok pane commands are the process");
ok(cursorUnderPid("10 1 zsh\n11 10 /home/u/.grok/bin/agent-host --no-alt-screen -s x\n", 10), "agent-host under the pane (process tree)");

console.log("\n── dialect ──");
{
  const d = mkdtempSync(join(tmpdir(), "cursor-dialect-"));
  const grokBin = join(d, ".grok", "bin"); mkdirSync(grokBin, { recursive: true });
  writeFileSync(join(grokBin, "agent-host"), "#!/bin/sh\n"); chmodSync(join(grokBin, "agent-host"), 0o755);
  const lb = join(d, "lbin"); mkdirSync(lb);
  symlinkSync(join(grokBin, "agent-host"), join(lb, "cursor-agent"));
  writeFileSync(join(lb, "classic"), "#!/bin/sh\n"); chmodSync(join(lb, "classic"), 0o755);
  ok(cursorDialect(join(lb, "cursor-agent")) === "grok", "cursor-agent → symlink to agent-host → grok");
  ok(cursorDialect(join(lb, "classic")) === "classic" && cursorDialect(null) === "classic" && cursorDialect(join(d, "nope")) === "classic", "anything else → classic");
  ok(launcherDialect(["cursor-agent"], { PATH: lb, HOME: join(d, "nohome") }) === "grok" && launcherDialect([join(lb, "cursor-agent")]) === "grok", "launcher argv: bare name via absolute PATH, or absolute path");
  const home = join(d, "home"); mkdirSync(join(home, ".local", "bin"), { recursive: true });
  symlinkSync(join(grokBin, "agent-host"), join(home, ".local", "bin", "agent"));
  ok(launcherDialect(["agent"], { PATH: "/usr/bin", HOME: home }) === "grok", "a bare name not on PATH → ~/.local/bin (like resolveCursorAgent)");
  ok(launcherDialect(["cursor-agent"], { PATH: relative(process.cwd(), lb), HOME: join(d, "nohome") }) === "classic" && launcherDialect(["./cursor-agent"], { PATH: lb, HOME: join(d, "nohome") }) === "classic", "relative PATH entry / relative path → classic");
  rmSync(d, { recursive: true, force: true });
}

console.log("\n── resolveCursorAgent ──");
{
  const d = mkdtempSync(join(tmpdir(), "hadron-cursor-"));
  try {
    const bin = join(d, "bin"), home = join(d, "home"), local = join(home, ".local", "bin");
    mkdirSync(bin); mkdirSync(local, { recursive: true });
    ok(resolveCursorAgent({ PATH: bin, HOME: home }) === null, "nowhere → null");
    writeFileSync(join(local, "cursor-agent"), "#!/bin/sh\n"); chmodSync(join(local, "cursor-agent"), 0o755);
    ok(resolveCursorAgent({ PATH: bin, HOME: home }) === join(local, "cursor-agent"), "not on PATH (launchd) → ~/.local/bin/cursor-agent");
    writeFileSync(join(bin, "cursor-agent"), "#!/bin/sh\n"); chmodSync(join(bin, "cursor-agent"), 0o644);
    ok(resolveCursorAgent({ PATH: bin, HOME: home }) === join(local, "cursor-agent"), "a non-executable file on PATH is skipped");
    chmodSync(join(bin, "cursor-agent"), 0o755);
    ok(resolveCursorAgent({ PATH: bin, HOME: home }) === join(bin, "cursor-agent"), "on PATH → that one first");
    ok(resolveCursorAgent({ PATH: relative(process.cwd(), bin), HOME: join(d, "nohome") }) === null, "a relative PATH entry is never used");
    ok(resolveCursorAgent({ PATH: bin, HOME: home, HADRON_CURSOR_AGENT: join(d, "nope") }) === null, "an override that does not exist → null (never falls back)");
    ok(resolveCursorAgent({ PATH: "", HOME: home, HADRON_CURSOR_AGENT: join(bin, "cursor-agent") }) === join(bin, "cursor-agent"), "the override wins");
    ok(resolveCursorAgent({ PATH: "", HOME: home, HADRON_CURSOR_AGENT: relative(process.cwd(), join(bin, "cursor-agent")) }) === null, "a relative override → null");
  } finally { rmSync(d, { recursive: true, force: true }); }
}

console.log("\n── reducer with a cursor snap ──");
function machine(current = "idle", extra = {}) {
  return { current, blockReason: undefined, notWorking: 0, inconclusive: 0, blockedHits: 0, shellHits: 0, ...extra };
}
{
  const m = machine("idle");
  const d = nextState(m, { cmd: "node", snap: read("05-run-1"), contentChanged: true, canTransition: true, agent: true });
  ok(d && d.state === "working", "idle + cursor working (agent: true) → working");
}
{
  // On Linux the pane command is cursor-agent, which AGENT_PROCESS_RE does not
  // know: without `agent` the reducer would not take the snap as the agent's.
  const m1 = machine("idle"), m2 = machine("idle");
  const withAgent = nextState(m1, { cmd: "cursor-agent", snap: read("05-run-1"), contentChanged: true, canTransition: true, agent: true });
  const without = nextState(m2, { cmd: "cursor-agent", snap: read("05-run-1"), contentChanged: true, canTransition: true });
  ok(withAgent?.state === "working" && without?.state !== "working", "`agent` decides, not the pane command");
}
{
  const m = machine("working");
  let d = null;
  for (let i = 0; i < 4 && !(d && d.state); i++) d = nextState(m, { cmd: "cursor-agent", snap: read("12-perm-1"), contentChanged: false, canTransition: true, agent: true });
  ok(d && d.state === "blocked" && d.blockReason === "Needs input", "working + approval box → blocked (Needs input)");
}
{
  const m = machine("working", { notWorking: 5, inconclusive: 1, blockedHits: 1 });
  let d;
  for (let i = 0; i < 30; i++) d = nextState(m, { cmd: "cursor-agent", snap: { state: "unknown" }, contentChanged: false, canTransition: true, agent: true });
  ok(d === null && m.notWorking === 0 && m.inconclusive === 0 && m.blockedHits === 0, "unknown screen → the state is held (no decision, counters reset), however long");
}
{
  const m = machine("working");
  let d = null;
  for (let i = 0; i < 12 && !(d && d.state); i++) d = nextState(m, { cmd: "cursor-agent", snap: read("05-run-10"), contentChanged: false, canTransition: true, agent: true });
  ok(d && (d.state === "done" || d.state === "idle"), "working + idle composer, settled → done/idle");
}

console.log("\n── detector: unknown screen is said once ──");
{
  resetWarnOnce();
  const session = { id: "cur1", backend: "cursor", state: "idle" };
  const det = new StateDetector("cur1", session, { poll: false });
  const unknown = { state: "unknown" };
  for (let i = 0; i < CURSOR_UNKNOWN_POLLS - 1; i++) det._cursorScreen(true, unknown);
  ok(typeof session.cursorUnknownSince === "string" && !firedWarnings.has("cursor-screen:cur1"), "unknown < threshold → since stamped, no warning yet");
  det._cursorScreen(true, unknown);
  ok(firedWarnings.has("cursor-screen:cur1"), `unknown for ${CURSOR_UNKNOWN_POLLS} polls → warnOnce cursor-screen:<id>`);
  det._cursorScreen(true, read("02-idle"));
  ok(session.cursorUnknownSince === null, "a known screen clears it");
  det._cursorScreen(false, unknown);
  ok(session.cursorUnknownSince === null, "cursor-agent not running → no unknown-screen claim");
  det.dispose?.();
}
{
  const session = { id: "cur2", backend: "cursor", state: "idle" };
  const det = new StateDetector("cur2", session, { poll: false });
  ok(await det._cursorProcess("cursor-agent") === true && session.cursorProc === true, "pane command cursor-agent → process up");
  ok(await det._cursorProcess("zsh") === false && session.cursorProc === null, "back at the shell → not running (null: nothing to complain about)");
  det._cursorProc = { cmd: "node", up: true };
  await det._cursorProcess("bash");
  ok(det._cursorProc === null, "a shell in between forgets the cached node answer");
  det.dispose?.();
}
{
  // The process-tree path, lookup injected: true / false / null (could not ask).
  const session = { id: "cur3", backend: "cursor", state: "blocked" };
  const det = new StateDetector("cur3", session, { poll: false });
  let answer = true, asked = 0;
  det.cursorLookup = async () => { asked++; if (answer instanceof Error) throw answer; return answer; };
  ok(await det._cursorProcess("node") === true && session.cursorProc === true, "macOS: pane command node with cursor-agent under it → up");
  ok(await det._cursorProcess("node") === true && asked === 1, "…cached until the pane command moves (asked once)");
  answer = null;
  ok(await det._cursorProcess("git") === true && session.cursorProc === true, "a lookup that could not ask (null) keeps the last answer — a slow ps never resolves a block");
  answer = new Error("ps timed out");
  ok(await det._cursorProcess("git") === true, "…a lookup that throws keeps it too");
  answer = false;
  ok(await det._cursorProcess("vim") === false && session.cursorProc === null, "an unrelated program with no cursor-agent under it → not up, no doctor complaint (null)");
  ok(!firedWarnings.has("cursor-proc:cur3"), "…and no warning");
  await det._cursorProcess("zsh");
  ok(await det._cursorProcess("node") === false && session.cursorProc === false, "node with NO cursor-agent under it → false (the doctor's yellow row)");
  ok(firedWarnings.has("cursor-proc:cur3"), "…warnOnce cursor-proc:<id>");
  answer = true;
  await det._cursorProcess("zsh");
  ok(await det._cursorProcess("tsx") === true && session.cursorProc === true, "any non-shell foreground with cursor-agent under it (a renamed process, a tool it runs) → up");
  det.dispose?.();
}

console.log("grok: the pane title (OSC title via #{pane_title}) — grokTitle + the merge");
{
  const T = {
    approval: "⚠ Action required - ⠦ - Remove d.txt from workspace… - Remove d.txt with rm command - grok",
    approvalBlinkOff: "⠧ - Remove d.txt from workspace… - Remove d.txt with rm command - grok",
    question: "⠧ - Waiting for answers: Which color do you prefer?… - Fetch example.com headers then delete s… - grok",
    plan: "⠋ - Waiting for plan approval - My plan - grok",
    thinking: "⠋ - Thinking - Fix the tests - grok",
    named: "Fix the tests - grok",
    bare: "grok",
  };
  ok(JSON.stringify(grokTitle(T.approval)) === '{"state":"blocked","kind":"approval"}', "title: ⚠ Action required → blocked approval");
  ok(grokTitle("Action required - ⠋ - Remove d.txt… - grok")?.kind === "approval", "title: Action required without the ⚠ but before the spinner → approval");
  ok(grokTitle("Action required - grok")?.state === null && grokTitle("Action required - Fix it - grok")?.state === null,
    "title: a session NAMED \"Action required\" (no ⚠, no spinner after it) is just a name → at the prompt");
  ok(grokTitle(T.question)?.kind === "question" && grokTitle(T.plan)?.kind === "plan", "title: Waiting for answers → question, Waiting for plan approval → plan");
  ok(grokTitle(T.thinking)?.state === "working" && grokTitle(T.approvalBlinkOff)?.state === "working", "title: spinner first → working");
  ok(grokTitle(T.named)?.state === null && grokTitle(T.bare)?.state === null, "title: no spinner → at the prompt (state null)");
  ok(grokTitle("Waiting for answers: x - grok")?.state === null, "title: \"Waiting for answers\" as a session name (no spinner before it) is not a question");
  ok(grokTitle("⠋ - grok")?.state === "working" && grokTitle("⠋ - Waiting for answers - grok")?.kind === "question", "title: spinner alone / spinner + activity read");
  ok(grokTitle("ubuntu@host: ~/w") === null && grokTitle("") === null && grokTitle(null) === null && grokTitle("⠋ - Thinking - grok build") === null,
    "title: not ending in the grok item (a shell's title, empty, custom) → no signal");
  ok(grokTitle("⚠ Action required") === null, "title: Action required without the grok item → no signal");

  const sc = read("grok-approval-scope");
  ok(sc.state === "blocked" && sc.cursorDialog?.kind === "approval" && sc.cursorDialog.question === "Delete e.txt with rm"
    && sc.cursorDialog.options.map((o) => o.key).join() === "2,3,4," && sc.cursorDialog.options[0].selected,
    `a rule-asked approval ("← widen scope", options keyed 2-4 + one keyless) reads off the screen alone (${JSON.stringify(sc.cursorDialog?.options?.map((o) => o.key))})`);

  // Merge: a blocked screen stands; otherwise the title decides.
  const withT = (name, title, o = {}) => detectCursorState(fx(name), { ...o, title });
  const a = withT("grok-approval", T.bare);
  ok(a.state === "blocked" && a.cursorDialog?.kind === "approval" && a.cursorDialog.options?.length && !a.signal,
    "a dialog read off the screen stands over a title saying \"grok\" (options kept, no title signal)");
  const q = withT("grok-question-unfocused", T.bare);
  ok(q.state === "blocked" && q.cursorDialog?.kind === "question" && q.cursorDialog.options?.length === 3, `the question after Esc ("Tab:question" footer) is still the question with its 3 options (${q.cursorDialog?.options?.length})`);
  ok(withT("grok-signin-menu", T.thinking).cursorDialog?.kind === "login", "the sign-in screen stands over any title");
  const i = withT("grok-idle", T.approval);
  ok(i.state === "blocked" && i.blockReason === "Needs input" && i.cursorDialog?.kind === "approval" && i.signal === "title" && i.composer,
    "the box composer drawn + title Action required → blocked approval (the dialog not yet / not readably drawn), composer kept");
  ok(/approval/.test(cursorPasteHold(i) || ""), "title-blocked → the paste is held");
  ok(withT("grok-idle", T.question).cursorDialog?.kind === "question" && /question/.test(cursorPasteHold(withT("grok-idle", T.question)) || ""), "title question → blocked question, held");
  ok(/plan/.test(cursorPasteHold(withT("grok-idle", T.plan)) || ""), "title plan → held as a plan approval");
  const w = withT("grok-idle", T.thinking);
  ok(w.state === "working" && !w.stale && w.signal === "title" && cursorPasteHold(w) === null, "the empty box + spinner title → working (not stale), paste allowed");
  const iw = withT("grok-thinking", T.named);
  ok(iw.state === "working" && !iw.signal, "a screen saying \"Ctrl+c:cancel\" + a title without spinner → working (no spinner is no evidence: a custom items list may drop it)");
  const u = detectCursorState(["garbage", "more"], { title: T.approval });
  ok(u.state === "blocked" && u.cursorDialog?.kind === "approval", "an unreadable screen + Action required → blocked, not unknown");
  ok(detectCursorState(["garbage", "more"], { title: T.bare }).state === "unknown" && detectCursorState(["garbage", "more"], { title: T.named }).state === "unknown",
    "an unreadable screen + a plain title → still unknown (never \"at the prompt\": the silent-failure warning keeps firing)");
  ok(detectCursorState(["garbage", "more"], { title: T.thinking }).state === "unknown" && detectCursorState(["garbage", "more"], { title: T.approvalBlinkOff }).state === "unknown",
    "an unreadable screen + a spinner title → unknown (working only over the drawn composer)");
  const ed = detectCursorState(["x"], { altScreen: true, title: T.thinking });
  ok(ed.state === "working" && ed.altScreen === true && !ed.signal, "alternate screen + a spinner title → left as it reads (an editor, altScreen kept)");
  const ea = detectCursorState(["x"], { altScreen: true, title: T.approval });
  ok(ea.state === "blocked" && ea.cursorDialog?.kind === "approval" && ea.screenUnknown === true && !ea.altScreen,
    "Grok on the alternate screen (no --no-alt-screen) with a dialog the reader cannot parse + Action required → blocked, screenUnknown");
  const ow = withT("grok-thinking", T.approval);
  ok(ow.state === "working" && !ow.signal, "a screen that reads working + Action required → working (a notification left up after an answer must not hold the turn blocked)");
  ok(u.screenUnknown === true && withT("grok-idle", T.approval).screenUnknown === undefined,
    "a title-made block over an unreadable screen says screenUnknown (the detector's warning still counts it), over the drawn box it does not");
  {
    let h = grokTitleHold(null, T.approval, 0);
    ok(h.held === undefined && h.memo?.key === " - Remove d.txt from workspace… - Remove d.txt with rm command - grok", `hold: an approval title is remembered without its action item and spinner (${JSON.stringify(h.memo)})`);
    const off = grokTitleHold(h.memo, T.approvalBlinkOff, 900);
    ok(grokTitle(off.held)?.kind === "approval", "hold: the blink-off frame (other spinner frame) within the window reads as the approval");
    ok(grokTitleHold(h.memo, T.approvalBlinkOff, GROK_BLINK_HOLD_MS + 1).held === undefined && grokTitleHold(h.memo, T.approvalBlinkOff, GROK_BLINK_HOLD_MS + 1).memo === null, "hold: past the window it is a tool running again, the memory dropped");
    ok(grokTitleHold(h.memo, T.thinking, 900).held === undefined && grokTitleHold(h.memo, T.named, 900).held === undefined, "hold: any other title is read as it is");
    ok(grokTitleHold(null, undefined, 0).held === undefined, "hold: no title → nothing");
  }
  // The blink: Action required on/off (focus-events on, terminal unfocused)
  // over a dialog the screen decides nothing about — unreadable, Grok on the
  // alternate screen, the box not yet replaced by the dialog → ONE blocked
  // entry, held through (what the detector does: the held title wherever
  // grokHoldApplies).
  for (const [name, lines, altScreen] of [["an unreadable screen", ["garbage", "more"], false], ["the alternate screen", ["x"], true], ["the box at rest", fx("grok-idle"), false]]) {
    const m = machine("working");
    const entries = [];
    let memo = null;
    for (let i = 0; i < 12; i++) {
      const title = i % 2 ? T.approvalBlinkOff : T.approval;
      const h = grokTitleHold(memo, title, 1000 * i); memo = h.memo;
      let snap = detectCursorState(lines, { altScreen, title });
      if (h.held && grokHoldApplies(snap)) snap = detectCursorState(lines, { altScreen, title: h.held });
      const d = nextState(m, { cmd: "agent-host", snap, contentChanged: false, canTransition: true, agent: true });
      if (d?.state) { entries.push(d.state); m.current = d.state; m.blockReason = d.blockReason; }
    }
    ok(entries.join() === "blocked" && m.current === "blocked", `the blinking title over ${name} → one blocked entry, held through (${entries.join() || "none"})`);
  }

  ok(detectCursorState(["garbage"], { title: "ubuntu@host: ~" }).state === "unknown", "an unreadable screen + a non-Grok title → unknown as before");
  ok(JSON.stringify(withT("02-idle", undefined)) === JSON.stringify(read("02-idle")), "no title (claude-only tick / title read failed) → the screen snap unchanged");
  ok(withT("grok-draft", T.named).composer?.empty === false && /holds text/.test(cursorPasteHold(withT("grok-draft", T.named)) || ""), "title idle keeps the screen's draft → still held");
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
