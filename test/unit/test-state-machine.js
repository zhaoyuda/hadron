/**
 * Unit tests for the pure state-transition reducer nextState().
 *
 * detectState() reports a single snapshot; nextState() is the temporal layer
 * (hysteresis / debounce) that turns a stream of snapshots into stable states.
 * It mutates only the passed-in machine `m`, so we can drive it deterministically
 * here with no tmux. These cover the bugs fixed in v0.6: vim/TUI handling,
 * transient working→done flips, blocked latching, and sluggish idle→working.
 *
 * Run: node test/unit/test-state-machine.js
 */
import { nextState, StateDetector } from "../../server/state-detector.js";

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.error(`  ✗ ${msg}`); }
}

function machine(current = "idle", extra = {}) {
  return { current, blockReason: undefined, notWorking: 0, inconclusive: 0, blockedHits: 0, shellHits: 0, ...extra };
}
// snaps
const sToolStrong = { state: "working", stale: false, promptVisible: true, substatus: { type: "tool", tool: "Bash" } };
const sThinkStale = { state: "working", stale: true, promptVisible: true, substatus: { type: "thinking" } };
// a "Waiting for N background agents" line with the prompt visible: stale the same way
const sAgentsStale = { state: "working", stale: true, promptVisible: true, substatus: { type: "agents" } };
// API retry: strong (stale:false) even with the prompt visible — the on-screen
// thinking timer freezes mid-retry, so content stops changing, but the agent is
// very much working. Must flip idle→working without a content change.
const sRetrying = { state: "working", stale: false, promptVisible: true, substatus: { type: "retrying" } };
const sBlockedInput = { state: "blocked", blockReason: "Needs input" };
const sBlockedApi = { state: "blocked", blockReason: "API error" };
const sInconclusive = { state: "inconclusive" };
const sPrompt = { state: null };
const sEditorAlt = { state: "working", stale: false, altScreen: true, substatus: { type: "editor" } };
// Claude's integrated editor opens vim *inside the agent's own pty*, so tmux still
// reports the agent process (node) as pane_current_command while the pane is in the
// alternate screen. detectState then returns working (generic buffer) or blocked
// (claude-prompt-*.md). These are the snaps the agent-pane-in-vim bug feeds in.
const sPromptEditorAlt = { state: "blocked", blockReason: "Needs input", altScreen: true, substatus: null };

const T = (m, input) => nextState(m, { contentChanged: false, canTransition: true, ...input });

console.log("\n[transient done guard — shell must persist 2 reads]");
{
  const m = machine("working");
  ok(T(m, { cmd: "bash", snap: sPrompt }) === null && m.shellHits === 1, "first shell read does not flip to done");
  const d = T(m, { cmd: "bash", snap: sPrompt });
  ok(d && d.state === "done", "second consecutive shell read → done");
}
{
  // a single shell read sandwiched between agent reads should not stick
  const m = machine("working");
  T(m, { cmd: "bash", snap: sPrompt });
  ok(m.shellHits === 1, "shellHits incremented on transient shell");
  T(m, { cmd: "node", snap: sToolStrong });
  ok(m.shellHits === 0, "agent read resets shell streak (no spurious done)");
}

console.log("\n[shell in alt-screen is a user TUI, not exit]");
{
  const m = machine("working");
  ok(T(m, { cmd: "bash", snap: sEditorAlt }) === null, "shell+altScreen keeps state (no done)");
}

console.log("\n[blocked hysteresis — needs 2 consecutive blocked snaps]");
{
  const m = machine("idle");
  ok(T(m, { cmd: "node", snap: sBlockedInput }) === null && m.blockedHits === 1, "first blocked snap does not latch");
  const d = T(m, { cmd: "node", snap: sBlockedInput });
  ok(d && d.state === "blocked" && d.blockReason === "Needs input", "second blocked snap → blocked");
}
{
  // a lone blocked frame followed by a working frame must not latch blocked
  const m = machine("idle");
  T(m, { cmd: "node", snap: sBlockedInput });
  const d = T(m, { cmd: "node", snap: sToolStrong });
  ok(m.blockedHits === 0 && d && d.state === "working", "blocked streak cleared by a working frame");
}

console.log("\n[a block whose reason changes while it stays blocked]");
{
  const lim = { state: "blocked", blockReason: "Usage limit" }, mod = { state: "blocked", blockReason: "Model unavailable" };
  const m = machine("blocked", { blockReason: "Usage limit" });
  ok(T(m, { cmd: "node", snap: lim }) === null, "same reason again → no decision");
  ok(T(m, { cmd: "node", snap: mod }) === null, "one snap of a new reason does not change it");
  let d = T(m, { cmd: "node", snap: mod });
  ok(d && !d.state && d.blockReason === "Model unavailable", `two in a row → { blockReason } with no state change (${JSON.stringify(d)})`);
  m.blockReason = "Model unavailable";
  T(m, { cmd: "node", snap: lim });
  T(m, { cmd: "node", snap: mod });
  ok(T(m, { cmd: "node", snap: lim }) === null, "a flicker between reasons never changes it");
  T(m, { cmd: "node", snap: sPrompt, canTransition: false });
  ok(T(m, { cmd: "node", snap: lim }) === null, "a non-blocked snap in between restarts the count");
  d = T(m, { cmd: "node", snap: { state: "blocked" } });
  ok(d === null, "a blocked snap without a reason never clears it");
}
for (const [label, between] of [
  ["a shell tick", { cmd: "zsh", snap: { state: "blocked", blockReason: "Model unavailable", altScreen: true } }],
  ["an alt-screen tick", { cmd: "node", snap: { state: "blocked", blockReason: "Model unavailable", altScreen: true } }],
  ["a non-agent tick", { cmd: "python3", snap: { state: "blocked", blockReason: "Model unavailable" } }],
]) {
  const mod = { state: "blocked", blockReason: "Model unavailable" };
  const m = machine("blocked", { blockReason: "Usage limit" });
  T(m, { cmd: "node", snap: mod });
  T(m, between);
  ok(T(m, { cmd: "node", snap: mod }) === null, `${label} in between restarts the count`);
}
{
  // the wrapper: the reason lands on the session, the state (and attention) stays
  const session = { id: "rr", state: "idle" };
  const det = new StateDetector("rr", session, { poll: false });
  det.stateEnteredAt = 0;
  const lim = { state: "blocked", blockReason: "Usage limit" }, mod = { state: "blocked", blockReason: "Model unavailable" };
  det._applySnap("claude", lim, false); det._applySnap("claude", lim, false);
  ok(session.state === "blocked" && session.blockReason === "Usage limit", `detector: blocked · Usage limit (${session.state} ${session.blockReason})`);
  const rev = session.attentionRev, entered = det.stateEnteredAt;
  det._applySnap("claude", mod, false); det._applySnap("claude", mod, false);
  ok(session.state === "blocked" && session.blockReason === "Model unavailable", `detector: …then Model unavailable on the session (${session.blockReason})`);
  ok(session.attentionRev === rev && det.stateEnteredAt === entered, "…no new entry: attention not raised again, state clock kept");
  session._manualOverrideUntil = Date.now() + 60000;
  det._applySnap("claude", lim, false); det._applySnap("claude", lim, false);
  ok(session.blockReason === "Model unavailable", `…a manual override in force keeps the reason (${session.blockReason})`);
}

console.log("\n[stale thinking vs strong indicator at idle]");
{
  const m = machine("idle");
  ok(T(m, { cmd: "node", snap: sThinkStale, contentChanged: false }) === null, "stale thinking + stable content → stays idle");
  ok(T(m, { cmd: "node", snap: sAgentsStale, contentChanged: false }) === null, "a static \"Waiting for N background agents\" line + stable content → stays idle");
  ok(T(m, { cmd: "node", snap: sAgentsStale, contentChanged: true })?.state === "working", "…and the same line with the content moving → working");
}
{
  const m = machine("idle");
  const d = T(m, { cmd: "node", snap: sThinkStale, contentChanged: true });
  ok(d && d.state === "working", "stale thinking + changing content → working");
}
{
  const m = machine("idle");
  const d = T(m, { cmd: "node", snap: sToolStrong, contentChanged: false });
  ok(d && d.state === "working", "strong tool indicator → working immediately (no content-change needed)");
}
{
  // The reported bug: an agent stuck in an API retry loop (auth conflict) with a
  // frozen "Wandering…" timer. Content never changes, so the stale-thinking path
  // would keep it idle — but the retry snap is strong, so it flips to working.
  const m = machine("idle");
  const d = T(m, { cmd: "node", snap: sRetrying, contentChanged: false });
  ok(d && d.state === "working", "API retry → working immediately even with frozen (unchanging) content");
}

console.log("\n[a stale indicator at the prompt holds working only while it moves]");
{
  // A long silent tool call: claude's spinner row ticks (its timer and frame
  // change — `evidence`) while the pane above is unchanged.
  const m = machine("working");
  let flipped = false;
  for (let i = 0; i < 120; i++) {
    const d = T(m, { cmd: "node", snap: { ...sThinkStale, evidence: `✻ Pondering… (${i}s · ↓ 1.2k tokens)` } });
    if (d && d.state) flipped = true;
  }
  ok(!flipped && m.notWorking === 0, "spinner row ticking for 120 polls, content unchanged → stays working");
}
{
  // The same stale row, unmoving: a leftover after the turn ended.
  const m = machine("working", { staleSettleThreshold: 30 });
  const snap = { ...sThinkStale, evidence: "✻ Pondering… (2m 3s)" };
  let at = -1;
  for (let i = 0; i < 40 && at < 0; i++) { const d = T(m, { cmd: "node", snap }); if (d?.state === "done") at = i; }
  ok(at === 30, `an identical stale row settles to done after 30 unmoving polls (at ${at})`);
}
{
  const m = machine("working");
  const snap = { ...sAgentsStale, evidence: "✻ Waiting for 2 background agents to finish" };
  let flipped = false;
  for (let i = 0; i < 100; i++) { const d = T(m, { cmd: "node", snap, contentChanged: i % 10 === 0 }); if (d?.state) flipped = true; }
  ok(!flipped, "a static \"Waiting for N background agents\" line with content moving now and then → stays working");
  // claude never animates that line; the agents' report under it ends the wait (detectState)
  const m2 = machine("working", { staleSettleThreshold: 30 });
  let any = false;
  for (let i = 0; i < 200; i++) { const d = T(m2, { cmd: "node", snap }); if (d?.state) any = true; }
  ok(!any, "…and with nothing moving for 200 polls it stays working (the wait is not a leftover)");
}
{
  // A strong verdict in between resets the evidence; a different row moves.
  const m = machine("working", { staleSettleThreshold: 3 });
  const a = { ...sThinkStale, evidence: "a" };
  T(m, { cmd: "node", snap: a }); T(m, { cmd: "node", snap: a }); T(m, { cmd: "node", snap: a });
  T(m, { cmd: "node", snap: sToolStrong });
  ok(m.staleEvidence === null && m.notWorking === 0, "a strong working verdict clears the stale evidence and the count");
  ok(T(m, { cmd: "node", snap: a })?.state === undefined, "the stale row back counts as moving once");
}

console.log("\n[reply text quoting claude's status rows (synthetic screens)]");
{
  const { readFileSync } = await import("fs");
  const { detectState } = await import("../../server/state-detector.js");
  const fx = (n) => readFileSync(new URL(`./fixtures/state-detector/${n}.txt`, import.meta.url), "utf-8").split("\n");
  const names = ["idle-reply-mentions-local-agents", "idle-reply-still-running", "idle-reply-task-line", "idle-reply-bullet-ellipsis-cjk",
    "idle-reply-tool-ellipsis", "idle-reply-compacting-prose", "idle-reply-local-agents-narrow-40", "idle-reply-cjk-narrow-40"];
  for (const n of names) {
    const snap = detectState(fx(n));
    // idle, then 40 polls of the screen: stays idle, attention untouched
    const session = { id: `quote-${n}`, state: "idle", attentionRev: 4, ackRev: 4 };
    const det = new StateDetector(`quote-${n}`, session, { poll: false });
    det.stateEnteredAt = 0;
    for (let i = 0; i < 40; i++) det._applySnap("claude", snap, false);
    ok(session.state === "idle" && session.attentionRev === 4, `${n}: idle + 40 polls → idle, attention untouched`);
    // the end of a real turn whose reply contains such a line: done is raised
    const s2 = { id: `turn-${n}`, state: "idle", attentionRev: 0, ackRev: 0 };
    const d2 = new StateDetector(`turn-${n}`, s2, { poll: false });
    d2.stateEnteredAt = 0;
    for (let i = 0; i < 5; i++) d2._applySnap("claude", { ...sThinkStale, evidence: `✻ Pondering… (${i}s)` }, true);
    d2.stateEnteredAt = 0;
    for (let i = 0; i < 8; i++) d2._applySnap("claude", snap, false);
    ok(s2.state === "done" && s2.attentionRev === 1, `${n}: a turn ending on this screen → done after 8 polls, attention raised (${s2.state} rev ${s2.attentionRev})`);
  }
}

console.log("\n[idle → working via inconclusive debounce]");
{
  const m = machine("idle");
  ok(T(m, { cmd: "node", snap: sInconclusive }) === null && m.inconclusive === 1, "first inconclusive does not flip");
  const d = T(m, { cmd: "node", snap: sInconclusive });
  ok(d && d.state === "working", "second inconclusive → working");
}

console.log("\n[working → done settle]");
{
  const m = machine("working", { settleThreshold: 3 });
  ok(T(m, { cmd: "node", snap: sPrompt }) === null, "stable prompt poll 1: no done");
  ok(T(m, { cmd: "node", snap: sPrompt }) === null, "stable prompt poll 2: no done");
  const d = T(m, { cmd: "node", snap: sPrompt });
  ok(d && d.state === "done", "stable prompt poll 3 (>=settleThreshold) → done");
}
{
  const m = machine("working", { settleThreshold: 3 });
  T(m, { cmd: "node", snap: sPrompt, contentChanged: true });
  ok(m.notWorking === 0, "content still changing resets the settle counter (stays working)");
}

console.log("\n[non-agent foreground clears stale blocked]");
{
  const m = machine("blocked", { blockReason: "Needs input" });
  const d = T(m, { cmd: "vim", snap: sPrompt });
  ok(d && d.state === "idle", "blocked(Needs input) + user opens editor → idle (resolved)");
}
{
  const m = machine("blocked", { blockReason: "API error" });
  const d = T(m, { cmd: "vim", snap: sPrompt });
  ok(d && d.state === "done", "blocked(API error) + non-agent fg → done (needs review)");
}
{
  const m = machine("working");
  ok(T(m, { cmd: "vim", snap: sPrompt }) === null, "non-agent fg while working keeps state");
}

// REGRESSION GUARD for the recurring "primary terminal in vim shows working/blocked"
// bug. When the AGENT process itself drops into a full-screen editor (Claude's
// integrated prompt editor / an Edit-spawned vim), pane_current_command is still
// "node" and the pane is in alt-screen. The agent isn't producing output and isn't
// awaiting a Claude-level decision — the human is just editing — so the deck must
// NOT read "working" or "blocked". It should stay idle. These currently FAIL: the
// reducer's agent branch blindly applies the alt-screen snap. Fix belongs here in
// nextState (it has the cmd + altScreen context detectState lacks).
console.log("\n[agent pane in editor alt-screen must not read working/blocked]");
{
  const m = machine("idle");
  const d = T(m, { cmd: "node", snap: sEditorAlt });
  ok(!(d && d.state === "working"), "agent in editor alt-screen does not flip idle→working");
}
{
  const m = machine("idle");
  T(m, { cmd: "node", snap: sPromptEditorAlt });
  const d = T(m, { cmd: "node", snap: sPromptEditorAlt });
  ok(!(d && d.state === "blocked"), "agent in vim prompt-editor does not latch blocked");
}

console.log("\n[canTransition gating]");
{
  const m = machine("idle");
  ok(T(m, { cmd: "node", snap: sToolStrong, canTransition: false }) === null, "no transition before min-duration elapses");
}

console.log("\n[background shell at the prompt is idle, with the count as substatus]");
{
  // detectState reports an at-prompt snap that still carries a shell count
  // (step 4b/6). The reducer must keep idle and only refresh the substatus.
  const sPromptShell1 = { state: null, promptVisible: true, substatus: { type: "shell", count: 1 } };
  const sPromptShell2 = { state: null, promptVisible: true, substatus: { type: "shell", count: 2 } };
  const m = machine("idle");
  let d = T(m, { cmd: "node", snap: sPromptShell1 });
  ok(d && d.state === undefined && d.substatus?.type === "shell" && d.substatus.count === 1,
    "idle + shell snap → substatus-only refresh (no state change)");
  m.substatus = d.substatus;
  ok(T(m, { cmd: "node", snap: sPromptShell1 }) === null, "same shell count again → no decision (quiet pane)");
  d = T(m, { cmd: "node", snap: sPromptShell2 });
  ok(d && d.state === undefined && d.substatus.count === 2, "count 1 → 2 → substatus refreshed");
  m.substatus = d.substatus;
  d = T(m, { cmd: "node", snap: sPrompt });
  ok(d && d.state === undefined && d.substatus === null, "shell gone → substatus cleared, still idle");
  m.substatus = null;
  ok(T(m, { cmd: "node", snap: sPrompt }) === null, "plain prompt with no substatus → no decision");

  // A turn that ends while its background shell keeps running settles to done
  // exactly like any other turn (8 stable prompt polls) — the shell no longer
  // pins the agent in "working" forever.
  const w = machine("working", { settleThreshold: 8 });
  let done = null;
  for (let i = 0; i < 8; i++) done = T(w, { cmd: "node", snap: sPromptShell1 });
  ok(done && done.state === "done" && done.substatus?.type === "shell", "working + 8 shell-prompt polls → done, shell count carried");
  const dn = machine("done", { substatus: { type: "shell", count: 1 } });
  ok(T(dn, { cmd: "node", snap: sPromptShell1 }) === null, "done with the same shell count → no decision");
  ok(T(dn, { cmd: "node", snap: sPrompt })?.substatus === null, "done, shell exits → substatus cleared");

  // A strong working snap still wins over a lingering shell substatus.
  const i2 = machine("idle", { substatus: { type: "shell", count: 1 } });
  const dw = T(i2, { cmd: "node", snap: sToolStrong });
  ok(dw && dw.state === "working" && dw.substatus.type === "tool", "idle(shell) + tool snap → working [tool]");
}

console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
