/**
 * Codex backend (OpenAI's codex CLI, TUI 0.174) — server/codex-state.js: the
 * screen reader, the terminal title, the paste guard, process identity, where
 * codex lives and the rollout store (identity + resume).
 *
 * Fixtures in fixtures/codex/ are `tmux capture-pane -p` captures of codex
 * 0.174.0 in a throwaway folder (OCI, 2026-12-06; the folder rewritten to
 * /work/demo): the fresh composer, a turn running ("• Working (Ns • esc to
 * interrupt)"), the command approval, folder trust, a typed draft, a prompt
 * typed but not yet submitted, the box right after Enter (no status row yet)
 * and the composer after a turn.
 *
 * Run: node test/unit/test-codex-state.js
 */
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync, rmSync, chmodSync, utimesSync } from "fs";
import { join, dirname } from "path";
import { tmpdir } from "os";
import { fileURLToPath } from "url";
import { detectCodexState, codexTitle, codexPasteHold, CODEX_CMD_RE, CODEX_ARGS_RE, codexCmdCandidate, codexIsUp, resolveCodex, codexHome, codexStore, codexRolloutMeta, newestCodexRollout, interactiveRollout } from "../../server/codex-state.js";
import { CursorRuntimeTracker } from "../../server/cursor-resume.js";
import { decideResume } from "../../server/resume.js";
import { createConversation, readConversation, backfillBefore, conversationWire } from "../../server/conversation.js";

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.error(`  ✗ ${msg}`); }
}
const here = dirname(fileURLToPath(import.meta.url));
const fx = (name) => readFileSync(join(here, "fixtures", "codex", `${name}.txt`), "utf8").split("\n");
const read = (name, opts) => detectCodexState(fx(name), opts);

console.log("\n── screens ──");
{
  const s = read("idle-fresh");
  ok(s.state === null && s.composer?.empty === true && s.promptVisible, "fresh composer (placeholder) → at the prompt, empty box");
  ok(s.footer?.model === "GPT-6.1-Sol high", `footer model (${JSON.stringify(s.footer)})`);
  ok(codexPasteHold(s) === null, "empty box → paste allowed");
}
{
  const s = read("done2");
  ok(s.state === null && s.composer?.empty === true, "after a turn → at the prompt, empty box");
}
for (const n of ["working", "w1"]) {
  const s = read(n);
  ok(s.state === "working" && /esc to interrupt/.test(s.status || ""), `${n}: "• Working (… esc to interrupt)" over the box → working (${s.status})`);
  ok(codexPasteHold(s) === null, `${n}: empty box mid-turn → paste allowed (codex takes it into the turn)`);
}
{
  const s = read("approval");
  ok(s.state === "blocked" && s.blockReason === "Needs input" && s.codexDialog?.kind === "approval", "command approval → blocked Needs input");
  ok(/^Would you like to run/.test(s.codexDialog.question || ""), `question read (${s.codexDialog.question})`);
  const o = s.codexDialog.options;
  ok(o.length === 3 && o[0].label === "Yes, proceed" && o[0].key === "y" && o[0].selected && o[1].key === "p" && o[2].key === "esc", `options with keys, first selected (${JSON.stringify(o.map((x) => [x.n, x.key, x.selected]))})`);
  ok(/approval/.test(codexPasteHold(s) || ""), "approval → paste held");
}
{
  const s = read("trust");
  ok(s.state === "blocked" && s.codexDialog?.kind === "trust" && s.codexDialog.options[0].label === "Trust and continue", "folder trust → blocked trust");
  ok(/trust/.test(codexPasteHold(s) || ""), "trust → paste held");
}
{
  const s = read("draft2");
  ok(s.state === null && s.composer.text === "draft text" && !s.composer.empty, "a draft in the box → at the prompt with text");
  ok(/holds text/.test(codexPasteHold(s) || ""), "draft → paste held");
}
{
  const s = read("t1");
  ok(s.state === null && /^Create a file named b\.txt/.test(s.composer.text), "a typed, unsent prompt → text in the box, not working");
  ok(!!codexPasteHold(s), "unsent prompt → paste held");
}
{
  const s = read("u1");
  ok(s.state === null && s.composer.empty, "just after Enter, before the status row → at the prompt");
}
{
  // A long draft: the box grows past a dozen rows — still read, still a draft.
  const L = fx("draft2"), at = L.findIndex((l) => /^› draft text/.test(l));
  const tall = [...L.slice(0, at + 1), ...Array.from({ length: 20 }, (_, i) => `  line ${i}`), ...L.slice(at + 1)];
  const s = detectCodexState(tall);
  ok(s.state === null && s.composer.text.split("\n").length === 21 && !!codexPasteHold(s), `a 21-line draft → read as text in the box (${s.state})`);
}
{
  // Queued messages previewed between the status row and the box.
  const L = fx("working"), w = L.findIndex((l) => /esc to interrupt/.test(l));
  const q = [...L.slice(0, w + 1), ...Array.from({ length: 10 }, (_, i) => (i % 2 ? `    more of message ${i}` : `  ↳ queued message ${i}`)), ...L.slice(w + 1)];
  ok(detectCodexState(q).state === "working", "queued-message previews under the status row → still working");
}
ok(detectCodexState([]).state === "unknown" && detectCodexState(["", "  "]).state === "unknown", "blank pane → unknown");
ok(detectCodexState(["$ ls", "a b c"]).state === "unknown", "a shell screen → unknown");
ok(codexPasteHold({ state: "unknown" }) !== null, "unknown screen → paste held");
{
  // The composer cut off (the box is not near the bottom): never read as at rest.
  const lines = [...fx("idle-fresh"), ...Array(12).fill("some output line")];
  ok(detectCodexState(lines).state === "unknown", "a box far above the last drawn row → unknown");
}

console.log("\n── terminal title ──");
ok(codexTitle("[ ! ] Action Required | thread | demo") === "approval" && codexTitle("[ . ] Action Required | thread | demo") === "approval", "both blink frames of Action Required → approval");
ok(codexTitle("⠸ thread | demo") === "working", "braille spinner first → working");
ok(codexTitle("demo") === null && codexTitle("") === null && codexTitle(undefined) === null, "any other title → no signal");
ok(codexTitle("my Action Required notes") === null, "the words elsewhere in the title → no signal");
{
  const s = read("idle-fresh", { title: "[ ! ] Action Required | t | demo" });
  ok(s.state === "blocked" && s.signal === "title" && s.codexDialog?.kind === "approval", "approval title over the box at rest → blocked (signal title)");
  ok(!!codexPasteHold(s), "→ paste held");
}
{
  const s = detectCodexState(["something codex draws", "that the reader does not know"], { title: "[ ! ] Action Required | t | demo" });
  ok(s.state === "blocked" && s.screenUnknown === true, "approval title over an unreadable screen → blocked, screenUnknown");
}
{
  const s = read("working", { title: "[ ! ] Action Required | t | demo" });
  ok(s.state === "working", "a screen that reads working wins over the approval title");
}
{
  const s = read("idle-fresh", { title: "⠋ t | demo" });
  ok(s.state === "working" && s.signal === "title", "spinner title over the box at rest → working (signal title)");
  ok(read("approval", { title: "⠋ t | demo" }).state === "blocked", "the approval screen wins over a spinner title");
  ok(detectCodexState(["x"], { title: "⠋ t" }).state === "unknown", "a spinner title over an unreadable screen → still unknown");
}

console.log("\n── process identity ──");
ok(CODEX_CMD_RE.test("codex") && !CODEX_CMD_RE.test("codex-x") && !CODEX_CMD_RE.test("node"), "pane command codex");
ok(CODEX_ARGS_RE.test("codex") && CODEX_ARGS_RE.test("/usr/local/bin/codex resume abc") && CODEX_ARGS_RE.test("node /opt/lib/node_modules/@openai/codex/bin/codex.js"), "argv shapes: codex, a path to codex, the npm wrapper");
ok(!CODEX_ARGS_RE.test("vim codex.md") && !CODEX_ARGS_RE.test("/usr/bin/codexx") && !CODEX_ARGS_RE.test("node server.js"), "not codex: an editor on codex.md, codexx, another node script");
ok(codexCmdCandidate("node") && codexCmdCandidate("codex") && !codexCmdCandidate("bash"), "candidates for the process-tree look: node/bun/codex");
ok(codexIsUp("codex", {}) && codexIsUp("node", { cursorProc: true }) && !codexIsUp("node", { cursorProc: false }) && !codexIsUp("", { cursorProc: true }), "codexIsUp: pane command, or the detector's process-tree answer");

console.log("\n── resolveCodex ──");
const tmp = mkdtempSync(join(tmpdir(), "hadron-codex-"));
{
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "codex"), "#!/bin/sh\n");
  ok(resolveCodex({ PATH: bin, HOME: tmp }) === null, "a non-executable codex on PATH → not found");
  chmodSync(join(bin, "codex"), 0o755);
  ok(resolveCodex({ PATH: bin, HOME: tmp }) === join(bin, "codex"), "an executable codex on PATH");
  ok(resolveCodex({ PATH: "relative/bin", HOME: tmp }) === null, "relative PATH entries skipped");
  ok(resolveCodex({ HADRON_CODEX: join(tmp, "nope"), PATH: bin, HOME: tmp }) === null, "HADRON_CODEX never falls back");
  ok(resolveCodex({ HADRON_CODEX: join(bin, "codex"), PATH: "", HOME: tmp }) === join(bin, "codex"), "HADRON_CODEX override");
  ok(codexHome({ CODEX_HOME: "/x/ch" }, "/h") === "/x/ch" && codexHome({ CODEX_HOME: "rel" }, "/h") === "/h/.codex" && codexHome({}, "/h") === "/h/.codex", "CODEX_HOME (absolute only), else ~/.codex");
}

console.log("\n── rollout store ──");
const root = join(tmp, "sessions");
const cwd = join(tmp, "proj"), other = join(tmp, "other");
mkdirSync(cwd); mkdirSync(other);
const ID = (n) => `0199aaaa-bbbb-7ccc-8ddd-${String(n).padStart(12, "0")}`;
function rollout(n, { dir = cwd, source = "cli", originator = "codex-tui", when = Date.now(), day = new Date(when) } = {}) {
  const d = join(root, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
  mkdirSync(d, { recursive: true });
  const f = join(d, `rollout-2026-12-06T01-02-03-${ID(n)}.jsonl`);
  writeFileSync(f, JSON.stringify({ timestamp: new Date(when).toISOString(), type: "session_meta", payload: { id: ID(n), cwd: dir, originator, source, cli_version: "0.174.0" } }) + "\n" + JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "hi" } }) + "\n");
  utimesSync(f, when / 1000, when / 1000);
  return f;
}
const now = Date.now();
const f1 = rollout(1, { when: now - 60000 });
rollout(2, { when: now - 30000, source: "exec" });          // a `codex exec` review in the same folder
rollout(3, { when: now - 20000, dir: other });              // another folder
rollout(4, { when: now - 10000, source: { subagent: "x" } }); // a sub-agent thread
{
  const m = codexRolloutMeta(cwd, ID(1), root);
  ok(m && m.file === f1 && m.hasConversation === true && Math.abs(m.updatedAtMs - (now - 60000)) < 2000, "meta: the cli rollout of this folder");
  ok(codexRolloutMeta(cwd, ID(2), root) === null, "an exec rollout is not this agent's");
  ok(codexRolloutMeta(cwd, ID(3), root) === null, "a rollout of another folder → null");
  ok(codexRolloutMeta(cwd, ID(4), root) === null, "a sub-agent rollout → null");
  ok(codexRolloutMeta(cwd, "../../etc/passwd", root) === null && codexRolloutMeta(cwd, ID(99), root) === null, "a path-shaped or unknown id → null");
  const n = newestCodexRollout(cwd, 0, root);
  ok(n && n.chatId === ID(1), `newest: skips exec / other-folder / sub-agent rollouts (${n?.chatId})`);
  ok(newestCodexRollout(cwd, now - 50000, root) === null, "newest since: nothing of this folder written after it");
  rollout(5, { when: now - 5000 });
  ok(newestCodexRollout(cwd, now - 50000, root)?.chatId === ID(5), "a later cli rollout is the newest");
  const old = new Date(now - 10 * 86400000);
  rollout(6, { when: now - 1000, day: old }); // last week's session, resumed and written to just now
  ok(newestCodexRollout(cwd, now - 50000, root)?.chatId === ID(6), "a resumed session filed under an old day directory is the newest");
  ok(codexRolloutMeta(cwd, ID(6), root) !== null, "…and its meta is found");
  const st = codexStore(root);
  ok(st.dialect === "codex" && st.exists(cwd, ID(1)) && !st.exists(cwd, ID(2)) && st.where() === root && st.file(cwd, ID(5)) !== null, "codexStore: exists / where / file");
  ok(codexRolloutMeta(join(tmp, "proj", "."), ID(1), root) !== null, "the cwd compared by real path");
  // 0.174: a session opened from the Agent Command Center home screen is source "vscode", originator codex-tui.
  rollout(8, { when: now - 500, source: "vscode" });
  ok(newestCodexRollout(cwd, now - 50000, root)?.chatId === ID(8) && codexRolloutMeta(cwd, ID(8), root) !== null, "a TUI session opened from the home screen (source vscode, originator codex-tui) is this agent's");
  rollout(9, { when: now - 300, source: "vscode", originator: "codex_vscode" });
  rollout(10, { when: now - 200, source: "exec", originator: "codex_exec" });
  ok(newestCodexRollout(cwd, now - 50000, root)?.chatId === ID(8) && codexRolloutMeta(cwd, ID(9), root) === null && codexRolloutMeta(cwd, ID(10), root) === null, "an IDE extension's session and a codex exec run never are");
  ok(interactiveRollout({ source: "cli" }) && !interactiveRollout({ source: { subagent: "x" }, originator: "codex-tui" }) && !interactiveRollout(null), "interactiveRollout: cli, never a sub-agent object");
  ok(!interactiveRollout({ source: "mcp", originator: "codex-tui" }) && !interactiveRollout({ source: "app_server", originator: "codex-tui" }), "…nor a source it does not name (cli / vscode only)");
}

console.log("\n── tracker + resume decision (runtime codex) ──");
{
  const saves = [];
  let t = now;
  const session = { id: "cx", cwd, state: "idle" };
  const st = codexStore(root);
  const tr = new CursorRuntimeTracker(session, { save: (s, u) => saves.push(u), chatMeta: st.meta, newestChat: st.newest, where: st.where, runtime: "codex", isUp: codexIsUp, label: "codex agent", now: () => t });
  for (let i = 0; i < 3; i++) { tr.observe("codex"); t += 1000; }
  ok(session.runtime.desiredRuntime === "codex" && !session.runtime.sessionId, "settles to codex; no id before a turn was seen");
  // A turn: the pane worked and a rollout of this folder was written after the launch.
  session.state = "working"; tr.observe("codex"); session.state = "idle";
  rollout(7, { when: t + 500 });
  t += 60000; tr.observe("codex");
  ok(session.runtime.sessionId === ID(7) && session.runtime.confidence === "correlated" && session.runtime.transcriptSeen === true, `the folder's newest cli rollout after a working turn → correlated (${session.runtime.sessionId})`);
  session.runtime.lastObservedAt = new Date(t).toISOString();
  const d = decideResume(session.runtime, { now: t, runtimeName: "codex", generation: "g1" });
  ok(d.resume === true && d.sessionId === ID(7), "decideResume(codex) → resume that session");
  ok(decideResume(session.runtime, { now: t, runtimeName: "cursor", generation: "g1" }).resume === false, "a codex checkpoint never resumes as cursor");
  for (let i = 0; i < 3; i++) { tr.observe("bash"); t += 1000; }
  ok(!!session.runtime.cleanExitAt && session.runtime.desiredRuntime === "shell", "codex → shell for 3 polls → clean-exit tombstone");
}

// ── the chat view over codex's rollout (conversation.js dialect "codex") ──
// fixtures/codex/rollout-chat.jsonl is synthetic (shapes of codex 0.174's records).
{
  console.log("\n[chat: codex rollout → conversation items]");
  const chatFx = join(here, "fixtures", "codex", "rollout-chat.jsonl");
  const conv = createConversation({ dialect: "codex" });
  ok(readConversation(chatFx, conv) === true && conv.complete, "the fixture reads whole");
  const it = conv.items;
  const kinds = it.map((x) => x.kind).join(",");
  ok(kinds === "user,assistant,assistant,assistant,assistant,assistant,assistant,assistant,assistant,assistant,assistant,turn,user,assistant,turn,compact,summary,user,assistant,assistant", `items in file order: ${kinds}`);
  ok(it[0].text === "把 README 的标题改一下\n[image: /work/demo/shot.png]", "a UserMessage is the prompt (Chinese verbatim, a local image as its path)");
  ok(!it.some((x) => x.kind === "user" && /environment_context|permissions/.test(x.text || "")), "the injected context and developer messages draw nothing");
  ok(it[1].blocks[0].type === "thinking" && it[1].blocks[0].text === "**Looking at the README**", "a Reasoning summary is a thinking block, an empty one nothing");
  ok(it[2].blocks[0].text === "I'll read the README first." && it[10].blocks[0].text === "Done — the title is **Demo project**.", "commentary and final answer are reply text");
  const b = (i) => it[i].blocks[0];
  ok(b(3).name === "Bash" && b(3).input.command === "sed -n 1,5p README.md" && b(3).result.text === "# Demo\n" && !b(3).result.isError, "a command is Bash with the shell's -lc argument, its output paired");
  ok(b(4).result.isError && b(4).result.text === "ls: nope: No such file\nexit 2", "a failed command is ✗ with its exit code");
  ok(b(5).name === "Edit" && b(5).input.file_path === "/work/demo/README.md" && /^@@ -1,1 \+1,1 @@\n-# Demo\n\+# Demo project/.test(b(5).input.unified_diff) && !("move_path" in b(5).input), "an update is Edit carrying the unified diff");
  ok(b(6).name === "Write" && b(6).input.content === "notes\n" && b(7).name === "Delete" && b(7).input.file_path === "/work/demo/old.txt", "an add is Write, a delete Delete — one card per file");
  ok(new Set([b(5).id, b(6).id, b(7).id]).size === 3 && !b(7).result.isError, "… with distinct ids, each with the change's result");
  ok(b(8).name === "WebSearch" && b(8).input.query === "markdown title syntax" && b(8).result.text === "Basic Syntax", "a web search: the query, the result titles");
  ok(b(9).name === "Read" && b(9).input.file_path === "/work/demo/shot.png", "an image view is a Read of the image");
  ok(it[11].durationMs === 9000 && it[14].durationMs === 1200, "task_complete is the turn's duration");
  ok(it[13].error === true && /usage limit/.test(it[13].blocks[0].text), "a turn that ended in an error shows it as an error reply");
  ok(it[16].text === "Earlier: renamed the README title.", "a compaction is the boundary + its summary");
  ok(it[17].text === "<bash-input>rm x</bash-input>", "a prompt shaped like claude's envelopes stays a prompt");
  ok(b(18).name === "Agent" && /started \/root\/review/.test(b(18).input.description) && b(19).name === "clock.sleep", "a sub-agent is Agent, another extension its kind");
  ok(conv.model === "gpt-6.1-sol" && conv.effort === "high", "model + effort from the last turn_context");
  const shape = (c) => JSON.stringify(c.items.map((x) => [x.kind, x.text, x.durationMs, (x.blocks || []).map((k) => [k.type, k.text, k.id, k.name, k.result?.text])]));
  for (const tail of [900, 2000, 4000]) {
    const t = createConversation({ dialect: "codex" });
    do readConversation(chatFx, t, { tailBytes: tail, chunkBytes: 1000 }); while (!t.complete);
    while (t.headEnd > 0) backfillBefore(chatFx, t, Number.MAX_SAFE_INTEGER, 1000, Date.now() + 5000, { tailBytes: tail, chunkBytes: 1000 });
    ok(shape(t) === shape(conv) && t.model === conv.model && t.effort === conv.effort, `tail-first (${tail} B) + backfill = the forward read (${t.model}, ${t.effort})`);
  }
  const w = conversationWire(conv, { conversationId: "x" });
  ok(w.items.length === it.length && w.model === "gpt-6.1-sol", "the wire carries the items and the model");
  // 0.137-0.144: no item_completed, prompt / reply from user_message / agent_message.
  const legacy = join(tmp, "legacy.jsonl");
  writeFileSync(legacy, [
    { timestamp: "2026-10-01T00:00:01Z", type: "event_msg", payload: { type: "user_message", message: "hello", images: [], local_images: [], text_elements: [] } },
    { timestamp: "2026-10-01T00:00:02Z", type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: "{}", call_id: "x" } },
    { timestamp: "2026-10-01T00:00:03Z", type: "event_msg", payload: { type: "agent_message", message: "hi there", phase: "final_answer" } },
    { timestamp: "2026-10-01T00:00:03Z", type: "event_msg", payload: { type: "agent_message", message: "second, same ms", phase: "final_answer" } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const lc = createConversation({ dialect: "codex" });
  readConversation(legacy, lc);
  ok(lc.items.map((x) => x.kind).join() === "user,assistant,assistant" && lc.items[0].text === "hello" && lc.items[1].blocks[0].text === "hi there" && lc.items[2].blocks[0].text === "second, same ms", "an older rollout: user_message / agent_message as prompt / reply — two replies in one millisecond both drawn");
  // Edge records: a declined command, an item type not mapped yet, an aborted turn, effort "none".
  const edge = join(tmp, "edge.jsonl");
  const ic = (item) => ({ timestamp: "2026-12-06T00:00:01Z", type: "event_msg", payload: { type: "item_completed", turn_id: "t1", item } });
  writeFileSync(edge, [
    { timestamp: "2026-12-06T00:00:00Z", type: "turn_context", payload: { model: "gpt-6.1-sol", effort: "high" } },
    ic({ type: "CommandExecution", id: "c1", command: ["/bin/bash", "-lc", "rm -rf build"], status: "declined", exit_code: null }),
    ic({ type: "CommandExecution", id: "c2", command: ["/bin/bash", "-lc", "true"], exit_code: 0 }),
    ic({ type: "McpToolCall", id: "m1", server: "x", tool: "y" }),
    { timestamp: "2026-12-06T00:00:02Z", type: "event_msg", payload: { type: "turn_aborted", turn_id: "t1", reason: "interrupted" } },
    { timestamp: "2026-12-06T00:00:03Z", type: "turn_context", payload: { model: "gpt-6.1-sol", effort: "none" } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const ec = createConversation({ dialect: "codex" });
  readConversation(edge, ec);
  const eb = (i) => ec.items[i]?.blocks?.[0];
  ok(eb(0).name === "Bash" && eb(0).result.isError && eb(1).result && !eb(1).result.isError, "a declined command is ✗; one with no status and exit 0 is ✓");
  ok(eb(2).name === "McpToolCall" && eb(2).result, "an item type not mapped yet is a card named by its type");
  ok(eb(3).type === "text" && eb(3).text === "Aborted", "an aborted turn says so");
  ok(ec.effort === null && ec.piSet.has("effort"), "effort none reads as no effort (and stands)");
  const claudeConv = createConversation();
  readConversation(chatFx, claudeConv);
  ok(claudeConv.items.length === 0, "the same file read as claude draws nothing (the dialect decides)");
}

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
