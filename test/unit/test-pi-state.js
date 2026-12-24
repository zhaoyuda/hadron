/**
 * Pi backend (`pi`, @earendil-works/pi-coding-agent 1.8) — the screen reader,
 * the paste guard, process identity, where pi lives and the session store.
 *
 * Fixtures in fixtures/pi/ are real `tmux capture-pane -p` captures of Pi 1.8.0
 * in `--tui-mode regular` (OCI, 2026-12-05; the cwd rewritten to
 * /home/user/proj): the fresh composer after launch, a turn running ("⠦
 * Working" on the editor's top rule), the composer after a turn, a typed draft,
 * and an extension's ctx.ui.confirm ("Allow bash?") in place of the editor.
 *
 * Run: node test/unit/test-pi-state.js
 */
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync, rmSync, chmodSync, utimesSync } from "fs";
import { join, dirname } from "path";
import { tmpdir } from "os";
import { fileURLToPath } from "url";
import { detectPiState, piPasteHold, PI_CMD_RE, PI_ARGS_RE, piCmdCandidate, resolvePi, piCwdSlug, piSessionRoot, piSessionMeta, newestPiSession, validatePiEvent, reconcilePiEvent, piIdentity, PI_EVENT_SETTLE_MS, PI_EVENT_FILL_MS, PI_EXTENSION, verifyPiClaim, nextPiEvent, piSessionSwitch } from "../../server/pi.js";
import { verifyHookClaim } from "../../server/checkpoint.js";
import { createConversation, readConversation, backfillBefore, conversationWire } from "../../server/conversation.js";
import { existsSync } from "fs";

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.error(`  ✗ ${msg}`); }
}
const here = dirname(fileURLToPath(import.meta.url));
const fx = (name) => readFileSync(join(here, "fixtures", "pi", `${name}.txt`), "utf8").split("\n");
const read = (name) => detectPiState(fx(name));

console.log("\n── screens ──");
{
  const s = read("idle");
  ok(s.state === null && s.composer?.empty === true && s.promptVisible, "fresh composer → at the prompt, empty box");
  ok(s.footer?.model === "openai/gpt-4o-mini" && s.footer?.contextPct === 0, `footer: model + context (${JSON.stringify(s.footer)})`);
  ok(piPasteHold(s) === null, "empty box → paste allowed");
}
{
  const s = read("done");
  ok(s.state === null && s.composer?.empty === true, "after a turn → at the prompt");
  ok(s.footer?.contextPct === 1 && s.footer?.model === "openai/gpt-4o-mini", "footer with cache stats still read (0.9% → 1)");
}
{
  const s = read("draft");
  ok(s.state === null && s.composer?.empty === false && s.composer.text === "a draft here", "a typed draft → composer text");
  ok(/holds text/.test(piPasteHold(s) || ""), "draft → paste held");
}
{
  const s = read("working");
  ok(s.state === "working" && s.status === "Working" && s.composer?.empty === true, `"── ⠦ Working ──" → working (${s.status})`);
  ok(piPasteHold(s) === null, "working with an empty box → paste allowed (Pi steers it in)");
}
{
  const s = read("confirm");
  ok(s.state === "blocked" && s.blockReason === "Needs input", "ctx.ui.confirm → blocked Needs input");
  const d = s.piDialog;
  ok(d?.kind === "confirm" && d.title === "Allow bash?" && d.question === "sleep 6 && touch made.txt", `dialog title + description (${JSON.stringify(d && { title: d.title, question: d.question })})`);
  ok(d?.options.length === 2 && d.options[0].label === "Yes" && d.options[0].selected && !d.options[1].selected && d.options[1].label === "No", "options Yes (→ selected) / No");
  ok(/dialog/.test(piPasteHold(s) || ""), "dialog → paste held");
}
{
  // ctx.ui.select with several options, the selection on the second; ctx.ui.input.
  const rule = "─".repeat(80);
  const sel = ["transcript", rule, "", " Pick a branch", "", "   main", " → dev", "   release", "", " ↑↓ navigate  enter select  escape cancel", "", rule, "/home/user/proj", "↑1k 2.0%/200k (auto)        anthropic/claude"];
  const s = detectPiState(sel);
  ok(s.state === "blocked" && s.piDialog.kind === "select" && s.piDialog.options.map((o) => o.label).join() === "main,dev,release" && s.piDialog.options[1].selected, "ctx.ui.select → select dialog, selection on dev");
  const inp = ["transcript", rule, "", " Branch name?", "", " feature/x", "", " enter submit  esc cancel", "", rule, "/home/user/proj", "↑1k 2.0%/200k (auto)        anthropic/claude"];
  const t = detectPiState(inp);
  ok(t.state === "blocked" && t.piDialog.kind === "input" && /asking for input/.test(piPasteHold(t)), "ctx.ui.input → input dialog, paste held");
  const retry = ["out", "── ⠋ Retrying (1/3) in 5s... (escape to cancel) ───────", "", rule, "/home/user/proj", "↑1k 2.0%/200k (auto)        m"];
  ok(detectPiState(retry).state === "working" && /^Retrying/.test(detectPiState(retry).status), "retry status on the border → working");
  ok(detectPiState(["", "", ""]).state === "unknown", "blank pane → unknown");
  ok(detectPiState(["$ ls", "a b c", "$"]).state === "unknown", "a shell screen → unknown");
  ok(detectPiState(fx("idle").slice(0, 20)).state === "unknown", "composer cut off → unknown (no lower rule at the bottom)");
  ok(detectPiState(fx("idle"), { altScreen: true }).altScreen && /full-screen/.test(piPasteHold(detectPiState(fx("idle"), { altScreen: true }))), "alternate screen → never pasted into");
  ok(/cannot read/.test(piPasteHold({ state: "unknown" })), "unknown → held");
  // A ──── line in the transcript well above the composer does not move it.
  const withHr = ["text", rule, "more text", ...fx("done")];
  ok(detectPiState(withHr).state === null && detectPiState(withHr).composer.empty, "a rule in the reply above → the editor is still the last pair");
}

console.log("\n── process identity ──");
{
  ok(PI_CMD_RE.test("pi") && !PI_CMD_RE.test("pip") && !PI_CMD_RE.test("node"), "pane command pi (Linux process.title)");
  ok(piCmdCandidate("node") && piCmdCandidate("bun") && piCmdCandidate("pi") && !piCmdCandidate("bash") && !piCmdCandidate("claude"), "tree candidates node / bun / pi");
  for (const a of ["pi", "pi --tui-mode regular --session-id x", "/Users/me/.npm-global/bin/pi -e x", "node /opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js --tui-mode regular", "node /usr/local/bin/pi --session-id x", "bun /x/pi"]) ok(PI_ARGS_RE.test(a), `args match: ${a}`);
  for (const a of ["pip install x", "node server.js", "python3 pi.py", "/usr/bin/pine", "node /x/pi-hole/cli.js"]) ok(!PI_ARGS_RE.test(a), `args do not match: ${a}`);
}

console.log("\n── resolvePi ──");
{
  const d = mkdtempSync(join(tmpdir(), "pi-res-"));
  const bin = join(d, "bin"); mkdirSync(bin);
  const home = join(d, "home"); mkdirSync(join(home, ".local", "bin"), { recursive: true });
  ok(resolvePi({ PATH: bin, HOME: home }) === null, "not installed → null");
  writeFileSync(join(home, ".local", "bin", "pi"), "#!/bin/sh\n"); chmodSync(join(home, ".local", "bin", "pi"), 0o755);
  ok(resolvePi({ PATH: bin, HOME: home }) === join(home, ".local", "bin", "pi"), "~/.local/bin/pi found off PATH");
  writeFileSync(join(bin, "pi"), "#!/bin/sh\n"); chmodSync(join(bin, "pi"), 0o755);
  ok(resolvePi({ PATH: `relative:${bin}`, HOME: home }) === join(bin, "pi"), "absolute PATH entry first, relative ignored");
  writeFileSync(join(d, "noexec"), "x"); chmodSync(join(d, "noexec"), 0o644);
  ok(resolvePi({ HADRON_PI: join(d, "noexec"), PATH: bin, HOME: home }) === null, "HADRON_PI override never falls back (not executable → null)");
  rmSync(d, { recursive: true, force: true });
}

console.log("\n── session store ──");
{
  const d = mkdtempSync(join(tmpdir(), "pi-store-"));
  const cwd = join(d, "proj"); mkdirSync(cwd);
  ok(piCwdSlug("/Users/me/work/a") === "--Users-me-work-a--" && piCwdSlug("C:\\x\\y") === "--C--x-y--", "cwd slug like Pi's");
  ok(piSessionRoot({ PI_CODING_AGENT_SESSION_DIR: "/s" }, "/h") === "/s" && piSessionRoot({}, "/nohome") === "/nohome/.pi/agent/sessions" && piSessionRoot({ PI_CODING_AGENT_DIR: "/a" }, "/h") === "/a/sessions", "session root: env, agent dir, default");
  const agentDir = join(d, "agent"); mkdirSync(agentDir);
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: join(d, "custom") }));
  ok(piSessionRoot({ PI_CODING_AGENT_DIR: agentDir }, "/h") === join(d, "custom"), "settings.json sessionDir");
  const root = join(d, "sessions");
  const dir = join(root, piCwdSlug(cwd)); mkdirSync(dir, { recursive: true });
  const id1 = "11111111-2222-4333-8444-555555555555", id2 = "aaaaaaaa-2222-4333-8444-555555555555";
  const hdr = (id, c = cwd) => JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd: c });
  const sys = JSON.stringify({ type: "message", message: { role: "system", content: "x".repeat(5000) } });
  const user = JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "hi" }] } });
  writeFileSync(join(dir, `2026-12-05T00-00-00-000Z_${id1}.jsonl`), [hdr(id1), sys].join("\n") + "\n");
  let m = piSessionMeta(cwd, id1, root);
  ok(m && m.hasConversation === false, "header only → session exists, no turn yet");
  writeFileSync(join(dir, `2026-12-05T00-00-00-000Z_${id1}.jsonl`), [hdr(id1), sys, user].join("\n") + "\n");
  ok(piSessionMeta(cwd, id1, root)?.hasConversation === true, "a user message → has a turn");
  ok(piSessionMeta(cwd, id2, root) === null, "unknown id → null");
  ok(piSessionMeta(cwd, "../../etc", root) === null, "path-shaped id → null");
  writeFileSync(join(dir, `2026-12-05T00-00-01-000Z_${id2}.jsonl`), [hdr(id2, "/elsewhere"), user].join("\n") + "\n");
  ok(piSessionMeta(cwd, id2, root) === null, "header for another cwd → null");
  writeFileSync(join(dir, `2026-12-05T00-00-01-000Z_${id2}.jsonl`), [hdr(id2), user].join("\n") + "\n");
  const t = Date.now() / 1000;
  utimesSync(join(dir, `2026-12-05T00-00-00-000Z_${id1}.jsonl`), t - 100, t - 100);
  utimesSync(join(dir, `2026-12-05T00-00-01-000Z_${id2}.jsonl`), t, t);
  ok(newestPiSession(cwd, 0, root)?.chatId === id2, "newest session with a turn");
  ok(newestPiSession(cwd, Date.now() + 10000, root) === null, "nothing written since → null");
  writeFileSync(join(dir, "torn.jsonl"), "{");
  ok(newestPiSession(cwd, 0, root)?.chatId === id2, "a stray file is ignored");
  rmSync(d, { recursive: true, force: true });
}

console.log("\n── extension events ──");
{
  const now = 1_000_000_000_000;
  const base = { pane: "%5", pid: 123, at: now - 10 };
  ok(validatePiEvent({ ...base, event: "agent_start" }, now).ev?.state === "working", "agent_start → working");
  const d = validatePiEvent({ ...base, event: "ui_prompt_start", kind: "confirm", title: "Allow\u001b[31m bash?\u2028", extra: 1 }, now).ev;
  ok(d.state === "blocked" && d.kind === "confirm" && d.title === "Allow [31m bash?" && !("extra" in d), `ui_prompt_start → blocked, title cleaned (${JSON.stringify(d.title)})`);
  ok(validatePiEvent({ ...base, event: "ui_prompt_start", kind: "rm -rf" }, now).ev.kind === undefined, "unknown dialog kind dropped");
  ok(validatePiEvent({ ...base, event: "agent_settled", aborted: true }, now).ev.aborted === true && validatePiEvent({ ...base, event: "agent_settled" }, now).ev.state === "prompt", "agent_settled → prompt (aborted kept)");
  for (const [b, why] of [[{ ...base, event: "nope" }, "unknown event"], [{ ...base, event: "agent_start", pane: "5" }, "bad pane"], [{ ...base, event: "agent_start", pid: -1 }, "bad pid"], [{ ...base, event: "agent_start", at: now + 60000 }, "future at"], [null, "no body"]]) ok(validatePiEvent(b, now).error, `refused: ${why}`);
  const ev = (state, at = now - PI_EVENT_SETTLE_MS - 1) => ({ state, at });
  const screenPrompt = { state: null, promptVisible: true }, screenWork = { state: "working" }, unknown = { state: "unknown" };
  ok(reconcilePiEvent(screenPrompt, ev("prompt"), now).agree === true, "screen prompt + event prompt → agree");
  ok(reconcilePiEvent(screenPrompt, ev("working"), now).agree === false && reconcilePiEvent(screenPrompt, ev("working"), now).snap === screenPrompt, "screen prompt + event working → disagree, the screen stands");
  ok(reconcilePiEvent(screenWork, ev("working", now - 100), now).agree === null, "a fresh event is not compared yet");
  ok(reconcilePiEvent(unknown, ev("working"), now).snap.state === "working", "unknown screen + working event → working");
  const b = reconcilePiEvent(unknown, { state: "blocked", kind: "confirm", title: "Allow bash?", at: now }, now).snap;
  ok(b.state === "blocked" && b.blockReason === "Needs input" && b.piDialog.title === "Allow bash?", "unknown screen + blocked event → blocked with the title");
  ok(reconcilePiEvent(unknown, ev("prompt"), now).snap.state === null, "unknown screen + prompt event → at the prompt");
  ok(reconcilePiEvent({ state: "unknown", altScreen: true }, ev("working"), now).snap.state === "unknown", "alternate screen: the event fills nothing");
  ok(reconcilePiEvent(unknown, ev("exited"), now).snap === unknown && reconcilePiEvent(unknown, null, now).snap === unknown, "exited / no event → nothing");
  ok(reconcilePiEvent(unknown, ev("working", now - PI_EVENT_FILL_MS - 1), now).snap === unknown, "an event older than the fill window fills nothing (a lost agent_settled)");
  ok(validatePiEvent({ ...base, event: "agent_start", at: now + 3000 }, now).ev.at === now, "an accepted at is clamped to the server clock");
  const quit = validatePiEvent({ ...base, event: "session_shutdown", reason: "quit" }, now).ev;
  const neu = validatePiEvent({ ...base, event: "session_shutdown", reason: "new" }, now).ev;
  ok(quit.state === "exited" && neu.state === "prompt" && validatePiEvent({ ...base, event: "session_shutdown" }, now).ev.state === "exited", "session_shutdown: exited on quit (or no reason), not on /new");
  const st = validatePiEvent({ ...base, event: "session_start", reason: "resume" }, now).ev;
  ok(piSessionSwitch(st) && !piSessionSwitch(validatePiEvent({ ...base, event: "session_start", reason: "startup" }, now).ev) && validatePiEvent({ ...base, event: "session_start", reason: "x" }, now).ev.reason === undefined, "session_start resume/new/fork is a switch, startup is not, an unknown reason dropped");
  const E = (event, extra = {}) => validatePiEvent({ ...base, event, ...extra }, now).ev;
  let r = nextPiEvent(null, E("agent_start"));
  r = nextPiEvent(r, E("ui_prompt_start", { kind: "confirm" }));
  ok(r.state === "blocked" && r.run, "dialog inside a run → blocked, run kept");
  r = nextPiEvent(r, E("ui_prompt_end"));
  ok(r.state === "working", "its end inside a run → working");
  r = nextPiEvent(r, E("agent_settled"));
  r = nextPiEvent(r, E("ui_prompt_start"));
  r = nextPiEvent(r, E("ui_prompt_end"));
  ok(r.state === "prompt" && r.run === false, "a dialog outside a run (slash command) ends at the prompt");
}

console.log("\n── event claims (verifyHookClaim, includeSelf) ──");
{
  // pane pid 10 (shell) → 20 (pi) ; 20 → 30 (bash tool) → 40 (nested pi)
  const tree = { 20: 10, 30: 20, 40: 30, 50: 99 };
  const pis = new Set([20, 40]);
  const identity = (pid) => ({ alive: true, claude: pis.has(pid), start: null });
  const parent = (pid) => tree[pid] ?? null;
  const panes = [{ paneId: "%5", panePid: 10 }];
  const v = (hookPid) => verifyHookClaim({ panes, pane: "%5", hookPid, identity, parent, includeSelf: true });
  ok(v(20).ok === true && v(20).claudePid === 20, "the pane's pi claims for itself → accepted");
  ok(!v(40).ok && /nested/.test(v(40).reason), "a pi launched by Pi's bash tool → refused (nested)");
  ok(v(30).ok, "the walk alone accepts a claimant under the pi …");
  const vp = (pid) => verifyPiClaim({ panes, pane: "%5", pid, identity, parent });
  ok(vp(20).ok && !vp(40).ok && /nested pi/.test(vp(40).reason), "verifyPiClaim: the pane's pi yes, a nested pi no (reason names pi)");
  ok(!vp(30).ok && /not a live pi/.test(vp(30).reason), "… verifyPiClaim refuses a claimant that is not pi itself");
  ok(!v(50).ok && /descend/.test(v(50).reason), "a process outside the pane → refused");
  const panesSelf = [{ paneId: "%5", panePid: 20 }];
  ok(verifyHookClaim({ panes: panesSelf, pane: "%5", hookPid: 20, identity, parent, includeSelf: true }).ok, "pi exec'd as the pane process itself → accepted");
  ok(!verifyHookClaim({ panes: panesSelf, pane: "%5", hookPid: 20, identity, parent }).ok, "without includeSelf the claimant is not counted (claude's hook semantics unchanged)");
  ok(piIdentity(process.pid).alive && piIdentity(process.pid).claude === false, "this node process is alive, not pi");
  ok(piIdentity(2 ** 22 + 12345).alive === false, "a pid that does not exist → not alive");
  ok(existsSync(PI_EXTENSION) && /hadron\.ts$/.test(PI_EXTENSION), "the extension ships with the checkout");
}

// ── the chat view over Pi's session file (conversation.js dialect "pi") ──
{
  console.log("\n[chat: Pi session file → conversation items]");
  const chatFx = join(here, "fixtures", "pi", "session-chat.jsonl");
  const conv = createConversation({ dialect: "pi" });
  ok(readConversation(chatFx, conv) === true && conv.complete, "the fixture reads whole");
  // A reply that stopped on its own ("stop") ends Pi's run: a turn item after
  // it (no duration; it carries the turn's file list). The rest of the checks
  // read the items without them.
  ok(conv.items.map((x) => x.kind).join(",") === "user,assistant,turn,user,assistant,assistant,turn,user,assistant,turn,user,assistant,assistant,command,output,meta,compact,summary,assistant,command,output,user"
    && conv.items.filter((x) => x.kind === "turn").every((x) => x.durationMs === null && !x.files), "a turn item after each reply stopped \"stop\" (none after toolUse / error / aborted); no file written in the fixture's turns");
  const it = conv.items.filter((x) => x.kind !== "turn");
  const kinds = it.map((x) => x.kind).join(",");
  ok(kinds === "user,assistant,user,assistant,assistant,user,assistant,user,assistant,assistant,command,output,meta,compact,summary,assistant,command,output,user", `items in file order: ${kinds}`);
  ok(it[0].text === "Reply with the single word PONG." && it[1].blocks[0].text === "PONG", "a prompt and its reply (text blocks)");
  const call = it[3].blocks[0];
  ok(call.type === "tool_use" && call.name === "bash" && call.input.command === "sleep 3 && touch made.txt", "a toolCall is a tool_use with its arguments as input");
  ok(call.result && call.result.text === "(no output)" && call.result.isError === false, "… the toolResult message is paired onto it");
  ok(it[7].text === "改一下 README 的标题", "a string user content (Chinese) is a prompt verbatim");
  const ed = it[8];
  ok(ed.blocks.map((b) => b.type).join() === "thinking,text,tool_use" && ed.blocks[2].input.path === "README.md", "thinking + text + toolCall in one message, in order");
  ok(ed.blocks[2].result.isError === true && /Could not find/.test(ed.blocks[2].result.text), "… a failed tool result is an error result");
  ok(ed.usage && ed.usage.cacheRead === 30000 && ed.usage.cacheCreate === 500 && ed.usage.input === 10, "usage mapped (input / cacheWrite / cacheRead)");
  ok(it[9].error === true && it[9].blocks[0].text === "429 rate limited", "an error reply shows its errorMessage, marked error");
  ok(it[10].name === "!" && it[10].args === "ls" && it[11].text.trim() === "README.md", "a bash run at Pi's prompt is ! + its output");
  ok(it[12].text === "Injected note" && !it.some((x) => x.text === "Hidden note"), "a displayed custom message is a meta line, a hidden one nothing");
  ok(it[13].preTokens === 50000 && it[14].text === "Earlier: changed the README title.", "a compaction is the boundary + its summary");
  ok(it[15].blocks.length === 1 && it[15].blocks[0].text === "Aborted" && !it[15].error, "an aborted reply with nothing in it says Aborted (not an error)");
  ok(it[16].args === "ls nope" && it[17].text === "ls: nope: No such file\nexit 2", "a failed ! command shows its exit code");
  ok(it[18].kind === "user" && it[18].text === "<bash-input>rm x</bash-input>", "a Pi prompt that looks like claude's envelope stays a prompt");
  ok(!it.some((x) => x.kind === "system"), "the system message (prompt + tools), usage, custom state and labels draw nothing");
  ok(conv.model === "claude-sonnet-4-5", "the model_change pick stands over a later reply's physical model");
  ok(conv.effort === null, "thinking level off at the end → no effort shown");
  ok(conv.title === null, "session_info with an empty name clears the title");
  const mid = createConversation({ dialect: "pi" });
  const lines = readFileSync(chatFx, "utf-8").split("\n");
  const part = join(mkdtempSync(join(tmpdir(), "pichat-")), "s.jsonl");
  writeFileSync(part, lines.slice(0, 18).join("\n") + "\n");
  readConversation(part, mid);
  ok(mid.effort === "high", "thinking level high mid-session → effort high (Pi's own level)");
  const named = createConversation({ dialect: "pi" });
  writeFileSync(part, lines.slice(0, 25).join("\n") + "\n");
  readConversation(part, named);
  ok(named.title === "README work", "session_info name is the title");
  // Tail-first read + backfill: the same picture as a forward read.
  const shape = (c) => JSON.stringify(c.items.map((x) => [x.kind, x.text, x.name, x.args, (x.blocks || []).map((b) => [b.type, b.text, b.id, b.result?.text])]));
  for (const tail of [600, 1500, 3000]) {
    const t = createConversation({ dialect: "pi" });
    do readConversation(chatFx, t, { tailBytes: tail, chunkBytes: 700 }); while (!t.complete);
    while (t.headEnd > 0) backfillBefore(chatFx, t, Number.MAX_SAFE_INTEGER, 1000, Date.now() + 5000, { tailBytes: tail, chunkBytes: 700 });
    ok(shape(t) === shape(conv), `tail-first (${tail} B) + backfill = the forward read`);
    ok(t.model === conv.model && t.effort === conv.effort && t.title === conv.title, `… and the same model / effort / title (${t.model}, ${t.effort}, ${t.title})`);
  }
  const w = conversationWire(conv, { conversationId: "x" });
  ok(w.items.length === conv.items.length && w.model === "claude-sonnet-4-5", "the wire carries the items and the model");
  const claudeConv = createConversation();
  readConversation(chatFx, claudeConv);
  ok(claudeConv.items.length === 0, "the same file read as claude draws nothing (the dialect decides)");
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
