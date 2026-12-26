/**
 * Conversation model + draft API (server/conversation.js, the chat view's
 * source of truth — block G1 of design-notes/chat-view-design.md).
 *
 *   - ingestRecord (pure): an assistant message's records (thinking / text /
 *     tool_use, one record each, same message.id) become ONE item with blocks
 *     in order; a tool_result user record lands on its tool_use block (rev
 *     bumped, ord unchanged); user prompts, slash-command envelopes,
 *     local-command output, meta, compaction summary + boundary, turn
 *     duration, queue operations, api errors; sidechain records ignored;
 *     duplicate uuids ignored; title/mode/permissionMode carried; text clipped
 *     with `truncated`, tool inputs clipped per string, results clipped
 *   - task notifications: one `notice` item (status / summary / duration / tools
 *     parsed), the user record of an enqueued one is `dup`, a person's prompt
 *     that starts with the tag stays a prompt
 *   - readConversation: incremental cursor — a second read ingests only the
 *     appended records; a torn tail waits; `after=` returns changed items
 *     (an old assistant item whose tool result just landed included); a
 *     replaced file (inode) and a shrunken file restart from zero; a record
 *     longer than a chunk is read whole; eviction past maxItems flags truncated
 *   - conversationWire paging: tail / before / after + more
 *   - HTTP: GET /conversation 401 without the token, 404 unknown/archived,
 *     {conversationId:null} for a shell agent, items for a seeded transcript
 *     (CLAUDE_CONFIG_DIR relocated), the session id in NO response body;
 *     draft GET/PATCH with revision + 409 on conflict, empty clears, persisted
 *     on the record and short form on the token-bearing list only
 *
 * Run: node test/unit/test-conversation.js
 */
import "./hadron-home.js";
import { spawn, spawnSync } from "child_process";
import { mkdtempSync, readFileSync, writeFileSync, appendFileSync, mkdirSync, rmSync, renameSync } from "fs";
import { tmpdir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { randomUUID } from "crypto";
import { claudeProjectDir } from "../../server/resume.js";
import { BLOCKS_MAX, createConversation, ingestRecord, readConversation, backfillConversation, backfillBefore, TAIL_ORD_BASE, TURN_FILES_MAX, stripAnsi, conversationWire, conversationIdFor, clipInput, validateDraftPatch, safeDraft, TEXT_MAX, INPUT_TEXT_MAX, RESULT_TEXT_MAX, PAGE_DEFAULT, piRecords, codexRecords } from "../../server/conversation.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..");
const PORT = 6500 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;
let passed = 0, failed = 0;
function ok(cond, msg) { if (cond) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SID = randomUUID();
const T = (i) => new Date(Date.UTC(2026, 9, 11, 10, 0, i)).toISOString();
let n = 0;
const uid = () => `u-${++n}`;
const user = (text, i, extra = {}) => ({ type: "user", uuid: uid(), sessionId: SID, timestamp: T(i), message: { role: "user", content: text }, ...extra });
const result = (toolUseId, content, i, extra = {}) => ({ type: "user", uuid: uid(), sessionId: SID, timestamp: T(i), toolUseResult: {}, message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content, ...extra }] } });
const asst = (blocks, i, id, extra = {}) => ({ type: "assistant", uuid: uid(), sessionId: SID, timestamp: T(i), message: { id, role: "assistant", model: "claude-x", content: blocks, stop_reason: extra.stop ?? "tool_use", usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 5 } }, ...extra });
const line = (r) => JSON.stringify(r) + "\n";

console.log("[ingestRecord — pure]");
{
  const conv = createConversation();
  const recs = [
    { type: "ai-title", aiTitle: "the title", sessionId: SID },
    { type: "mode", mode: "normal", sessionId: SID },
    { type: "permission-mode", permissionMode: "auto", sessionId: SID },
    user("<command-name>/hadron-whoami</command-name>\n<command-message>x</command-message>\n<command-args>foo bar</command-args>", 0),
    user("<local-command-stdout>agent: a1</local-command-stdout>", 1),
    user("把这个做了", 2),
    user("hook context", 3, { isMeta: true }),
    asst([{ type: "thinking", thinking: "hmm", signature: "sig" }], 4, "m1"),
    asst([{ type: "text", text: "看一下。" }], 5, "m1"),
    asst([{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls", description: "List" } }], 6, "m1"),
    { type: "queue-operation", operation: "enqueue", timestamp: T(7), sessionId: SID, content: "后面再做这个" },
    result("t1", "a.txt\nb.txt", 8),
    { type: "user", uuid: "side-1", isSidechain: true, timestamp: T(9), message: { role: "user", content: "subagent prompt" } },
    { type: "assistant", uuid: "side-2", isSidechain: true, timestamp: T(9), message: { id: "m-side", role: "assistant", content: [{ type: "text", text: "subagent reply" }] } },
    asst([{ type: "text", text: "完成了。" }], 10, "m2", { stop: "end_turn" }),
    { type: "system", subtype: "turn_duration", uuid: uid(), timestamp: T(11), durationMs: 6000, sessionId: SID },
    { type: "system", subtype: "compact_boundary", uuid: uid(), timestamp: T(12), content: "Conversation compacted", level: "info", compactMetadata: { trigger: "auto", preTokens: 160000 }, sessionId: SID },
    user("This session is being continued…", 13, { isCompactSummary: true }),
    { type: "system", subtype: "informational", uuid: uid(), timestamp: T(14), content: "note", level: "warning", isMeta: true, sessionId: SID },
    { type: "assistant", uuid: uid(), timestamp: T(15), isApiErrorMessage: true, message: { id: "m3", role: "assistant", content: [{ type: "text", text: "API Error: 529" }] } },
    { type: "last-prompt", lastPrompt: "x", leafUuid: "y", sessionId: SID },
    { type: "attachment", uuid: uid(), attachment: {}, sessionId: SID },
  ];
  for (const r of recs) ingestRecord(conv, r);
  const kinds = conv.items.map((i) => i.kind);
  ok(JSON.stringify(kinds) === JSON.stringify(["command", "output", "user", "meta", "assistant", "queue", "assistant", "turn", "compact", "summary", "system", "assistant"]), `item kinds in file order: ${kinds.join(",")}`);
  ok(conv.title === "the title" && conv.mode === "normal" && conv.permissionMode === "auto", "title / mode / permissionMode carried on the conversation");
  const cmd = conv.items[0];
  ok(cmd.name === "/hadron-whoami" && cmd.args === "foo bar", `command envelope → name + args (${cmd.name} ${cmd.args})`);
  ok(conv.items[1].text === "agent: a1", "local-command-stdout → output text");
  ok(conv.items[2].text === "把这个做了" && conv.items[2].at === T(2), "user prompt with its time");
  ok(conv.items[3].kind === "meta" && conv.items[3].text === "hook context", "isMeta record is a meta item (kept, hidden by the client)");
  const a1 = conv.items[4];
  ok(a1.id === "a:m1" && a1.blocks.map((b) => b.type).join(",") === "thinking,text,tool_use", "three records, one message.id → one item with blocks thinking,text,tool_use");
  ok(a1.blocks[0].text === "hmm" && a1.blocks[1].text === "看一下。" && a1.blocks[2].name === "Bash" && a1.blocks[2].input.command === "ls", "block contents");
  ok(a1.blocks[2].result && a1.blocks[2].result.text === "a.txt\nb.txt" && a1.blocks[2].result.isError === false && a1.blocks[2].result.at === T(8), "tool_result paired onto its tool_use block");
  ok(a1.at === T(6) && a1.stopReason === "tool_use" && a1.model === "claude-x" && a1.usage.cacheRead === 30, "assistant item carries the last record's time, stop_reason, model, usage");
  ok(a1.ord === 5 && conv.items[5].ord === 6 && a1.rev > conv.items[5].rev, "the tool result bumped the assistant item's rev past the queue item that followed it, ord unchanged");
  ok(conv.items[5].op === "enqueue" && conv.items[5].text === "后面再做这个", "queue-operation → queue item");
  ok(!conv.items.some((i) => (i.text || "").includes("subagent")) && !conv.byMsgId.has("m-side"), "sidechain records ignored");
  ok(conv.items[7].durationMs === 6000, "turn_duration → turn item");
  ok(conv.items[8].trigger === "auto" && conv.items[8].preTokens === 160000, "compact_boundary → compact item with trigger + preTokens");
  ok(conv.items[9].kind === "summary" && conv.items[9].text.startsWith("This session"), "compaction summary is a summary item, not a user prompt");
  ok(conv.items[10].level === "warning" && conv.items[10].subtype === "informational", "other system records keep subtype + level");
  ok(conv.items[11].error === true && conv.items[11].blocks[0].text === "API Error: 529", "api error message flagged");
  ok(conv.lastAt === T(15), "lastAt = last user/assistant time");
  const before = conv.rev;
  ingestRecord(conv, recs[5]); ingestRecord(conv, recs[9]); ingestRecord(conv, recs[11]);
  ok(conv.items.length === 12 && conv.rev === before && a1.blocks.length === 3, "duplicate uuids (user, assistant block, tool result) are ignored");
  ok(!JSON.stringify(conversationWire(conv)).includes(SID), "no session id anywhere on the wire");
}

console.log("\n[model + effort — the composer bar]");
{
  const conv = createConversation();
  ok(conv.model === null && conv.effort === null, "a fresh conversation knows no model or effort");
  ingestRecord(conv, asst([{ type: "text", text: "hi" }], 1, "mm1", { stop: "end_turn", effort: "high" }));
  ok(conv.model === "claude-x" && conv.effort === "high", `the assistant record's message.model and top-level effort (${conv.model} / ${conv.effort})`);
  ingestRecord(conv, { type: "assistant", uuid: uid(), timestamp: T(2), isApiErrorMessage: true, effort: "bogus", message: { id: "mm2", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "Prompt is too long" }] } });
  ok(conv.model === "claude-x" && conv.effort === "high", "a <synthetic> / API-error record and an unknown effort move neither");
  ingestRecord(conv, user("<local-command-stdout>Set model to \u001b[1mOpus 5.5 (1M context)\u001b[22m and saved as your default for new sessions</local-command-stdout>", 3));
  ok(conv.model === "Opus 5.5 (1M context)", `"Set model to …" output (ANSI bold) → the label claude printed (${conv.model})`);
  ingestRecord(conv, user("<local-command-stdout>Kept model as `Sonnet 5.5 (default)`</local-command-stdout>", 4));
  ok(conv.model === "Sonnet 5.5", `"Kept model as …" with backticks and " (default)" → ${conv.model}`);
  ingestRecord(conv, user("<local-command-stdout>Set effort level to xhigh: deeper reasoning</local-command-stdout>", 5));
  ok(conv.effort === "xhigh", `"Set effort level to xhigh…" → ${conv.effort}`);
  ingestRecord(conv, user("<local-command-stdout>Set effort level to turbo</local-command-stdout>", 6));
  ok(conv.effort === "xhigh", "an effort level outside low…max/auto is ignored");
  ingestRecord(conv, user("<local-command-stdout>Set model to Opus 5.5\nand some other output</local-command-stdout>", 6));
  ok(conv.model === "Sonnet 5.5", `a "Set model to …" output running over more than one line moves nothing (${JSON.stringify(conv.model)})`);
  ingestRecord(conv, user("<local-command-stdout>Kept model as Haiku\r\n</local-command-stdout>", 6));
  ok(conv.model === "Haiku", `a trailing line break is trimmed away (${JSON.stringify(conv.model)})`);
  ingestRecord(conv, user("<local-command-stdout>Kept model as Sonnet 5.5\u2028x</local-command-stdout>", 6));
  ok(conv.model === "Haiku", `…and a line separator inside the label refuses it too (${JSON.stringify(conv.model)})`);
  ingestRecord(conv, user("<local-command-stdout>Kept model as Sonnet 5.5</local-command-stdout>", 6));
  ingestRecord(conv, user("Set model to Evil", 7));
  ok(conv.model === "Sonnet 5.5", "a prompt that merely says \"Set model to …\" is not claude's output");
  ingestRecord(conv, asst([{ type: "text", text: "ok" }], 8, "mm3", { stop: "end_turn", effort: "medium" }));
  const w = conversationWire(conv, {});
  ok(w.model === "claude-x" && w.effort === "medium", `the next assistant record wins again, and the wire carries both (${w.model} / ${w.effort})`);
}

console.log("\n[codex turn_context: every effort codex writes]");
{
  const xc = createConversation({ dialect: "codex" });
  const tc = (effort, i) => { for (const x of codexRecords(xc, { timestamp: T(i), type: "turn_context", payload: { model: "gpt-x", effort } })) ingestRecord(xc, x); };
  const seen = [];
  for (const [i, e] of ["minimal", "xhigh", "max", "ultra", "persistent"].entries()) { tc(e, i + 1); seen.push(xc.effort); }
  ok(JSON.stringify(seen) === JSON.stringify(["minimal", "xhigh", "max", "ultra", "persistent"]), `a codex effort of codex's level shape is kept, max / ultra / persistent included (${seen.join(", ")})`);
  tc("none", 9);
  ok(xc.effort === null && xc.model === "gpt-x", "\"none\" = no effort");
  tc("High; rm", 10);
  ok(xc.effort === null, "a value outside the level shape moves nothing");
}

console.log("\n[claude 2.1.3xx: a local command is a system local_command record]");
{
  const conv = createConversation();
  const sys = (content, i, subtype = "local_command") => ({ type: "system", subtype, uuid: uid(), timestamp: T(i), level: "info", isMeta: false, content });
  ingestRecord(conv, sys("<command-name>/remote-control</command-name>\n            <command-message>remote-control</command-message>\n            <command-args></command-args>", 1));
  ingestRecord(conv, sys("<local-command-stdout></local-command-stdout>", 2));
  ingestRecord(conv, sys("/remote-control is active · Continue here", 3, "bridge_status"));
  ingestRecord(conv, sys("<command-name>/model</command-name>\n<command-args>opus</command-args>", 4));
  ingestRecord(conv, sys("<local-command-stdout>Set model to \u001b[1mOpus 5.5\u001b[22m</local-command-stdout>", 5));
  ingestRecord(conv, sys("something else", 6));
  const its = conversationWire(conv, {}).items;
  const kinds = its.map((x) => x.kind).join(",");
  ok(kinds === "command,system,command,output,system", `command, (empty output drawn as nothing), bridge status, command, output, other (${kinds})`);
  ok(its[0].name === "/remote-control" && its[0].args === "" && its[2].name === "/model" && its[2].args === "opus", "…the command's name and args come from the envelope");
  ok(conv.model === "Opus 5.5", `…and its output moves the composer bar's model (${conv.model})`);
}

console.log("\n[a ! command (bash mode) is a command item + its output]");
{
  const conv = createConversation();
  ingestRecord(conv, user("<bash-input>echo hadron-run-probe</bash-input>", 1));
  ingestRecord(conv, user("<bash-stdout>hadron-run-probe</bash-stdout><bash-stderr></bash-stderr>", 2));
  ingestRecord(conv, user("<bash-input>ls nope</bash-input>", 3));
  ingestRecord(conv, user("<bash-stdout></bash-stdout><bash-stderr>ls: nope: No such file</bash-stderr>", 4));
  const [c, o, c2, o2] = conv.items;
  ok(c.kind === "command" && c.name === "!" && c.args === "echo hadron-run-probe", `<bash-input> → command "!" with the command (${c.kind} ${c.name} ${c.args})`);
  ok(o.kind === "output" && o.text === "hadron-run-probe", `<bash-stdout> → output (${o.kind} ${JSON.stringify(o.text)})`);
  ok(c2.kind === "command" && o2.kind === "output" && o2.text === "ls: nope: No such file", "stderr alone is the output");
  ok(!conv.items.some((it) => it.kind === "user"), "no raw <bash-…> bubble");
  ingestRecord(conv, user("<bash-input> mkdir d </bash-input>", 5));
  ingestRecord(conv, user("<bash-stdout></bash-stdout><bash-stderr></bash-stderr>", 6));
  ingestRecord(conv, user("<bash-stdout>a</bash-stdout>\n<bash-stderr>b</bash-stderr>", 7));
  ingestRecord(conv, user("<bash-stderr>only err</bash-stderr>", 8));
  ingestRecord(conv, user("<bash-stdout>x</bash-stdout>", 9));
  ok(conv.items[4].args === "mkdir d" && conv.items.length === 8, `a command that printed nothing draws no output line; args trimmed (${conv.items.length} items)`);
  ok(conv.items[5].text === "a\nb" && conv.items[6].text === "only err" && conv.items[7].text === "x", "a newline between the tags, stderr alone, stdout alone");
  ingestRecord(conv, user("see <bash-input>x</bash-input>", 10));
  ok(conv.items[8].kind === "user", "a prompt that merely quotes the tags stays a prompt");
  // the envelopes are parsed in linear time: a prompt of 20k spaces between or
  // after the tags reads at once (review 2026-12-24, Opus O4)
  const sp = " ".repeat(20_000);
  const hostile = [`<bash-stdout>${sp}x`, `<bash-stdout></bash-stdout>${sp}x`, `${sp}x`, `<bash-input>${sp}x`, `<local-command-stdout>${sp}x`, `<bash-stdout>a</bash-stdout>${sp}<bash-stderr>b</bash-stderr>${sp}`];
  let worst = 0;
  for (const [k, t] of hostile.entries()) { const t0 = performance.now(); ingestRecord(conv, user(t, 20 + k)); worst = Math.max(worst, performance.now() - t0); }
  ok(worst < 20, `a 20k-space envelope reads in ${worst.toFixed(1)} ms (limit 20)`);
  ok(conv.items.at(-1).kind === "output" && conv.items.at(-1).text === "a\nb", "…and the well-formed one with spaces around the tags is still stdout + stderr");
  ok(conv.items.at(-2).kind !== "output", "…an unclosed envelope is no output");
}

console.log("\n[command output without terminal escapes]");
{
  const conv = createConversation();
  const E = "\u001b";
  ingestRecord(conv, user(`<bash-input>ls --color</bash-input>`, 1));
  ingestRecord(conv, user(`<bash-stdout>${E}[01;34msrc${E}[0m  ${E}[1;32mrun.sh${E}[0m</bash-stdout><bash-stderr>${E}[31mwarn${E}[39m</bash-stderr>`, 2));
  ingestRecord(conv, user(`<local-command-stdout>${E}]0;title${E}\\Set model to ${E}[1mOpus 5.5${E}[22m</local-command-stdout>`, 3));
  ingestRecord(conv, { type: "system", subtype: "local_command", uuid: uid(), sessionId: SID, timestamp: T(4), content: `<local-command-stdout>${E}[2K${E}[1Gdone ${E}]8;;https://x.test${E}\\link${E}]8;;${E}\\</local-command-stdout>` });
  ingestRecord(conv, user(`<bash-stdout>${E}[0m${E}[K</bash-stdout>`, 5));
  const outs = conv.items.filter((it) => it.kind === "output");
  ok(outs[0]?.text === "src  run.sh\nwarn", `colour codes stripped from <bash-stdout> + <bash-stderr> (${JSON.stringify(outs[0]?.text)})`);
  ok(outs[1]?.text === "Set model to Opus 5.5", `an OSC title + bold stripped from <local-command-stdout> (${JSON.stringify(outs[1]?.text)})`);
  ok(outs[2]?.text === "done link", `a local_command record: erase/cursor CSI and an OSC 8 link stripped, the link text kept (${JSON.stringify(outs[2]?.text)})`);
  ok(outs.length === 3, `output that was nothing but escapes draws no line (${outs.length} outputs)`);
  ok(conv.model === "Opus 5.5", `the model is still read from the stripped output (${conv.model})`);
  ok(stripAnsi("plain 中文 text") === "plain 中文 text" && stripAnsi(`a${E}[38;5;196mb${E}[0m`) === "ab", "plain text untouched; 256-colour SGR stripped");
}

console.log("\n[terminal escapes: linear time, bounded OSC, tool results]");
{
  const E = "\u001b", BEL = "\u0007";
  const time = (f) => { const t0 = process.hrtime.bigint(); const v = f(); return [v, Number(process.hrtime.bigint() - t0) / 1e6]; };
  const [o1, ms1] = time(() => stripAnsi(`${E}]`.repeat(500_000)));
  ok(ms1 < 200 && o1 === "", `1 MB of unterminated OSC openers strips in linear time (${ms1.toFixed(1)} ms, ${o1.length} chars left)`);
  const junk = Array.from({ length: 40_000 }, (_, i) => [`${E}[3${i % 8}m`, `${E}]0;t${i}`, `${E}[`, `${E}]8;;`, "x"][i % 5]).join("");
  const [, ms2] = time(() => stripAnsi(junk.repeat(Math.ceil(1_000_000 / junk.length)).slice(0, 1_000_000)));
  ok(ms2 < 200, `1 MB of mixed CSI / OSC junk strips under 200 ms (${ms2.toFixed(1)} ms)`);
  const sw = stripAnsi(`a${E}]0;never closed\nline two\nline three${BEL}b`);
  ok(/line two\nline three/.test(sw) && sw.startsWith("a0;never closed"), `an unterminated OSC does not swallow the lines up to a far BEL: only its opener goes (${JSON.stringify(sw)})`);
  const far = stripAnsi(`keep ${E}]0;x` + "y".repeat(5000) + `${BEL} tail`);
  ok(far.includes("y".repeat(5000)) && far.endsWith(" tail") && far.startsWith("keep "), `an OSC body longer than 4096 chars is not a title: only the opener goes (${far.length} chars)`);
  ok(stripAnsi(`a${E}]0;title${BEL}b${E}]8;;u${E}\\c`) === "abc", "terminated OSC titles and links still go whole");
  // clipped before stripping: a huge escape-laden result costs what the cap costs
  const conv = createConversation();
  ingestRecord(conv, asst([{ type: "tool_use", id: "r1", name: "Bash", input: { command: "ls --color" } }], 1, "r"));
  ingestRecord(conv, result("r1", `${E}[01;34msrc${E}[0m ok`, 2));
  ok(conv.items[0].blocks[0].result.text === "src ok", `a claude Bash tool result is stripped (${JSON.stringify(conv.items[0].blocks[0].result.text)})`);
  ingestRecord(conv, asst([{ type: "tool_use", id: "r2", name: "Bash", input: { command: "x" } }], 3, "r2"));
  const [, ms3] = time(() => ingestRecord(conv, result("r2", `${E}]`.repeat(2_000_000) + "z", 4)));
  const r2 = conv.items[1].blocks[0].result;
  ok(ms3 < 300 && r2.truncated === true && r2.text.length <= RESULT_TEXT_MAX, `a 4 MB escape-laden result is clipped to the cap before stripping (${ms3.toFixed(1)} ms, ${r2.text.length} chars)`);
  const xc = createConversation({ dialect: "codex" });
  const xin = (r) => { for (const x of codexRecords(xc, r)) ingestRecord(xc, x); };
  xin({ timestamp: T(5), type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", id: "c9", command: ["/bin/bash", "-lc", "ls"], status: "completed", aggregated_output: `${E}[32mgreen${E}[0m\n`, exit_code: 0 } } });
  const cx = xc.items.flatMap((it) => it.blocks || []).find((b) => b.type === "tool_use");
  ok(cx?.result && /^green/.test(cx.result.text) && !cx.result.text.includes(E), `codex CommandExecution output is stripped (${JSON.stringify(cx?.result?.text)})`);
  const pc = createConversation({ dialect: "pi" });
  const pin = (r) => { for (const x of piRecords(pc, r)) ingestRecord(pc, x); };
  pin({ type: "message", id: "p1", timestamp: T(6), message: { role: "assistant", content: [{ type: "toolCall", id: "pc1", name: "bash", arguments: { command: "ls" } }], stopReason: "toolUse" } });
  pin({ type: "message", id: "p2", timestamp: T(7), message: { role: "toolResult", toolCallId: "pc1", toolName: "bash", content: [{ type: "text", text: `${E}[1mbold${E}[22m` }], isError: false } });
  const px = pc.items.flatMap((it) => it.blocks || []).find((b) => b.type === "tool_use");
  ok(px?.result?.text === "bold", `Pi toolResult text is stripped (${JSON.stringify(px?.result?.text)})`);
}

console.log("\n[clipping + odd shapes]");
{
  const conv = createConversation();
  ingestRecord(conv, asst([{ type: "text", text: "x".repeat(TEXT_MAX + 5) }], 1, "big"));
  ok(conv.items[0].blocks[0].text.length === TEXT_MAX && conv.items[0].blocks[0].truncated === true, "a text block over TEXT_MAX is clipped + truncated");
  ingestRecord(conv, asst([{ type: "tool_use", id: "w1", name: "Write", input: { file_path: "/a", content: "y".repeat(INPUT_TEXT_MAX + 1), nested: { deep: ["z".repeat(INPUT_TEXT_MAX + 1)] } } }], 2, "w"));
  const tu = conv.items[1].blocks[0];
  ok(tu.input.content.length === INPUT_TEXT_MAX && tu.input.nested.deep[0].length === INPUT_TEXT_MAX && tu.inputTruncated === true && tu.input.file_path === "/a", "tool input strings clipped per field (nested too), inputTruncated");
  ingestRecord(conv, result("w1", [{ type: "text", text: "r".repeat(RESULT_TEXT_MAX + 1) }, { type: "image", source: {} }], 3, { is_error: true }));
  ok(tu.result.text.length === RESULT_TEXT_MAX && tu.result.truncated === true && tu.result.isError === true && tu.result.images === 1, "tool result clipped, is_error, images counted");
  ingestRecord(conv, result("nope", "orphan", 4));
  ok(conv.orphanResults === 1 && conv.items.length === 2, "a result for an unknown tool_use is counted, not an item");
  ingestRecord(conv, user("", 5)); ingestRecord(conv, user("   ", 6));
  ok(conv.items.length === 2, "blank user records make no item");
  ingestRecord(conv, user([{ type: "image", source: {} }, { type: "text", text: "看图" }], 7));
  ok(conv.items[2].kind === "user" && conv.items[2].text === "看图" && conv.items[2].images === 1, "a user record with an image block: text + images count");
  ingestRecord(conv, user("<task-notification>x</task-notification>", 8));
  ok(conv.items[3].kind === "user" && conv.items[3].text.startsWith("<task"), "user text beginning with < is still a user item (only the two envelopes are special)");
  ingestRecord(conv, { type: "assistant", uuid: "s", timestamp: "garbage", message: { role: "assistant", content: "plain string" } });
  ok(conv.items[4].blocks[0].text === "plain string" && conv.items[4].at === null, "string content + malformed timestamp tolerated");
  ingestRecord(conv, null); ingestRecord(conv, 5); ingestRecord(conv, { type: "user" }); ingestRecord(conv, { type: "assistant", message: null });
  ok(conv.items.length === 5, "garbage records are no-ops");
  ok(conversationIdFor(SID).startsWith("c-") && conversationIdFor(SID).length === 18 && conversationIdFor(SID) === conversationIdFor(SID) && conversationIdFor(null) === null, "conversationIdFor: stable short hash, never the id");
  ok(clipInput(undefined).input && typeof clipInput(undefined).input === "object", "clipInput tolerates a missing input");
}

console.log("\n[readConversation — incremental]");
const DIR = mkdtempSync(join(tmpdir(), "hadron-convtest-"));
{
  const file = join(DIR, "t.jsonl");
  writeFileSync(file, line(user("q1", 1)) + line(asst([{ type: "text", text: "a1" }], 2, "m1")) + line(asst([{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/x" } }], 3, "m1")));
  const conv = createConversation();
  ok(readConversation(file, conv) === true && conv.items.length === 2 && conv.complete === true, "first read: 2 items, complete");
  const rev0 = conv.rev;
  ok(readConversation(file, conv) === true && conv.rev === rev0, "nothing new: no change");
  appendFileSync(file, line(user("q2", 4)));
  appendFileSync(file, JSON.stringify(result("t1", "file body", 5)).slice(0, 40)); // torn tail
  ok(readConversation(file, conv) === true && conv.items.length === 3 && conv.complete === false, "appended record ingested, torn tail waits (complete:false)");
  const w = conversationWire(conv, { after: rev0 });
  ok(w.items.length === 1 && w.items[0].kind === "user" && w.items[0].text === "q2", "after=rev: only the new user item");
  writeFileSync(file, readFileSync(file, "utf-8").slice(0, -40) + line(result("t1", "file body", 5)));
  ok(readConversation(file, conv) === true && conv.complete === true, "the tail completes on the next read");
  const w2 = conversationWire(conv, { after: w.rev });
  ok(w2.items.length === 1 && w2.items[0].id === "a:m1" && w2.items[0].blocks[1].result.text === "file body" && w2.items[0].ord === 2, "after=rev: the OLD assistant item whose tool result landed (ord unchanged)");
  ok(conv.items[0].ord === 1 && conv.items[1].ord === 2 && conv.items[2].ord === 3, "ords are positions");
  // Replaced file (new inode) → restart from zero.
  const other = join(DIR, "t2.jsonl");
  writeFileSync(other, line(user("fresh", 6)));
  renameSync(other, file);
  const revBefore = conv.rev;
  ok(readConversation(file, conv) === true && conv.items.length === 1 && conv.items[0].text === "fresh", "a renamed-over file restarts the conversation");
  ok(conv.generation === 1 && conv.rev > revBefore && conv.items[0].rev > revBefore, `the counters keep counting across the restart (generation 1, rev ${revBefore} → ${conv.rev})`);
  const wr = conversationWire(conv, { after: revBefore });
  ok(wr.items.length === 1 && wr.items[0].text === "fresh" && wr.generation === 1, "a client holding the old rev gets the new item and sees generation 1 (drop the old picture)");
  // Shrunken file → restart.
  writeFileSync(file, line(user("short", 7)).slice(0, 10) + "\n");
  readConversation(file, conv);
  ok(conv.items.length === 0 && conv.offset > 0 && conv.generation === 2, "a shrunken file restarts (a malformed line is skipped), generation 2");
  // Unreadable.
  rmSync(file);
  ok(readConversation(file, conv) === false && conv.complete === false, "a missing file reads false, complete:false");
  // Chunking: a record longer than the chunk is read whole; small chunks over many records never skip.
  const big = join(DIR, "big.jsonl");
  const long = asst([{ type: "text", text: "L".repeat(5000) }], 1, "L");
  writeFileSync(big, line(user("a", 0)) + line(long) + line(user("b", 2)));
  const c2 = createConversation();
  let guard = 0;
  while (!c2.complete && guard++ < 50) readConversation(big, c2, { chunkBytes: 1024 });
  ok(c2.items.length === 3 && c2.items[1].blocks[0].text.length === 5000 && c2.skipped === 0, `1 KB chunks: the 5 KB record is read whole (${guard} reads)`);
  // Past maxLine the record is skipped and counted; what follows is still read.
  const huge = join(DIR, "huge.jsonl");
  writeFileSync(huge, line(user("a", 0)) + line(asst([{ type: "text", text: "H".repeat(8000) }], 1, "H")) + line(user("b", 2)));
  const c3 = createConversation();
  guard = 0;
  while (!c3.complete && guard++ < 50) readConversation(huge, c3, { chunkBytes: 1024, maxLine: 4096 });
  ok(c3.skipped === 1 && c3.complete === true && c3.items.some((i) => i.text === "b") && !c3.byMsgId.has("H"), `a record over maxLine is skipped and counted, the next record read (skipped ${c3.skipped}, items ${c3.items.map((i) => i.kind).join(",")})`);
  const ws = conversationWire(c3);
  ok(ws.skipped === 1 && ws.orphanResults === 0 && ws.evicted === 0 && Number.isInteger(ws.generation), "skipped / orphanResults / evicted / generation are counts on the wire");
  // A torn tail reads true with no progress — the server's budget loop must
  // stop on that (it spun on stat+read for the whole budget before).
  const torn = join(DIR, "torn.jsonl");
  writeFileSync(torn, line(user("a", 0)) + JSON.stringify(user("b", 1)).slice(0, 20));
  const c4 = createConversation();
  readConversation(torn, c4);
  const off = c4.offset;
  ok(readConversation(torn, c4) === true && c4.offset === off && c4.complete === false, "a torn tail: readable, no progress, complete:false — the loop's stop condition");
}

{
  const conv = createConversation();
  ingestRecord(conv, asst([{ type: "tool_use", id: "tx", name: "Bash", input: {} }], 1, "mx"));
  const rec = result("tx", "out", 2);
  rec.message.content.push({ type: "text", text: "顺便说一句" });
  ingestRecord(conv, rec);
  ok(conv.items.length === 2 && conv.items[0].blocks[0].result.text === "out" && conv.items[1].kind === "user" && conv.items[1].text === "顺便说一句", "a user record carrying a tool_result AND text keeps the text as a user item");
  // Blocks per assistant message are capped.
  const many = asst(Array.from({ length: 600 }, (_, i) => ({ type: "text", text: `b${i}` })), 3, "big");
  ingestRecord(conv, many);
  ok(conv.items[2].blocks.length === BLOCKS_MAX && conv.items[2].blocksTruncated === true, `an assistant message holds at most BLOCKS_MAX blocks (${BLOCKS_MAX}), flagged`);
}

console.log("\n[task notifications → notice]");
{
  const conv = createConversation();
  const env = (id, status, summary, extra = "") => `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n<summary>${summary}</summary>\n<usage><subagent_tokens>900</subagent_tokens><tool_uses>7</tool_uses><duration_ms>125000</duration_ms></usage>${extra}\n</task-notification>`;
  const a = env("bg1", "completed", "Agent &quot;scan&quot; &amp; co finished");
  const b = env("bg2", "failed", "Command failed");
  const c = env("bg3", "killed", "x");
  const recs = [
    { type: "queue-operation", operation: "enqueue", timestamp: T(1), sessionId: SID, content: a },
    { type: "queue-operation", operation: "dequeue", timestamp: T(2), sessionId: SID },
    user(a, 3, { origin: { kind: "task-notification" }, promptSource: "system" }),
    user(b, 4, { origin: { kind: "task-notification" } }),
    { type: "queue-operation", operation: "enqueue", timestamp: T(5), sessionId: SID, content: c },
    { type: "queue-operation", operation: "remove", timestamp: T(6), sessionId: SID, content: c },
    user("<task-notification> 我自己打的", 7),
    user("<task-notification> 我自己打的 (human)", 8, { origin: { kind: "human" }, promptSource: "typed" }),
    { type: "queue-operation", operation: "enqueue", timestamp: T(9), sessionId: SID, content: "普通排队消息" },
  ];
  for (const r of recs) ingestRecord(conv, r);
  const kinds = conv.items.map((i) => i.kind);
  ok(JSON.stringify(kinds) === JSON.stringify(["notice", "queue", "notice", "notice", "notice", "user", "user", "queue"]), `kinds: ${kinds.join(",")}`);
  const [q, dq, d, f, k] = conv.items;
  ok(dq.op === "dequeue", "a contentless dequeue stays a queue item (the client draws nothing for it)");
  ok(q.via === "queue" && q.status === "completed" && q.summary === 'Agent "scan" & co finished' && q.durationMs === 125000 && q.toolUses === 7, `the enqueued notice parses status / summary (entities decoded) / duration / tools (${q.summary})`);
  ok(q.text === a && q.at === T(1), "…the raw envelope is its text");
  ok(d.via === "record" && !d.dup && q.dup === true, "the user record of the same notice is the copy shown; its queue line becomes the dup (the client hides it)");
  ok(JSON.stringify(d.hides) === JSON.stringify([q.id]) && f.hides === undefined, `…the record names the queue line it replaces (hides ${JSON.stringify(d.hides)}); an unpaired one names none`);
  ok(f.via === "record" && !f.dup && f.status === "failed", "a notice with no queue entry is a notice, not a dup");
  ok(k.via === "queue" && k.status === "killed", "a notice removed from the queue mid-turn is drawn once, from its enqueue (dequeue / remove add nothing)");
  ok(conv.items[5].kind === "user" && conv.items[5].text === "<task-notification> 我自己打的" && conv.items[6].kind === "user", "a person's prompt that starts with the tag (no origin / human origin) stays a prompt");
  // A prompt typed mid-turn: the queue line becomes the dup once its bubble lands.
  {
    const qline = conv.items[7], rev0 = qline.rev;
    ok(!qline.dup, "a queued prompt's line is drawn while it waits");
    ingestRecord(conv, user("普通排队消息", 9.5));
    ok(qline.dup === true && qline.rev > rev0, "…its user record marks the queue line dup with a new rev (the client hides it on the next after= page)");
    ok(JSON.stringify(conv.items.at(-1).hides) === JSON.stringify([qline.id]), "…and the bubble names that line in `hides`");
    ingestRecord(conv, user("普通排队消息", 9.6));
    ok(conv.items.filter((i) => i.kind === "user" && i.text === "普通排队消息").length === 2, "…a second identical prompt is still a bubble");
    ingestRecord(conv, { type: "queue-operation", operation: "enqueue", timestamp: T(9.7), sessionId: SID, content: "继续" });
    const cont = conv.items[conv.items.length - 1];
    ingestRecord(conv, { type: "queue-operation", operation: "remove", timestamp: T(9.8), sessionId: SID, content: "继续" });
    ingestRecord(conv, user("继续", 9.9));
    ok(cont.kind === "queue" && !cont.dup && conv.items.at(-1).hides === undefined, "…a prompt removed from the queue mid-turn is forgotten: a later identical prompt does not hide its line (nor name it)");
  }
  // A person's queued prompt that starts with the tag is not a notice (the queue record has no origin).
  {
    const n0 = conv.items.length;
    ingestRecord(conv, { type: "queue-operation", operation: "enqueue", timestamp: T(11), sessionId: SID, content: "<task-notification> please explain this syntax" });
    ingestRecord(conv, user("<task-notification> please explain this syntax", 11.1, { origin: { kind: "human" } }));
    const [ql, ub] = conv.items.slice(n0);
    ok(ql.kind === "queue" && ql.dup === true && ub.kind === "user", `a queued prompt starting with <task-notification> stays a prompt; its queue line is the dup (${ql.kind}, ${ub.kind})`);
    // An explicit human origin wins even over a real-shaped envelope claude enqueued.
    const shaped = env("bg9", "completed", "x");
    ingestRecord(conv, { type: "queue-operation", operation: "enqueue", timestamp: T(11.2), sessionId: SID, content: shaped });
    ingestRecord(conv, user(shaped, 11.3, { origin: { kind: "human" } }));
    const shapedQ = conv.items[conv.items.length - 2];
    ok(conv.items[conv.items.length - 1].kind === "user", "…origin human is always a prompt");
    ok(shapedQ.kind === "notice" && shapedQ.via === "queue" && shapedQ.dup === true, "…and the queue line drawn as a notice is the hidden copy");
    // Same with no origin at all: a pasted envelope is a person's prompt.
    const pasted = env("bg10", "completed", "pasted");
    ingestRecord(conv, { type: "queue-operation", operation: "enqueue", timestamp: T(11.21), sessionId: SID, content: pasted });
    const pq = conv.items.at(-1);
    ingestRecord(conv, user(pasted, 11.22));
    ok(conv.items.at(-1).kind === "user" && pq.dup === true && conv.items.at(-1).hides?.includes(pq.id), "an envelope-shaped prompt with no origin is a bubble; its queue notice is hidden (and named in hides)");
    // The same text queued twice: each bubble takes the oldest waiting line.
    ingestRecord(conv, { type: "queue-operation", operation: "enqueue", timestamp: T(11.4), sessionId: SID, content: "continue" });
    const c1 = conv.items[conv.items.length - 1];
    ingestRecord(conv, { type: "queue-operation", operation: "enqueue", timestamp: T(11.5), sessionId: SID, content: "continue" });
    const c2 = conv.items[conv.items.length - 1];
    ingestRecord(conv, user("continue", 11.6));
    ok(c1.dup === true && !c2.dup && JSON.stringify(conv.items.at(-1).hides) === JSON.stringify([c1.id]), "two identical queued prompts: the first bubble hides the first line");
    ingestRecord(conv, user("continue", 11.7));
    ok(c2.dup === true && JSON.stringify(conv.items.at(-1).hides) === JSON.stringify([c2.id]), "…the second bubble hides the second");
  }
  // A second record of an already-paired notice is not a dup again.
  ingestRecord(conv, user(a, 10, { origin: { kind: "task-notification" } }));
  ok(conv.items.at(-1).kind === "notice" && !conv.items.at(-1).dup, "the dup pairing is used once");
  // claude's banner in front of the envelope: still the notice, drawn from the envelope, paired with its queue line.
  {
    const bc = createConversation();
    const e = env("bg11", "completed", "banner");
    ingestRecord(bc, { type: "queue-operation", operation: "enqueue", timestamp: T(1), sessionId: SID, content: e });
    ingestRecord(bc, user("[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event.\n" + e, 2, { origin: { kind: "task-notification" } }));
    ok(bc.items.length === 2 && bc.items[1].kind === "notice" && !bc.items[1].dup && bc.items[0].dup === true && bc.items[1].text === e, "a banner-prefixed notice record is the notice (envelope text) and pairs with its queue line");
    ingestRecord(bc, user("[SYSTEM NOTIFICATION - NOT USER INPUT]\nno envelope here", 3, { origin: { kind: "task-notification" } }));
    ok(bc.items.at(-1).kind === "user", "…a task-notification origin with no envelope stays a bubble (nothing to parse)");
  }
  // The waiting lines are bounded by entries, not keys.
  {
    const bc = createConversation();
    for (let i = 0; i < 500; i++) ingestRecord(bc, { type: "queue-operation", operation: "enqueue", timestamp: T(1 + i / 1000), sessionId: SID, content: "same" });
    for (let i = 0; i < 500; i++) ingestRecord(bc, { type: "queue-operation", operation: "enqueue", timestamp: T(2 + i / 1000), sessionId: SID, content: env("n" + i, "completed", "s") });
    ok(bc.queuedPrompt.length === 200 && bc.noticeSeen.length === 200, `queued prompts and notices are capped by entries (${bc.queuedPrompt.length}, ${bc.noticeSeen.length})`);
  }
  // Eviction is by entry age across texts: A1, B1, A2, then 198 more → A1 goes, B1 and A2 stay.
  {
    const bc = createConversation();
    const enq = (t, i) => ingestRecord(bc, { type: "queue-operation", operation: "enqueue", timestamp: T(1 + i / 1000), sessionId: SID, content: t });
    enq("A", 0); enq("B", 1); enq("A", 2);
    for (let i = 0; i < 198; i++) enq("u" + i, 3 + i);
    const keys = bc.queuedPrompt.map((e) => e.key);
    ok(keys[0] === "B" && keys[1] === "A" && keys.length === 200, `the oldest ENTRY is evicted first (${keys.slice(0, 2).join(",")})`);
  }
  // A line evicted from the picture before its record: the entry keeps the id, not the item;
  // the record is shown and names the line for a client still holding it.
  {
    const bc = createConversation({ maxItems: 2 });
    const e = env("bg12", "completed", "ev");
    ingestRecord(bc, { type: "queue-operation", operation: "enqueue", timestamp: T(1), sessionId: SID, content: e });
    const qid = bc.items.at(-1).id;
    ingestRecord(bc, { type: "queue-operation", operation: "enqueue", timestamp: T(1.5), sessionId: SID, content: "继续" });
    const pid = bc.items.at(-1).id;
    ingestRecord(bc, user("x", 2)); ingestRecord(bc, user("y", 3));
    ok(bc.noticeSeen.length === 1 && bc.noticeSeen[0].item === null && bc.queuedPrompt[0].item === null, "an evicted queue line's entry waits on by id, its item released");
    ingestRecord(bc, user(e, 4, { origin: { kind: "task-notification" } }));
    ok(bc.items.at(-1).kind === "notice" && !bc.items.at(-1).dup && JSON.stringify(bc.items.at(-1).hides) === JSON.stringify([qid]), "…its record is the visible notice and names the evicted line");
    ingestRecord(bc, user("继续", 5));
    ok(bc.items.at(-1).kind === "user" && JSON.stringify(bc.items.at(-1).hides) === JSON.stringify([pid]), "…same for a queued prompt's bubble");
  }
  // The queue copy evicted by the record's own push: the record is the copy shown either way.
  {
    const bc = createConversation({ maxItems: 2 });
    const e = env("bg14", "completed", "pair");
    ingestRecord(bc, { type: "queue-operation", operation: "enqueue", timestamp: T(1), sessionId: SID, content: e });
    ingestRecord(bc, user("x", 2));
    ingestRecord(bc, user(e, 3, { origin: { kind: "task-notification" } }));
    const rec = bc.items.at(-1);
    ok(rec.kind === "notice" && !rec.dup && rec.hides?.length === 1, `a paired record whose queue copy was evicted is visible and still names it, for a client that holds it (dup ${rec.dup})`);
    ok(!bc.items.some((i) => i.kind === "notice" && i.via === "queue"), "…and the queue copy is gone");
  }
  // A notice removed mid-turn waits for no record: the same text typed later by a person pairs with its own line.
  {
    const bc = createConversation();
    const e = env("bg13", "completed", "rm");
    const q = (op, i) => ingestRecord(bc, { type: "queue-operation", operation: op, timestamp: T(i), sessionId: SID, content: e });
    q("enqueue", 1); const real = bc.items.at(-1);
    q("remove", 2);
    q("enqueue", 3); const fake = bc.items.at(-1);
    ingestRecord(bc, user(e, 4));
    ok(!real.dup && fake.dup === true && bc.items.at(-1).kind === "user", `a removed notice stays drawn; the later prompt hides only its own line (real ${!!real.dup}, fake ${!!fake.dup})`);
  }
  const bad = createConversation();
  ingestRecord(bad, user("<task-notification><usage><duration_ms>12abc</duration_ms></usage>", 1, { origin: { kind: "task-notification" } }));
  ok(bad.items[0].kind === "notice" && bad.items[0].durationMs === null && bad.items[0].summary === null && bad.items[0].status === null, "malformed fields are null, never a NaN or a guess");
}

console.log("\n[eviction + paging]");
{
  const conv = createConversation({ maxItems: 5 });
  for (let i = 1; i <= 8; i++) ingestRecord(conv, i % 2 ? user(`q${i}`, i) : asst([{ type: "tool_use", id: `t${i}`, name: "Bash", input: {} }], i, `m${i}`));
  ok(conv.items.length === 5 && conv.truncated === true && conv.evicted === 3 && conv.items[0].ord === 4, `oldest evicted past maxItems (first ord ${conv.items[0].ord}, evicted ${conv.evicted})`);
  ok(!conv.byMsgId.has("m2") && !conv.toolUse.has("t2"), "an evicted assistant item leaves the lookup maps");
  ingestRecord(conv, result("t2", "late", 9));
  ok(conv.orphanResults === 1, "a result for an evicted tool_use is an orphan, not a crash");
  const tail = conversationWire(conv, { limit: 2 });
  ok(tail.items.length === 2 && tail.items[1].ord === 8 && tail.more === true && tail.count === 5 && tail.firstOrd === 4 && tail.truncated === true, "default page = the tail, more:true, count/firstOrd/truncated");
  const prev = conversationWire(conv, { before: tail.items[0].ord, limit: 2 });
  ok(prev.items.map((i) => i.ord).join(",") === "5,6" && prev.more === true, "before=ord pages backwards");
  const prev2 = conversationWire(conv, { before: 5, limit: 2 });
  ok(prev2.items.map((i) => i.ord).join(",") === "4" && prev2.more === false, "the last backwards page says more:false");
  const aft = conversationWire(conv, { after: 0, limit: 2 });
  ok(aft.items.length === 2 && aft.more === true, "after= over the limit says more:true (client asks again)");
  // A truncated after= page is a prefix of the REV order (a result bumps an
  // old item to the highest rev at a low ord), so nextAfter misses nothing.
  ingestRecord(conv, result("t4", "late for ord 4", 10));
  const seen = [], revs = [];
  let cursor = 0, pages = 0;
  for (;;) {
    const pg = conversationWire(conv, { after: cursor, limit: 2 });
    pages++;
    for (const it of pg.items) { seen.push(it.ord); revs.push(it.rev); }
    if (!pg.more) { ok(pg.nextAfter === conv.rev, "the last page's nextAfter is the conversation rev"); break; }
    ok(pg.nextAfter === pg.items[pg.items.length - 1].rev && pg.nextAfter > cursor, "a truncated page's nextAfter is its highest rev");
    cursor = pg.nextAfter;
    if (pages > 10) break;
  }
  ok([...seen].sort((a, b) => a - b).join(",") === "4,5,6,7,8" && seen.length === 5 && seen[seen.length - 1] === 4, `paging with nextAfter reaches every changed item once, the bumped ord 4 last (${seen.join(",")} over ${pages} pages)`);
  ok(revs.every((r, i) => i === 0 || r > revs[i - 1]), "after= pages come in rev order");
  ok(conversationWire(conv, { limit: 99999 }).items.length === 5 && conversationWire(conv, { limit: -1 }).items.length === 5, "limit clamped");
  ok(PAGE_DEFAULT === 200, "default page size");
}

console.log("\n[tail-first read + backfill]");
{
  // 60 exchanges: prompt, an assistant message split over two records (text,
  // then a tool_use), the tool's result — so any cut lands inside messages and
  // between a tool_use and its result.
  const file = join(DIR, "tail.jsonl");
  let body = "";
  for (let i = 0; i < 60; i++) {
    body += line(user(`prompt ${i} ` + "p".repeat(200), i));
    body += line(asst([{ type: "text", text: `answer ${i} ` + "a".repeat(300) }], i, `msg${i}`));
    body += line(asst([{ type: "tool_use", id: `tu${i}`, name: "Read", input: { file_path: `/f${i}` } }], i, `msg${i}`));
    body += line(result(`tu${i}`, `body ${i}`, i));
  }
  writeFileSync(file, body);
  const full = createConversation();
  readConversation(file, full);
  const fp = (it) => JSON.stringify({ id: it.id, kind: it.kind, text: it.text, blocks: (it.blocks || []).map((b) => [b.type, b.text, b.id, b.result && b.result.text]) });
  for (const [tail, chunk] of [[3000, 2500], [9000, 4000], [9000, 700]]) {
    const conv = createConversation();
    readConversation(file, conv, { tailBytes: tail });
    const tailItems = conv.items.length;
    ok(conv.headEnd > 0 && tailItems > 0 && tailItems < full.items.length && conv.items[0].ord >= TAIL_ORD_BASE, `tail ${tail}: a cold read holds only the tail (${tailItems} of ${full.items.length} items, headEnd ${conv.headEnd})`);
    const w = conversationWire(conv, {});
    ok(w.earlier === true && w.headCut === false, "the wire says earlier history exists");
    const rev0 = conv.rev;
    let rounds = 0;
    while (conv.headEnd > 0 && rounds++ < 500) if (backfillConversation(file, conv, { chunkBytes: chunk }) < 0) break;
    ok(conv.headEnd === 0 && conversationWire(conv, {}).earlier === false, `chunk ${chunk}: backfilled to the start in ${rounds} rounds`);
    ok(conv.items.length === full.items.length && conv.items.every((it, i) => fp(it) === fp(full.items[i])), "…item for item the same picture as a full forward read (ids, texts, blocks, results)");
    ok(conv.items.every((it, i) => i === 0 || it.ord > conv.items[i - 1].ord), "ords strictly increase");
    ok(new Set(conv.items.map((it) => it.id)).size === conv.items.length, "ids unique");
    ok(conv.orphanResults === full.orphanResults && conv.orphanStash.size === 0, `no orphan result invented, the stash is empty (${conv.orphanResults})`);
    // Backfilled items carry rev 0: an after= poll resends only the messages a
    // later chunk completed (the first part of a message split over a chunk
    // boundary) — the client takes those only when it holds them (chat.js applyPage).
    const after = conversationWire(conv, { after: rev0 });
    ok(after.items.every((it) => it.kind === "assistant") && after.items.length <= rounds + 1, `an after= poll resends no backfilled history, only completed split messages (${after.items.length} assistant items)`);
  }
  // The route's helper: backfill only until a page lies before `before`.
  const conv = createConversation();
  readConversation(file, conv, { tailBytes: 9000 });
  const first = conv.items[0].ord, held = conv.items.length;
  ok(backfillBefore(file, conv, first, 10, Date.now() + 5000, { chunkBytes: 2000 }) === true && conv.items.filter((it) => it.ord < first).length >= 10 && conv.headEnd > 0, "backfillBefore stops once the page is there, the rest stays unread");
  const page = conversationWire(conv, { before: first, limit: 10 });
  ok(page.items.length === 10 && page.more === true && page.items[9].ord < first, "a before= page of 10 with more:true");
  ok(conv.items.length > held, "items were prepended");
  // maxItems reached while backfilling → the head is cut, said on the wire.
  const small = createConversation({ maxItems: 50 });
  readConversation(file, small, { tailBytes: 3000 });
  let r2 = 0;
  while (small.headEnd > 0 && r2++ < 500) backfillConversation(file, small, { chunkBytes: 2000 });
  ok(small.items.length <= 50 && small.headCut === true && conversationWire(small, {}).headCut === true && conversationWire(small, {}).earlier === false, `at maxItems the backfill stops and says headCut (${small.items.length} items)`);
  // The file replaced under a tail read: backfill refuses, the next read restarts.
  const conv2 = createConversation();
  readConversation(file, conv2, { tailBytes: 3000 });
  const other = join(DIR, "tail2.jsonl"); writeFileSync(other, line(user("new file", 1))); renameSync(other, file);
  ok(backfillConversation(file, conv2, { chunkBytes: 2000 }) < 0, "a replaced file: backfill returns -1 (the next read restarts)");
  readConversation(file, conv2, { tailBytes: 3000 });
  ok(conv2.items.length === 1 && conv2.items[0].text === "new file" && conv2.headEnd === 0, "…and the next read starts over from the new file");
}

console.log("\n[backfill across the cut: split fragments, lookups, queue pairs, an empty tail]");
{
  // Cut the file so the tail starts exactly at record `k` (newlineAfter lands on the newline before it).
  const build = (name, recs) => {
    const file = join(DIR, name);
    const lines = recs.map(line);
    writeFileSync(file, lines.join(""));
    return { file, at: (k) => lines.slice(0, k).join("").length, size: lines.join("").length };
  };
  const tailFrom = (b, k) => { const conv = createConversation(); readConversation(b.file, conv, { tailBytes: b.size - b.at(k) + 1 }); return conv; };
  const drain = (b, conv) => { let n = 0; while (conv.headEnd > 0 && n++ < 50) backfillConversation(b.file, conv, { chunkBytes: 1 << 20 }); };

  // A queue line between the two records of one message, cut before the second.
  const a = build("cut-a.jsonl", [user("p0", 0), asst([{ type: "text", text: "split text" }], 1, "mA"),
    { type: "queue-operation", operation: "enqueue", timestamp: T(2), sessionId: SID, content: "unrelated" },
    asst([{ type: "tool_use", id: "tuA", name: "Read", input: { file_path: "/a" } }], 3, "mA"), result("tuA", "ra", 4), user("p1", 5)]);
  const ca = tailFrom(a, 3);
  ok(ca.items.length > 0 && ca.headEnd > 0, "split message: the tail holds the second fragment only");
  drain(a, ca);
  const mA = ca.items.filter((it) => it.msgId === "mA");
  ok(mA.length === 1 && mA[0].blocks.map((b) => b.type).join() === "text,tool_use" && mA[0].blocks[1].result?.text === "ra", `…a fragment that is not the chunk's last item still joins the held message (${mA.length} item(s), ${mA[0]?.blocks.map((b) => b.type)})`);
  ok(new Set(ca.items.map((it) => it.id)).size === ca.items.length, "…ids unique");

  // A tool call read by backfill finds its result appended later, and a later fragment joins it.
  const c = build("cut-c.jsonl", [user("p0", 0), asst([{ type: "tool_use", id: "tuC", name: "Bash", input: { command: "sleep 9" } }], 1, "mC"), user("p1", 2), asst([{ type: "text", text: "meanwhile" }], 3, "mD", { stop: "end_turn" })]);
  const cc = tailFrom(c, 2);
  drain(c, cc);
  appendFileSync(c.file, line(result("tuC", "done C", 4)) + line(asst([{ type: "text", text: "after C" }], 5, "mC")));
  readConversation(c.file, cc);
  const mC = cc.items.filter((it) => it.msgId === "mC");
  ok(mC.length === 1 && mC[0].blocks[0].result?.text === "done C" && mC[0].blocks.some((b) => b.text === "after C") && cc.orphanResults === 0, `a backfilled call takes its later result and fragment (${mC.length} item(s), orphans ${cc.orphanResults})`);

  // A prompt queued before the cut, recorded as a bubble after it: one copy shown.
  const d = build("cut-d.jsonl", [user("p0", 0), { type: "queue-operation", operation: "enqueue", timestamp: T(1), sessionId: SID, content: "queued one", uuid: uid() },
    asst([{ type: "text", text: "busy" }], 2, "mE", { stop: "end_turn" }), user("queued one", 3), asst([{ type: "text", text: "ok" }], 4, "mF", { stop: "end_turn" })]);
  const cd = tailFrom(d, 3);
  drain(d, cd);
  const q = cd.items.find((it) => it.kind === "queue"), bubble = cd.items.find((it) => it.kind === "user" && it.text === "queued one");
  const fd = createConversation(); readConversation(d.file, fd);
  const fq = fd.items.find((it) => it.kind === "queue");
  ok(fq?.dup === true && q?.dup === true && JSON.stringify(bubble?.hides) === JSON.stringify([q.id]), `a queue line before the cut pairs with its bubble after it, as a forward read pairs them (dup ${q?.dup}, hides ${JSON.stringify(bubble?.hides)})`);

  // Pairing across the cut is the forward read's, replayed: a remove after the
  // cut takes the waiting line (the bubble then pairs nothing), the same text
  // queued twice pairs oldest first, and a line still waiting pairs with a
  // bubble appended later. Compared item by item with a forward read.
  const qop = (op, content, t) => ({ type: "queue-operation", operation: op, timestamp: T(t), sessionId: SID, content, uuid: uid() });
  const sameAsForward = (name, recs, k, appended) => {
    const b = build(name, recs);
    const cv = tailFrom(b, k); drain(b, cv);
    const fw = createConversation(); readConversation(b.file, fw);
    if (appended) { appendFileSync(b.file, appended.map(line).join("")); readConversation(b.file, cv); readConversation(b.file, fw); }
    // Compared by position: ords differ (tail base), so hides map to an index.
    const idx = (conv) => conv.items.filter((it) => it.kind === "queue" || it.kind === "user").map((it) => `${it.kind}:${it.op || ""}:${it.text}:${it.dup ? "dup" : ""}:${(it.hides || []).map((h) => conv.items.filter((x) => x.kind === "queue" || x.kind === "user").findIndex((x) => x.id === h)).join("+")}`).join(" | ");
    return [idx(cv), idx(fw)];
  };
  {
    const [got, want] = sameAsForward("cut-q1.jsonl", [user("p0", 0), qop("enqueue", "again", 1), asst([{ type: "text", text: "busy" }], 2, "mQ1", { stop: "end_turn" }), qop("remove", "again", 3), user("again", 4)], 2);
    ok(got === want, `a remove after the cut takes the waiting line; the bubble pairs nothing (${got})`);
  }
  {
    const [got, want] = sameAsForward("cut-q2.jsonl", [user("p0", 0), qop("enqueue", "twice", 1), asst([{ type: "text", text: "x" }], 2, "mQ2"), qop("enqueue", "twice", 3), user("twice", 4), asst([{ type: "text", text: "y" }], 5, "mQ3", { stop: "end_turn" }), user("twice", 6)], 2);
    ok(got === want, `the same text queued on both sides of the cut pairs oldest first (${got})`);
  }
  {
    const [got, want] = sameAsForward("cut-q3.jsonl", [user("p0", 0), qop("enqueue", "later", 1), asst([{ type: "text", text: "busy" }], 2, "mQ4", { stop: "end_turn" })], 2, [user("later", 3)]);
    ok(got === want && got.includes("queue:enqueue:later:dup"), `a line still waiting after the backfill pairs with a bubble appended later (${got})`);
  }
  {
    // A notice queued before the cut, its record after it.
    const note = "<task-notification><task-id>t1</task-id><status>completed</status><summary>done</summary></task-notification>";
    const b = build("cut-q4.jsonl", [user("p0", 0), qop("enqueue", note, 1), asst([{ type: "text", text: "busy" }], 2, "mQ5", { stop: "end_turn" }), { ...user(note, 3), origin: { kind: "task-notification" } }]);
    const cv = tailFrom(b, 2); drain(b, cv);
    const ql = cv.items.find((it) => it.kind === "notice" && it.via === "queue"), rec = cv.items.find((it) => it.kind === "notice" && it.via === "record");
    ok(ql?.dup === true && JSON.stringify(rec?.hides) === JSON.stringify([ql.id]), `a notice queued before the cut pairs with its record after it (dup ${ql?.dup}, hides ${JSON.stringify(rec?.hides)})`);
  }
  {
    // The documented order: a held message keeps its place, a line that sat
    // between its fragments shows above it.
    const cv = createConversation(); const b = build("cut-order.jsonl", [user("p0", 0), asst([{ type: "text", text: "first" }], 1, "mO"), qop("enqueue", "between", 2), asst([{ type: "text", text: "second" }], 3, "mO", { stop: "end_turn" })]);
    readConversation(b.file, cv, { tailBytes: b.size - b.at(3) + 1 }); drain(b, cv);
    ok(cv.items.map((it) => it.kind).join() === "user,queue,assistant" && cv.items[2].blocks.map((x) => x.text).join() === "first,second", `a message split around a queue line: one item after the line, both fragments (${cv.items.map((it) => it.kind)})`);
  }

  {
    // A record repeated across the cut (same uuid): drawn once, as forward.
    const dupRec = asst([{ type: "text", text: "said once" }], 1, "mDu", { stop: "end_turn" });
    const b = build("cut-dup.jsonl", [user("p0", 0), dupRec, { type: "permission-mode", permissionMode: "plan", sessionId: SID }, { ...dupRec, timestamp: T(2) }, user("p1", 3)]);
    const cv = tailFrom(b, 3); drain(b, cv);
    const fw = createConversation(); readConversation(b.file, fw);
    const said = (conv) => conv.items.filter((it) => it.kind === "assistant").flatMap((it) => it.blocks.map((x) => x.text)).join("|");
    ok(said(cv) === said(fw) && said(cv) === "said once" && new Set(cv.items.map((it) => it.id)).size === cv.items.length, `a record repeated on both sides of the cut is drawn once (${said(cv)})`);
    ok(cv.permissionMode === "plan" && cv.model === fw.model && cv.model, `settings read only by the backfill are kept (mode ${cv.permissionMode}, model ${cv.model})`);
  }

  {
    // The same record in two chunks that are not neighbours: still drawn once.
    const dupRec = asst([{ type: "text", text: "far dup" }], 1, "mFar", { stop: "end_turn" });
    const recs = [user("p0", 0), dupRec];
    for (let i = 0; i < 6; i++) recs.push(user(`filler ${i} ` + "f".repeat(300), 2));
    recs.push({ ...dupRec, timestamp: T(3) });
    for (let i = 0; i < 3; i++) recs.push(user(`tail ${i}`, 4));
    const b = build("cut-far.jsonl", recs);
    const cv = tailFrom(b, recs.length - 3);
    let n = 0; while (cv.headEnd > 0 && n++ < 100) backfillConversation(b.file, cv, { chunkBytes: 400 });
    const said = cv.items.filter((it) => it.kind === "assistant").flatMap((it) => it.blocks.map((x) => x.text)).join("|");
    ok(said === "far dup" && n > 3, `a record repeated in two chunks with others between them is drawn once (${said}, ${n} chunks)`);
  }
  {
    // call → result → the call's record again, cut before the repeat: the result stays on the call.
    const call = asst([{ type: "tool_use", id: "tuR", name: "Bash", input: { command: "ls" } }], 1, "mR");
    const b = build("cut-dupcall.jsonl", [user("p0", 0), call, result("tuR", "listing", 2), { ...call, timestamp: T(3) }, user("p1", 4)]);
    const cv = tailFrom(b, 3); drain(b, cv);
    const it = cv.items.find((x) => x.msgId === "mR");
    ok(it?.blocks[0].result?.text === "listing" && cv.orphanResults === 0, `a call repeated after the cut keeps the result read before it (${it?.blocks[0].result?.text}, orphans ${cv.orphanResults})`);
  }

  {
    // A replaced transcript (same contents, new file) after a partial backfill:
    // the uuids the old head read do not hide the new file's records.
    const recs = [user("p0", 0)];
    for (let i = 0; i < 8; i++) recs.push(user(`r${i} ` + "r".repeat(300), 1));
    const b = build("cut-replace.jsonl", recs);
    const cv = tailFrom(b, recs.length - 2);
    backfillConversation(b.file, cv, { chunkBytes: 400 });
    writeFileSync(b.file + ".new", readFileSync(b.file)); renameSync(b.file + ".new", b.file); // a new inode
    readConversation(b.file, cv, { tailBytes: 700 });
    let n = 0; while (cv.headEnd > 0 && n++ < 100) backfillConversation(b.file, cv, { chunkBytes: 400 });
    ok(cv.items.length === recs.length, `a transcript replaced after a partial backfill reads back whole (${cv.items.length} of ${recs.length})`);
  }

  // The last record is larger than the tail window: the tail holds nothing.
  const e = build("cut-e.jsonl", [user("p0", 0), asst([{ type: "text", text: "a0" }], 1, "mG", { stop: "end_turn" }), user("big " + "x".repeat(6000), 2)]);
  const ce = createConversation(); readConversation(e.file, ce, { tailBytes: 3000 });
  ok(ce.items.length === 0 && ce.headEnd > 0 && conversationWire(ce, {}).firstOrd === null, "a record over the tail window: the tail read holds no item (no before= cursor for the client)");
  backfillBefore(e.file, ce, Number.MAX_SAFE_INTEGER, 10, Date.now() + 5000, { chunkBytes: 4000 });
  ok(ce.items.length === 3 && ce.items[2].text.startsWith("big ") && ce.headEnd === 0, `…the route reads back a page itself (backfillBefore to the end: ${ce.items.length} items)`);
  {
    // The request that read back ran out of budget before it found an item:
    // the client polls after=0 — the items a later read finds must reach it.
    const ce2 = createConversation(); readConversation(e.file, ce2, { tailBytes: 3000 });
    backfillBefore(e.file, ce2, Number.MAX_SAFE_INTEGER, 10, 0, { chunkBytes: 4000 }); // one chunk only
    const w = conversationWire(ce2, { after: 0 });
    ok(ce2.items.length > 0 && w.items.length === ce2.items.length, `…items read back into an empty picture reach an after=0 poll (${w.items.length} of ${ce2.items.length})`);
  }
  readConversation(e.file, ce); appendFileSync(e.file, line(user("next", 3))); readConversation(e.file, ce);
  ok(ce.items.length === 4 && ce.items[3].text === "next" && ce.items[3].ord > ce.items[2].ord, "…and a record appended after lands after them");
}

console.log("\n[files changed per turn — the turn item's `files`]");
{
  const turnRec = (i, ms = 1000) => ({ type: "system", subtype: "turn_duration", uuid: uid(), sessionId: SID, timestamp: T(i), durationMs: ms });
  const fwd = (recs, opts = {}) => { const c = createConversation(opts); for (const r of recs) ingestRecord(c, r); return c; };
  const turns = (c) => c.items.filter((it) => it.kind === "turn");
  // claude: Edit, Write (created), a failed Edit, MultiEdit on the same file,
  // a Read, a subagent call.
  const c1 = fwd([
    user("change things", 0),
    asst([{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: "/w/a.js", old_string: "x", new_string: "y\nz" } }], 1, "m1"),
    result("e1", "The file /w/a.js has been updated.", 1),
    asst([{ type: "tool_use", id: "w1", name: "Write", input: { file_path: "/w/b.js", content: "1\n2\n3" } }, { type: "tool_use", id: "e2", name: "Edit", input: { file_path: "/w/c.js", old_string: "q", new_string: "r" } }], 2, "m2"),
    result("w1", "File created successfully at: /w/b.js", 2), result("e2", "String to replace not found", 2, { is_error: true }),
    asst([{ type: "tool_use", id: "me", name: "MultiEdit", input: { file_path: "/w/a.js", edits: [{ old_string: "a", new_string: "b" }] } }, { type: "tool_use", id: "r1", name: "Read", input: { file_path: "/w/d.js" } }, { type: "tool_use", id: "ag", name: "Agent", input: { description: "x" } }], 3, "m3"),
    result("me", "ok", 3), result("r1", "body", 3), result("ag", "done", 3),
    asst([{ type: "text", text: "done" }], 4, "m4", { stop: "end_turn" }), turnRec(5),
  ]);
  const f1 = turns(c1)[0]?.files;
  ok(f1 && JSON.stringify(f1.list) === JSON.stringify([{ path: "/w/a.js", status: "edited", add: 3, del: 2 }, { path: "/w/b.js", status: "created", add: 3, del: 0 }]) && f1.total === 2 && !f1.partial && !f1.truncated,
    `claude: Edit + MultiEdit merged per path (+3 −2), Write created (+3), the failed Edit and the Read left out (${JSON.stringify(f1?.list)})`);
  ok(f1?.subagents === 1, "…the turn's subagent calls are counted (their writes are sidechain records, not listed)");
  // An interrupted turn has no turn item; its writes never reach the next turn's card.
  const c2 = fwd([
    user("p0", 0), asst([{ type: "tool_use", id: "x1", name: "Write", input: { file_path: "/w/x", content: "1" } }], 1, "mx"), result("x1", "File created successfully at: /w/x", 1),
    user("[Request interrupted by user]", 2),
    user("p1", 3), asst([{ type: "tool_use", id: "y1", name: "Edit", input: { file_path: "/w/y", old_string: "a", new_string: "b" } }], 4, "my"), result("y1", "ok", 4),
    user("queued mid-turn", 4), asst([{ type: "text", text: "ok" }], 5, "mz", { stop: "end_turn" }), turnRec(6),
    user("p2", 7), asst([{ type: "text", text: "nothing to do" }], 8, "mq", { stop: "end_turn" }), turnRec(9),
  ]);
  const t2 = turns(c2);
  ok(t2.length === 2 && t2[0].files?.list.map((f) => f.path).join() === "/w/y" && !("files" in t2[1]), `interrupted: the cut-short turn draws no card, the next lists only its own writes (a queued prompt does not cut it), a turn that wrote nothing has no files (${t2.map((t) => t.files?.list.map((f) => f.path))})`);
  // Cap.
  const many = [user("lots", 0)];
  for (let i = 0; i < TURN_FILES_MAX + 10; i++) many.push(asst([{ type: "tool_use", id: `cw${i}`, name: "Write", input: { file_path: `/w/f${i}`, content: "x" } }], 1, `mc${i}`), result(`cw${i}`, "File created successfully", 1));
  many.push(turnRec(2));
  const f3 = turns(fwd(many))[0].files;
  ok(f3.list.length === TURN_FILES_MAX && f3.total === TURN_FILES_MAX + 10 && f3.truncated === true && f3.list[0].path === "/w/f0", `capped at ${TURN_FILES_MAX} with total + truncated (${f3.list.length} of ${f3.total})`);
  // Eviction: the turn's start fell off the picture → partial.
  const ev = fwd([user("p", 0), ...[0, 1, 2, 3].flatMap((i) => [asst([{ type: "tool_use", id: `ev${i}`, name: "Edit", input: { file_path: `/w/e${i}`, old_string: "a", new_string: "b" } }], 1, `mev${i}`), result(`ev${i}`, "ok", 1)]), turnRec(2)], { maxItems: 3 });
  const f4 = turns(ev)[0].files;
  ok(f4?.partial === true && f4.list.length === 2, `the turn's start evicted: the list says partial (${f4?.list.length} files, partial ${f4?.partial})`);

  // Pi: edit (edits[]) and write calls, a run stopped "aborted", one stopped "stop".
  const pi = (id, i, message) => ({ type: "message", id, timestamp: T(i), message });
  const piLines = [
    pi("p1", 0, { role: "user", content: "edit it" }),
    pi("p2", 1, { role: "assistant", content: [{ type: "toolCall", id: "pc1", name: "edit", arguments: { path: "src/a.ts", edits: [{ oldText: "a", newText: "b\nc" }] } }, { type: "toolCall", id: "pc2", name: "write", arguments: { path: "src/b.ts", content: "1\n2" } }, { type: "toolCall", id: "pc3", name: "edit", arguments: { path: "src/c.ts", oldText: "q", newText: "r" } }], stopReason: "toolUse" }),
    pi("p3", 1, { role: "toolResult", toolCallId: "pc1", content: [{ type: "text", text: "Successfully replaced 1 block(s) in src/a.ts." }], isError: false }),
    pi("p4", 1, { role: "toolResult", toolCallId: "pc2", content: [{ type: "text", text: "Successfully wrote to src/b.ts" }], isError: false }),
    pi("p5", 1, { role: "toolResult", toolCallId: "pc3", content: [{ type: "text", text: "Could not find" }], isError: true }),
    pi("p6", 2, { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }),
    pi("p7", 3, { role: "user", content: "again" }),
    pi("p8", 4, { role: "assistant", content: [{ type: "toolCall", id: "pc4", name: "write", arguments: { path: "src/x.ts", content: "x" } }], stopReason: "toolUse" }),
    pi("p9", 4, { role: "toolResult", toolCallId: "pc4", content: [{ type: "text", text: "ok" }], isError: false }),
    pi("p10", 5, { role: "assistant", content: [], stopReason: "aborted" }),
    pi("p11", 6, { role: "user", content: "never mind" }),
    pi("p12", 7, { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }),
  ];
  const piFile = join(DIR, "pi-turns.jsonl"); writeFileSync(piFile, piLines.map(line).join(""));
  const pc = createConversation({ dialect: "pi" }); readConversation(piFile, pc);
  const pt = turns(pc);
  ok(pt.length === 2 && JSON.stringify(pt[0].files?.list) === JSON.stringify([{ path: "src/a.ts", status: "edited", add: 2, del: 1 }, { path: "src/b.ts", status: null, add: 2, del: 0, approx: true }]),
    `Pi: edit (+2 −1) and write (no status: Pi does not say whether it created the file, its whole content counted as ≈), the failed edit left out (${JSON.stringify(pt[0]?.files?.list)})`);
  ok(!("files" in pt[1]) && !pc.items.some((it) => it.files?.list.some((f) => f.path === "src/x.ts")), "Pi: the aborted run's write is on no card");

  // codex: FileChange add / update / delete (+ a failed one), then an aborted turn.
  const cx = (i, payload) => ({ timestamp: T(i), type: "event_msg", payload });
  const done = (i, item) => cx(i, { type: "item_completed", item });
  const cxLines = [
    done(0, { type: "UserMessage", id: "cu1", content: [{ type: "text", text: "do it" }] }),
    done(1, { type: "FileChange", id: "fc1", status: "completed", changes: { "/w/n.py": { type: "add", content: "a\nb" }, "/w/o.py": { type: "update", unified_diff: "@@ -1 +1,2 @@\n-a\n+b\n+c" }, "/w/p.py": { type: "delete" } } }),
    done(2, { type: "FileChange", id: "fc2", status: "failed", changes: { "/w/q.py": { type: "add", content: "x" } } }),
    done(2, { type: "FileChange", id: "fc3", status: "completed", changes: { "/w/r.py": { type: "update", unified_diff: "@@\n-x\n+y", move_path: "/w/s.py" } } }),
    cx(3, { type: "task_complete", turn_id: "t1", duration_ms: 40000 }),
    done(4, { type: "UserMessage", id: "cu2", content: [{ type: "text", text: "more" }] }),
    done(5, { type: "FileChange", id: "fc4", status: "completed", changes: { "/w/z.py": { type: "add", content: "z" } } }),
    cx(6, { type: "turn_aborted", turn_id: "t2" }),
    done(7, { type: "UserMessage", id: "cu3", content: [{ type: "text", text: "hello" }] }),
    done(8, { type: "AgentMessage", id: "ca3", content: [{ type: "text", text: "hi" }] }),
    cx(9, { type: "task_complete", turn_id: "t3", duration_ms: 1000 }),
  ];
  const cxFile = join(DIR, "cx-turns.jsonl"); writeFileSync(cxFile, cxLines.map(line).join(""));
  const xc = createConversation({ dialect: "codex" }); readConversation(cxFile, xc);
  const xt = turns(xc);
  ok(xt.length === 2 && JSON.stringify(xt[0].files?.list) === JSON.stringify([{ path: "/w/n.py", status: "created", add: 2, del: 0 }, { path: "/w/o.py", status: "edited", add: 2, del: 1 }, { path: "/w/p.py", status: "deleted", add: 0, del: 0 }, { path: "/w/s.py", status: "moved", add: 1, del: 1, from: "/w/r.py" }]),
    `codex: add → created, update → edited (+/− from the diff), delete → deleted, a move under its new path, the failed change left out (${JSON.stringify(xt[0]?.files?.list)})`);
  ok(!("files" in xt[1]), "codex: the aborted turn's change is on no card (turn_aborted ends the turn)");

  // An error reply mid-run does not cut the turn (Pi retries in the same run,
  // claude inside the turn); one followed by the next prompt does.
  const piRun = (name, recs) => { const f = join(DIR, name); writeFileSync(f, recs.map(line).join("")); const c = createConversation({ dialect: "pi", cwd: "/work/proj" }); readConversation(f, c); return turns(c); };
  const pe = piRun("pi-err.jsonl", [
    pi("e1", 0, { role: "user", content: "go" }),
    pi("e2", 1, { role: "assistant", content: [{ type: "toolCall", id: "ec1", name: "edit", arguments: { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] } }], stopReason: "toolUse" }),
    pi("e3", 1, { role: "toolResult", toolCallId: "ec1", content: [{ type: "text", text: "ok" }], isError: false }),
    pi("e4", 2, { role: "assistant", content: [], stopReason: "error", errorMessage: "overloaded" }),
    pi("e5", 3, { role: "assistant", content: [{ type: "toolCall", id: "ec2", name: "write", arguments: { path: "b.ts", content: "x" } }], stopReason: "toolUse" }),
    pi("e6", 3, { role: "toolResult", toolCallId: "ec2", content: [{ type: "text", text: "ok" }], isError: false }),
    pi("e7", 4, { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }),
    // An errored run the operator leaves: its write stays off the next card.
    pi("e8", 5, { role: "user", content: "next" }),
    pi("e9", 6, { role: "assistant", content: [{ type: "toolCall", id: "ec3", name: "write", arguments: { path: "lost.ts", content: "x" } }], stopReason: "toolUse" }),
    pi("e10", 6, { role: "toolResult", toolCallId: "ec3", content: [{ type: "text", text: "ok" }], isError: false }),
    pi("e11", 7, { role: "assistant", content: [], stopReason: "error", errorMessage: "quota" }),
    pi("e12", 8, { role: "user", content: "again" }),
    pi("e13", 9, { role: "assistant", content: [{ type: "text", text: "hi" }], stopReason: "stop" }),
  ]);
  ok(pe.length === 2 && pe[0].files?.list.map((f) => f.path).join() === "/work/proj/a.ts,/work/proj/b.ts" && !("files" in pe[1]),
    `Pi: an error reply mid-run (the run went on) keeps the turn whole; an errored run followed by the next prompt ends there (${pe.map((t) => t.files?.list.map((f) => f.path))})`);
  const apiErr = (i) => ({ type: "assistant", uuid: uid(), sessionId: SID, timestamp: T(i), isApiErrorMessage: true, message: { id: uid(), role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "API Error: 529 overloaded" }], stop_reason: "stop_sequence" } });
  const ce = turns(fwd([
    user("go", 0),
    asst([{ type: "tool_use", id: "ce1", name: "Edit", input: { file_path: "/w/a", old_string: "a", new_string: "b" } }], 1, "cem1"), result("ce1", "ok", 1),
    apiErr(2),
    asst([{ type: "tool_use", id: "ce2", name: "Edit", input: { file_path: "/w/b", old_string: "a", new_string: "b" } }], 3, "cem2"), result("ce2", "ok", 3),
    asst([{ type: "text", text: "done" }], 4, "cem3", { stop: "end_turn" }), turnRec(5),
    user("next", 6),
    asst([{ type: "tool_use", id: "ce3", name: "Edit", input: { file_path: "/w/lost", old_string: "a", new_string: "b" } }], 7, "cem4"), result("ce3", "ok", 7),
    apiErr(8),
    user("again", 9), asst([{ type: "text", text: "hi" }], 10, "cem5", { stop: "end_turn" }), turnRec(11),
  ]));
  ok(ce.length === 2 && ce[0].files?.list.map((f) => f.path).join() === "/w/a,/w/b" && !("files" in ce[1]),
    `claude: an API error record mid-turn (claude retried) keeps the turn whole; one followed by the next prompt ends it (${ce.map((t) => t.files?.list.map((f) => f.path))})`);
  // codex records a failed turn's error right before its turn item: inside the turn.
  const cxErrFile = join(DIR, "cx-err.jsonl");
  writeFileSync(cxErrFile, [
    done(0, { type: "UserMessage", id: "ceu", content: [{ type: "text", text: "do" }] }),
    done(1, { type: "FileChange", id: "cef", status: "completed", changes: { "/w/e.py": { type: "add", content: "a" } } }),
    cx(2, { type: "task_complete", turn_id: "te", duration_ms: 1000, error: { message: "usage limit" } }),
  ].map(line).join(""));
  const xe = createConversation({ dialect: "codex" }); readConversation(cxErrFile, xe);
  ok(turns(xe)[0]?.files?.list.map((f) => f.path).join() === "/w/e.py", "codex: a failed turn's error (recorded before its turn item) is inside the turn, its change listed");

  // Paths: resolved against the agent's folder before merging.
  const pn = piRun("pi-paths.jsonl", [
    pi("n1", 0, { role: "user", content: "go" }),
    pi("n2", 1, { role: "assistant", content: ["src/a.ts", "./src/a.ts", "/work/proj/src/a.ts"].map((path, k) => ({ type: "toolCall", id: `nc${k}`, name: "edit", arguments: { path, edits: [{ oldText: "a", newText: "b" }] } })), stopReason: "toolUse" }),
    ...[0, 1, 2].map((k) => pi(`nr${k}`, 1, { role: "toolResult", toolCallId: `nc${k}`, content: [{ type: "text", text: "ok" }], isError: false })),
    pi("n3", 2, { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }),
  ]);
  ok(JSON.stringify(pn[0]?.files?.list) === JSON.stringify([{ path: "/work/proj/src/a.ts", status: "edited", add: 3, del: 3 }]), `"src/a.ts", "./src/a.ts" and the absolute form are one row, resolved against the cwd (${JSON.stringify(pn[0]?.files?.list)})`);
  const nc = turns(fwd([user("go", 0), asst([{ type: "tool_use", id: "nn1", name: "Edit", input: { file_path: "./x/y.js", old_string: "a", new_string: "b" } }, { type: "tool_use", id: "nn2", name: "Edit", input: { file_path: "x/y.js", old_string: "a", new_string: "b" } }], 1, "nnm"), result("nn1", "ok", 1), result("nn2", "ok", 1), turnRec(2)]));
  ok(nc[0]?.files?.list.map((f) => f.path).join() === "x/y.js", `…with no cwd known, "./x/y.js" and "x/y.js" still merge (${nc[0]?.files?.list.map((f) => f.path)})`);
  // codex: created then moved in one turn → one row at the new path, created.
  const cxMvFile = join(DIR, "cx-mv.jsonl");
  writeFileSync(cxMvFile, [
    done(0, { type: "UserMessage", id: "cmu", content: [{ type: "text", text: "do" }] }),
    done(1, { type: "FileChange", id: "cm1", status: "completed", changes: { "/w/m.py": { type: "add", content: "a\nb" } } }),
    done(2, { type: "FileChange", id: "cm2", status: "completed", changes: { "/w/m.py": { type: "update", unified_diff: "@@\n-a\n+c", move_path: "/w/m2.py" } } }),
    cx(3, { type: "task_complete", turn_id: "tm", duration_ms: 1000 }),
  ].map(line).join(""));
  const xm = createConversation({ dialect: "codex" }); readConversation(cxMvFile, xm);
  ok(JSON.stringify(turns(xm)[0]?.files?.list) === JSON.stringify([{ path: "/w/m2.py", status: "created", add: 3, del: 1 }]), `codex: a file created then moved in one turn is one row at the new path, created (${JSON.stringify(turns(xm)[0]?.files?.list)})`);
  // A move onto a path that already has a row: one row (the target's), counts
  // added, the target's status kept; onto a path deleted earlier in the turn,
  // the source's story (created stays created).
  const mvOnto = (ops) => {
    const f = join(DIR, `cx-mvo-${Math.random().toString(36).slice(2)}.jsonl`);
    writeFileSync(f, [done(0, { type: "UserMessage", id: "mou", content: [{ type: "text", text: "do" }] }),
      ...ops.map((changes, k) => done(1 + k, { type: "FileChange", id: `mo${k}`, status: "completed", changes })),
      cx(9, { type: "task_complete", turn_id: "tmo", duration_ms: 1000 })].map(line).join(""));
    const c = createConversation({ dialect: "codex" }); readConversation(f, c);
    return JSON.stringify(turns(c)[0]?.files?.list);
  };
  const mo1 = mvOnto([{ "/w/t.py": { type: "update", unified_diff: "@@\n-a\n+b" } }, { "/w/s.py": { type: "add", content: "x\ny" } }, { "/w/s.py": { type: "update", unified_diff: "@@\n-x\n+z", move_path: "/w/t.py" } }]);
  ok(mo1 === JSON.stringify([{ path: "/w/t.py", status: "edited", add: 4, del: 2 }]), `move onto an edited row: one row for the target, counts added, still edited (${mo1})`);
  const mo2 = mvOnto([{ "/w/t.py": { type: "delete" } }, { "/w/s.py": { type: "add", content: "x" } }, { "/w/s.py": { type: "update", unified_diff: "@@\n-x\n+z", move_path: "/w/t.py" } }]);
  ok(mo2 === JSON.stringify([{ path: "/w/t.py", status: "created", add: 2, del: 1 }]), `move of a created file onto a path deleted this turn: one row, created (${mo2})`);
  // claude: a Write over an existing file counts its whole content — marked ≈;
  // a result wording not recognised leaves the status out.
  const cw = turns(fwd([user("go", 0), asst([{ type: "tool_use", id: "ow1", name: "Write", input: { file_path: "/w/o", content: "1\n2" } }, { type: "tool_use", id: "ow2", name: "Write", input: { file_path: "/w/u", content: "1" } }], 1, "owm"), result("ow1", "The file /w/o has been updated successfully.", 1), result("ow2", "Wrote it", 1), turnRec(2)]));
  ok(JSON.stringify(cw[0]?.files?.list) === JSON.stringify([{ path: "/w/o", status: "edited", add: 2, del: 0, approx: true }, { path: "/w/u", status: null, add: 1, del: 0, approx: true }]), `claude: Write over a file → edited ≈+2, an unknown result wording → no status ≈+1 (${JSON.stringify(cw[0]?.files?.list)})`);
  // Subagents: a turn whose only writes came through a subagent still gets a
  // card (empty list); a call without a result is not counted.
  const sa = turns(fwd([
    user("go", 0), asst([{ type: "tool_use", id: "sa1", name: "Task", input: { description: "x" } }, { type: "tool_use", id: "sa2", name: "Agent", input: { description: "y" } }], 1, "sam"), result("sa1", "done", 1), turnRec(2),
    user("go2", 3), asst([{ type: "tool_use", id: "sa3", name: "Agent", input: { description: "z" } }], 4, "sam2"), turnRec(5),
  ]));
  ok(JSON.stringify(sa[0]?.files) === JSON.stringify({ list: [], total: 0, subagents: 1 }) && !("files" in sa[1]), `subagent-only turn: a card with an empty list and the count of calls with a result; a call with no result counts nothing (${JSON.stringify(sa.map((t) => t.files || null))})`);
  const cxSaFile = join(DIR, "cx-sa.jsonl");
  writeFileSync(cxSaFile, [
    done(0, { type: "UserMessage", id: "csu", content: [{ type: "text", text: "do" }] }),
    done(1, { type: "SubAgentActivity", id: "cs1", kind: "started", agent_thread_id: "th-a", agent_path: "/root/a" }),
    done(2, { type: "SubAgentActivity", id: "cs2", kind: "finished", agent_thread_id: "th-a", agent_path: "/root/a" }),
    done(2, { type: "SubAgentActivity", id: "cs3", kind: "started", agent_thread_id: "th-b", agent_path: "/root/b" }),
    cx(3, { type: "task_complete", turn_id: "ts", duration_ms: 1000 }),
  ].map(line).join(""));
  const xs = createConversation({ dialect: "codex" }); readConversation(cxSaFile, xs);
  ok(turns(xs)[0]?.files?.subagents === 2 && turns(xs)[0].files.total === 0, `codex: sub-agents counted by thread, not by activity item (${turns(xs)[0]?.files?.subagents})`);
  ok(!JSON.stringify(conversationWire(xs)).includes("th-a") && !JSON.stringify(conversationWire(xs)).includes("th-b"), "codex: a sub-agent's thread id is on no item of the wire");
  const cxFx = join(__dirname, "fixtures", "codex", "rollout-chat.jsonl");
  const xf = createConversation({ dialect: "codex" }); readConversation(cxFx, xf);
  const fxAgent = xf.items.flatMap((it) => it.blocks || []).find((bl) => bl.name === "Agent");
  ok(!JSON.stringify(conversationWire(xf)).includes("00000000-0000-7000-8000-0000000000aa") && /^[0-9a-f]{12}$/.test(fxAgent?.input?.agent_thread || ""), `codex fixture: the sub-agent's thread id appears nowhere on the wire, a 12-hex hash stands for it (${fxAgent?.input?.agent_thread})`);

  // Tail-first + backfill = the forward read, turn for turn; a turn whose
  // start lies in the unread head says partial until the backfill reads it.
  const file = join(DIR, "turn-tail.jsonl");
  let body = "";
  for (let i = 0; i < 30; i++) {
    body += line(user(`turn ${i} ` + "p".repeat(150), i));
    for (let k = 0; k < 3; k++) {
      body += line(asst([{ type: "text", text: "w".repeat(200) }], i, `tm${i}-${k}`));
      body += line(asst([{ type: "tool_use", id: `tt${i}-${k}`, name: k === 2 ? "Write" : "Edit", input: k === 2 ? { file_path: `/w/t${i}/new`, content: "a\nb" } : { file_path: `/w/t${i}/f${k % 2}`, old_string: "a", new_string: "b\nc" } }], i, `tm${i}-${k}`));
      body += line(result(`tt${i}-${k}`, k === 2 ? "File created successfully at: x" : "ok", i));
    }
    body += line(turnRec(i));
  }
  writeFileSync(file, body);
  const full = createConversation(); readConversation(file, full);
  const sig = (c) => turns(c).map((t) => `${t.id}=${JSON.stringify(t.files || null)}`).join("\n");
  ok(turns(full).length === 30 && turns(full).every((t) => t.files?.total === 3 && !t.files.partial), "forward read: every turn lists its 3 files, none partial");
  for (const [tail, chunk] of [[2500, 1200], [6000, 3000], [9000, 700]]) {
    const cv = createConversation(); readConversation(file, cv, { tailBytes: tail });
    const first = turns(cv)[0];
    const cut = cv.items.findIndex((it) => it === first);
    const startHeld = cv.items.slice(0, cut).some((it) => it.kind === "user");
    // Its prompt not held: partial — or no files at all when none of its writes is held (no card, never a short list).
    ok(first && (startHeld ? !first.files?.partial : !first.files || first.files.partial === true), `tail ${tail}: the first held turn is partial exactly when its prompt is not held (files ${first?.files ? `partial ${first.files.partial}` : "none held"})`);
    const rev0 = cv.rev;
    const partialIds = turns(cv).filter((t) => t.files?.partial).map((t) => t.id);
    let r = 0; while (cv.headEnd > 0 && r++ < 500) backfillConversation(file, cv, { chunkBytes: chunk });
    ok(sig(cv) === sig(full), `chunk ${chunk}: tail-first + backfill = the forward read, turn for turn (${r} rounds)`);
    const after = conversationWire(cv, { after: rev0 }).items.map((it) => it.id);
    ok(partialIds.every((id) => after.includes(id)), `…a held turn that was partial is resent to an after= poll once complete (${partialIds.length})`);
  }
}

console.log("\n[validateDraftPatch / safeDraft]");
{
  const good = validateDraftPatch({ text: "草稿\n第二行\t", attachments: [{ id: "up-1", pos: 2 }], deviceId: "mac:safari", revision: 0, conversationId: "c-abc" });
  ok(!good.error && good.draft.attachments[0].pos === 2 && good.draft.conversationId === "c-abc", "a well-formed PATCH validates (newline/tab allowed)");
  ok(validateDraftPatch({ text: "x\u0001", deviceId: "d", revision: 0 }).error, "control characters refused");
  ok(validateDraftPatch({ text: "x", deviceId: "bad id", revision: 0 }).error && validateDraftPatch({ text: "x", deviceId: "d", revision: -1 }).error && validateDraftPatch({ text: "x", deviceId: "d", revision: 1.5 }).error, "deviceId shape + revision integer");
  ok(validateDraftPatch({ text: "ab", deviceId: "d", revision: 0, attachments: [{ id: "a", pos: 3 }] }).error && validateDraftPatch({ text: "ab", deviceId: "d", revision: 0, attachments: [{ id: "a/b", pos: 0 }] }).error, "attachment pos inside the text, id shape");
  ok(validateDraftPatch({ text: "x", deviceId: "d", revision: 0, conversationId: 5 }).error && !validateDraftPatch({ text: "x", deviceId: "d", revision: 0, conversationId: null }).error, "conversationId: string id or null");
  ok(validateDraftPatch([]).error && validateDraftPatch(null).error && validateDraftPatch({ deviceId: "d", revision: 0 }).error, "non-object / missing text refused");
  ok(safeDraft({ text: "x", deviceId: "d", revision: 2, attachments: [], updatedAt: "nope" })?.updatedAt === null, "safeDraft: a malformed updatedAt emits null");
  ok(safeDraft({ text: "x", deviceId: "d", revision: 0 }) === null && safeDraft({ text: 5, deviceId: "d", revision: 1 }) === null && safeDraft("x") === null, "safeDraft: revision 0 / garbage → null");
}

// ── HTTP ──
const WS = mkdtempSync(join(tmpdir(), "hadron-convws-"));
const CONFIG = mkdtempSync(join(tmpdir(), "hadron-convcfg-"));
let server, TOKEN;
const H = (auth) => (auth ? { "x-hadron-token": TOKEN, "Origin": BASE, "content-type": "application/json" } : { "content-type": "application/json" });
const get = (p, auth = true) => fetch(`${BASE}${p}`, { headers: H(auth) });
const patch = (p, body, auth = true) => fetch(`${BASE}${p}`, { method: "PATCH", headers: H(auth), body: JSON.stringify(body) });
const record = (id) => JSON.parse(readFileSync(join(WS, ".hadron", "agents", `${id}.json`), "utf-8"));
let TFILE;
const SID_FRESH = "7d1e0c2a-5b3f-4e8a-9c6d-2f4b8a1e3c5d"; // claude before its first turn: no transcript file
function seed() {
  const dir = join(WS, ".hadron", "agents");
  mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(join(dir, "talker.json"), JSON.stringify({
    id: "talker", name: "Talker", group: "Workers", cwd: WS,
    runtime: { desiredRuntime: "claude", observedRuntime: "shell", cleanExitAt: now, sessionId: SID, confidence: "manual", lastObservedAt: now, lastPersistedAt: now },
  }));
  writeFileSync(join(dir, "fresh.json"), JSON.stringify({
    id: "fresh", name: "Fresh", group: "Workers", cwd: WS,
    runtime: { desiredRuntime: "claude", observedRuntime: "shell", cleanExitAt: now, sessionId: SID_FRESH, confidence: "manual", lastObservedAt: now, lastPersistedAt: now },
  }));
  writeFileSync(join(dir, "shelly.json"), JSON.stringify({ id: "shelly", name: "Shelly", group: "Workers", cwd: WS }));
  writeFileSync(join(dir, "gone.json"), JSON.stringify({ id: "gone", name: "Gone", group: "Workers", cwd: WS, archived: true, archivedAt: now, draft: { text: "old", deviceId: "d", revision: 3, attachments: [] } }));
  const tdir = join(CONFIG, "projects", claudeProjectDir(WS));
  mkdirSync(tdir, { recursive: true });
  TFILE = join(tdir, `${SID}.jsonl`);
  writeFileSync(TFILE, line(user("你好", 1)) + line(asst([{ type: "thinking", thinking: "…" }], 2, "h1")) + line(asst([{ type: "text", text: "你好！" }], 3, "h1", { stop: "end_turn" })));
}
async function waitForServer() {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`${BASE}/api/sessions`)).ok) return; } catch {} await sleep(200); }
  throw new Error("server did not start");
}

async function main() {
  seed();
  server = spawn("node", [join(REPO, "server", "index.js"), WS], {
    env: { ...process.env, PORT: String(PORT), HADRON_HOST: "127.0.0.1", CLAUDE_CONFIG_DIR: CONFIG, TMUX: "", HADRON_TMUX_SOCKET: join(WS, "tmux.sock") }, // private tmux (170 sessions left on the shared server before)
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stderr.on("data", (d) => process.env.DEBUG && console.error(`[server] ${d}`));
  await waitForServer();
  TOKEN = readFileSync(join(WS, ".hadron", "token"), "utf-8").trim();

  console.log("\n[GET /api/sessions/:id/conversation]");
  ok((await get("/api/sessions/talker/conversation", false)).status === 401, "401 without the token");
  ok((await get("/api/sessions/nope/conversation")).status === 404 && (await get("/api/sessions/gone/conversation")).status === 404, "404 unknown / archived");
  const sh = await (await get("/api/sessions/shelly/conversation")).json();
  ok(sh.conversationId === null && sh.items.length === 0 && sh.reason === "no session", "a shell agent: conversationId null, reason");
  let c = await (await get("/api/sessions/talker/conversation")).json();
  ok(c.conversationId === conversationIdFor(SID) && c.items.length === 2 && c.items[1].blocks.length === 2 && c.items[1].blocks[1].text === "你好！" && c.complete === true, `seeded transcript → 2 items (${c.items.map((i) => i.kind).join(",")})`);
  ok((await get("/api/sessions/talker/conversation?limit=0")).status === 400 && (await get("/api/sessions/talker/conversation?limit=5000")).status === 400, "limit out of range → 400");
  ok((await get("/api/sessions/talker/conversation?limit=abc")).status === 400 && (await get("/api/sessions/talker/conversation?after=x")).status === 400 && (await get("/api/sessions/talker/conversation?before=-1")).status === 400, "garbage limit/after/before → 400, never a silent default");
  ok(c.readable === true && Number.isInteger(c.generation) && c.generation > 1e12 && c.nextAfter === c.rev && c.skipped === 0 && c.orphanResults === 0, "readable:true, generation, nextAfter, counts on the wire");
  // A torn tail (claude mid-write): the request returns at once, not after the read budget.
  appendFileSync(TFILE, JSON.stringify(user("半", 9)).slice(0, 25));
  const t0 = Date.now();
  const ct = await (await get("/api/sessions/talker/conversation")).json();
  const tornMs = Date.now() - t0;
  ok(ct.complete === false && ct.items.length === 2 && tornMs < 150, `a torn tail answers at once with complete:false (${tornMs} ms, budget is 250)`);
  writeFileSync(TFILE, readFileSync(TFILE, "utf-8").slice(0, -25));
  appendFileSync(TFILE, line(user("再来", 4)));
  const c2 = await (await get(`/api/sessions/talker/conversation?after=${c.rev}`)).json();
  ok(c2.items.length === 1 && c2.items[0].text === "再来" && c2.rev > c.rev, "after=rev on the next request: only the appended item (read on demand)");
  const c3 = await (await get(`/api/sessions/talker/conversation?after=${c2.rev}`)).json();
  ok(c3.items.length === 0 && c3.rev === c2.rev, "nothing new → empty page, same rev");
  const page = await (await get("/api/sessions/talker/conversation?limit=1")).json();
  ok(page.items.length === 1 && page.items[0].text === "再来" && page.more === true, "limit=1 → the tail item, more");
  const prev = await (await get(`/api/sessions/talker/conversation?before=${page.items[0].ord}&limit=1`)).json();
  ok(prev.items.length === 1 && prev.items[0].kind === "assistant", "before=ord → the one before");
  // (the /api/sessions list carries `runtime` as before — this block adds
  // nothing there but the short draft form, checked below)
  const bodies = [JSON.stringify(c), JSON.stringify(c2), JSON.stringify(sh), JSON.stringify(page), JSON.stringify(prev)];
  ok(!bodies.some((b) => b.includes(SID)), "the session id is in no conversation body");
  // Transcript vanishes → the cached picture stays, complete:false.
  const keep = readFileSync(TFILE);
  rmSync(TFILE);
  const c4 = await (await get("/api/sessions/talker/conversation")).json();
  ok(c4.items.length === 3 && c4.complete === false && c4.readable === false, "a vanished transcript: the cached picture stays, complete:false, readable:false (stale, not 'ask again')");
  writeFileSync(TFILE, keep);

  // Claude before its first turn: the session id is known, the transcript is not written yet.
  const f0 = await (await get("/api/sessions/fresh/conversation")).json();
  ok(f0.reason === "no transcript yet" && f0.items.length === 0 && f0.conversationId === conversationIdFor(SID_FRESH) && f0.rev === undefined, `no transcript file yet → reason "no transcript yet", empty, no cursor (${f0.reason})`);
  const ffile = join(CONFIG, "projects", claudeProjectDir(WS), `${SID_FRESH}.jsonl`);
  writeFileSync(ffile, line(user("第一句", 1)));
  const f1 = await (await get("/api/sessions/fresh/conversation")).json();
  ok(!f1.reason && f1.items.length === 1 && f1.items[0].text === "第一句" && f1.readable === true, "…the first turn written → the next tail request has it");
  ok(!JSON.stringify(f0).includes(SID_FRESH), "…the session id is on no empty-state body");

  console.log("\n[draft API]");
  ok((await get("/api/sessions/talker/draft", false)).status === 401 && (await patch("/api/sessions/talker/draft", {}, false)).status === 401, "401 without the token");
  ok((await get("/api/sessions/gone/draft")).status === 404 && (await patch("/api/sessions/gone/draft", { text: "x", deviceId: "d", revision: 3 })).status === 404, "archived agent: 404 both ways");
  ok((await (await get("/api/sessions/talker/draft")).json()).draft === null, "no draft yet → null");
  ok((await patch("/api/sessions/talker/draft", { text: "x", deviceId: "d" })).status === 400 && (await patch("/api/sessions/talker/draft", { text: "x", deviceId: "d", revision: 0 })).status === 400, "malformed PATCH → 400");
  let r = await patch("/api/sessions/talker/draft", { text: "第一稿", deviceId: "mac", revision: 0, conversationId: c.conversationId, attachments: [{ id: "up-7", pos: 3 }] });
  let d = (await r.json()).draft;
  ok(r.status === 200 && d.revision === 1 && d.text === "第一稿" && d.deviceId === "mac" && d.attachments[0].id === "up-7" && d.conversationId === c.conversationId && d.updatedAt, "first PATCH with revision 0 → revision 1");
  ok(record("talker").draft?.revision === 1 && record("talker").draft.text === "第一稿", "persisted on the record");
  const list = await (await get("/api/sessions")).json();
  const row = list.find((s) => s.id === "talker");
  ok(row.draft && row.draft.revision === 1 && row.draft.deviceId === "mac" && row.draft.chars === 3 && row.draft.attachments === 1 && row.draft.text === undefined, "short form on the token-bearing list (no text)");
  const open = await (await get("/api/sessions", false)).json();
  ok(open.find((s) => s.id === "talker").draft === undefined, "absent on the open list");
  r = await patch("/api/sessions/talker/draft", { text: "手机改的", deviceId: "phone", revision: 0 });
  const conflict = await r.json();
  ok(r.status === 409 && conflict.draft.revision === 1 && conflict.draft.text === "第一稿" && conflict.draft.deviceId === "mac", "a stale revision → 409 with the stored draft");
  ok(record("talker").draft.text === "第一稿", "the conflict changed nothing on disk");
  r = await patch("/api/sessions/talker/draft", { text: "手机改的", deviceId: "phone", revision: 1 });
  d = (await r.json()).draft;
  ok(r.status === 200 && d.revision === 2 && d.deviceId === "phone", "the right revision → revision 2 from the other device");
  r = await patch("/api/sessions/talker/draft", { text: "", deviceId: "phone", revision: 2 });
  ok(r.status === 200 && (await r.json()).draft === null && record("talker").draft === undefined, "an empty PATCH clears the draft (gone from the record)");
  ok((await patch("/api/sessions/talker/draft", { text: "late", deviceId: "mac", revision: 2 })).status === 409, "after a clear the expected revision is 0 again (2 → 409)");
  // A draft for another conversation (after /clear) is served stale, never silently reused.
  r = await patch("/api/sessions/talker/draft", { text: "旧会话的稿", deviceId: "mac", revision: 0, conversationId: "c-0000000000000000" });
  d = (await r.json()).draft;
  ok(r.status === 200 && d.stale === true, "a draft whose conversationId is not the agent's current one comes back stale:true");
  ok((await (await get("/api/sessions/talker/draft")).json()).draft.stale === true && (await (await get("/api/sessions")).json()).find((s) => s.id === "talker").draft.stale === true, "stale on GET and on the list's short form");
  ok(record("talker").draft.stale === undefined, "stale is computed, not stored");
  r = await patch("/api/sessions/talker/draft", { text: "现在的", deviceId: "mac", revision: 1, conversationId: c.conversationId });
  d = (await r.json()).draft;
  ok(r.status === 200 && d.stale === undefined, "the current conversation's draft has no stale flag");
  // A long pasted draft (CJK, ~600 KB of JSON) is accepted — express's body cap fits DRAFT_TEXT_MAX.
  r = await patch("/api/sessions/talker/draft", { text: "长".repeat(200_000), deviceId: "mac", revision: 2, conversationId: c.conversationId });
  ok(r.status === 200 && (await r.json()).draft.text.length === 200_000, `a 200k-char CJK draft is stored (${r.status})`);
  r = await patch("/api/sessions/talker/draft", { text: "", deviceId: "mac", revision: 3 });
  ok(r.status === 200, "cleared again");
  r = await patch("/api/sessions/talker/draft", { text: "late", deviceId: "mac", revision: 0 });
  ok(r.status === 200 && (await r.json()).draft.revision === 1, "…and revision 0 starts over at 1");
}

main().catch((e) => { console.error(e); failed++; }).finally(async () => {
  if (server) { const gone = new Promise((r) => server.once("exit", r)); server.kill("SIGTERM"); await Promise.race([gone, sleep(3000)]); }
  try { spawnSync("tmux", ["-S", join(WS, "tmux.sock"), "kill-server"], { env: { ...process.env, TMUX: "" } }); } catch {}
  rmSync(WS, { recursive: true, force: true }); rmSync(CONFIG, { recursive: true, force: true }); rmSync(DIR, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
});
