/**
 * Unit tests for detectState() using captured pane fixtures.
 *
 * Each .txt file in test-fixtures/state-detector/ is a captured tmux pane.
 * Expected results are declared here keyed by filename (without .txt).
 *
 * detectState() is a pure snapshot function — it reports what it sees.
 * When a thinking indicator is visible alongside a prompt, it returns
 * state:"working" with promptVisible:true. The temporal staleness logic
 * (content-change detection, debounce) lives in StateDetector._applySnap().
 *
 * Usage: node server/test-state-eval.js
 *
 * To add a new test case:
 *   1. Capture a tmux pane: tmux capture-pane -t <session> -p > server/test-fixtures/state-detector/<name>.txt
 *   2. Add an entry to EXPECTED below with the expected state and optional checks
 */

import { detectState, apiErrorReason, contextFromPane, claudeDialogHold } from "../../server/state-detector.js";
import { liveDialog } from "../../server/composer.js";
import { readFileSync, readdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(__dirname, "fixtures", "state-detector");

const EXPECTED = {
  // ── Thinking / streaming (no prompt visible) ──
  "thinking-high-effort":          { state: "working", substatus: { type: "thinking", duration: "2m 31s", tokens: "2.3k" } },
  "thinking-basic":                { state: "working", substatus: { type: "thinking" } },
  "thinking-with-tokens":          { state: "working", substatus: { type: "thinking", tokens: "1.2k" } },
  "thinking-thought-for":          { state: "working", substatus: { type: "thinking", tokens: "832" } },
  "working-thinking-no-prompt":    { state: "working", substatus: { type: "thinking", tokens: "856" } },
  "working-thinking-bare-no-prompt": { state: "working", substatus: { type: "thinking" } },
  "working-thinking-high-tokens":  { state: "working", substatus: { type: "thinking", tokens: "12.3k" } },
  "working-thinking-multiword-task": { state: "working", substatus: { type: "thinking" } },
  "working-thinking-multiword-bare": { state: "working", substatus: { type: "thinking" } },
  // Spinner separated from the composer by survey/queued/todo-HUD lines (the
  // 8-line window regression — idle-while-Booping, 2026-07-23):
  "working-thinking-pushed-out":   { state: "working", promptVisible: true, substatus: { type: "thinking", tokens: "2.5k" } },

  // ── Thinking with prompt visible (active or stale — _applySnap decides) ──
  "working-thinking-with-survey":            { state: "working", promptVisible: false, substatus: { type: "thinking" } },
  "idle-stale-thinking-above-prompt":        { state: "working", promptVisible: true, substatus: { type: "thinking" } },
  "idle-stale-thinking-with-survey":         { state: "working", promptVisible: true, substatus: { type: "thinking" } },
  "idle-stale-propagating-above-prompt":     { state: "working", promptVisible: true, substatus: { type: "streaming" } },

  // ── Tool execution ──
  "tool-waiting":                  { state: "working", substatus: { type: "tool", tool: "Read" } },
  "tool-bash-waiting":             { state: "working", substatus: { type: "tool", tool: "Bash" } },
  "working-tool-read":             { state: "working", substatus: { type: "tool", tool: "Read" } },
  "working-tool-edit":             { state: "working", substatus: { type: "tool", tool: "Edit" } },
  "working-tool-agent":            { state: "working", substatus: { type: "tool", tool: "Agent" } },

  // ── Propagating / Compacting (no prompt) ──
  "working-propagating":           { state: "working", substatus: { type: "streaming" } },
  "working-propagating-no-prompt": { state: "working", substatus: { type: "streaming" } },
  "working-compacting":            { state: "working", substatus: { type: "compacting" } },
  "working-compacting-no-prompt":  { state: "working", substatus: { type: "compacting" } },
  "working-compacting-progress-bar": { state: "working", substatus: { type: "compacting" } },

  // ── Background agents / shells ──
  "working-background-agents":             { state: "working", substatus: { type: "agents" } },
  "working-background-agents-with-prompt": { state: "working", substatus: { type: "agents" } },
  "working-shells":                        { state: "working", substatus: { type: "shell", count: 1 } },
  // A background shell at an EMPTY prompt is idle, not working (a dev server
  // left in a shell tab kept a Mac agent "working · 1 shell" for ten days); the
  // count survives as substatus so the deck still shows it.
  "idle-shells-chrome":                    { state: null, promptVisible: true, substatus: { type: "shell", count: 2 } },
  "idle-shell-still-running":              { state: null, promptVisible: true, substatus: { type: "shell", count: 1 } },
  // …and a permission dialog with a shell in the chrome is blocked, not working.
  "blocked-permission-with-shell":         { state: "blocked", blockReason: "Needs input" },
  // …and local agents sharing the chrome line with a shell still mean working.
  "working-local-agents-with-shell":       { state: "working", substatus: { type: "agents", count: 3 } },
  "working-dynamic-workflow":              { state: "working", substatus: { type: "agents" } },
  // The "Waiting for N background agents" line stays in the scrollback after the
  // agents end (prod 2026-10-28: a stopped session read "working · agents" for 20 h).
  // A report ("⏺ Agent … finished" / "› Message from @…") BELOW the last waiting
  // line ends the wait: the prompt is idle, an error under it is the block …
  "idle-waiting-line-agent-finished":      { state: null, promptVisible: true },
  "blocked-context-full-after-agents":     { state: "blocked", blockReason: "Context full" },
  // … while a waiting line with nothing under it is still the wait (stale with the
  // prompt visible: the content-change gate in nextState decides, like a spinner),
  // and a waiting line REDRAWN under one agent's report means the others are out.
  "working-background-agents-spinner-prompt": { state: "working", promptVisible: true, substatus: { type: "agents" } },
  "working-background-agents-one-finished":   { state: "working", promptVisible: true, substatus: { type: "agents" } },
  // claude's own prose about its agents ("● Agent 1 finished; agent 2 is still …")
  // is not the report — the rendered report is `⏺ Agent "<name>" finished · <dur>`
  "working-agents-narration-finished":        { state: "working", promptVisible: true, substatus: { type: "agents" } },
  "working-local-agents":                  { state: "working", substatus: { type: "agents" } },
  // the box's top border carries the session's name ("──── refactor-auth ────")
  "working-local-agents-labelled-box":     { state: "working", substatus: { type: "agents" } },
  "working-task-progress":                 { state: "working", substatus: { type: "agents" } },

  // ── Long-running tool (Running…) ──
  "working-bash-running-with-prompt": { state: "working", promptVisible: true, substatus: { type: "tool", tool: "Bash" } },
  "working-bash-running-no-prompt":  { state: "working", substatus: { type: "tool", tool: "Bash" } },

  // ── Broad fallback ──
  "working-broad-fallback":        { state: "working", substatus: { type: "thinking" } },

  // ── API retry in progress (auth conflict → retry loop; thinking timer frozen) ──
  // Must win over the stale "Wandering…" spinner above the prompt so a retrying
  // agent reads as working, not idle.
  "working-retrying-api":          { state: "working", promptVisible: true, substatus: { type: "retrying" } },
  // the generic head "API error · Retrying in 3s · attempt 1/10" (what the first attempts
  // render unless rate-limit / network-down / SSL metadata is present): no hard status
  // named → still working (retrying), not blocked
  "working-retry-banner-generic":  { state: "working", promptVisible: true, substatus: { type: "retrying" } },
  // final-attempt variant without an attempt count: "· retrying once, waiting up to 1m"
  "working-retry-no-response":     { state: "working", promptVisible: true, substatus: { type: "retrying" } },
  // stalled connection: "Waiting for API response · will retry in 1m · check your network"
  "working-retry-stalled":             { state: "working", promptVisible: true, substatus: { type: "retrying" } },
  // opted-in lower-priority wait: "… · next try in 5m · attempt 2 · esc to interrupt"
  "working-retry-low-priority":        { state: "working", promptVisible: true, substatus: { type: "retrying" } },

  // ── Idle (prompt visible, NO working indicators in above window) ──
  "idle-at-prompt":                        { state: null },
  "idle-prompt-with-user-text":            { state: null },
  "idle-survey-above-prompt":              { state: null },
  "idle-recap-above-prompt":               { state: null },
  "idle-cooked-summary":                   { state: null },
  "idle-100pct-context":                   { state: null },
  // bare "429" in conversation text (PR/issue ids) is not an API error (canary, 2026-09-12)
  "idle-429-in-conversation":              { state: null },
  // the same error strings QUOTED mid-sentence in the agent's answer, or inside a tool's
  // output (⎿ block) are not Claude's own API error — line-anchored rule (2026-09-12)
  "idle-api-error-quoted-in-prose":        { state: null },
  "idle-api-error-in-tool-output":         { state: null },
  // a retry banner QUOTED in prose (no leading ✻/⎿ glyph) is neither retrying nor blocked
  "idle-retry-banner-quoted-in-prose":     { state: null },
  // the same banner text echoed by a tool (⎿ / 5-space continuation) is not the banner
  "idle-retry-banner-in-tool-output":      { state: null },
  // the error heads as ordinary words at line start ("API Error handling is now covered")
  // — every head carries its rendered delimiter ("API Error: ", "Not logged in ·",
  // "high demand for ", "usage limits" ≠ "usage limit ·"), so a summary sentence does not count
  "idle-error-words-in-summary":           { state: null },
  // a /goal pause for a non-API reason (hook ended the turn) is not an API error
  "idle-goal-paused-hook":                 { state: null },

  // ── Blocked: needs input ──
  "blocked-needs-input":               { state: "blocked", blockReason: "Needs input" },
  "blocked-plan-approval":             { state: "blocked", blockReason: "Needs input" },
  "blocked-permission-allow-deny":     { state: "blocked", blockReason: "Needs input" },
  "blocked-selection-4options":        { state: "blocked", blockReason: "Needs input" },
  "blocked-dialog-bash-v2": { state: "blocked", blockReason: "Needs input" },
  // claude 2.1.269's /model picker with an option it marks "(disabled)" (prod 2026-11-27, video-gen)
  "blocked-dialog-model-disabled": { state: "blocked", blockReason: "Needs input" },
  // claude's "Ask rule … overrides auto mode" permission with the user's own ❯ line scrolled off:
  // the tool's "⎿ Waiting…" above the dialog is waiting for this answer, not work (prod 2026-11-13)
  "blocked-dialog-ask-rule": { state: "blocked", blockReason: "Needs input" },
  // a dialog QUOTED in claude's output with a tool running under it, no prompt line visible: transcript, not a question
  "working-quoted-dialog": { state: "working" },
  "blocked-dialog-bash-amend": { state: "blocked", blockReason: "Needs input" },
  "blocked-dialog-write-v2": { state: "blocked", blockReason: "Needs input" },
  "blocked-dialog-webfetch-v2": { state: "blocked", blockReason: "Needs input" },
  "blocked-dialog-question-v2": { state: "blocked", blockReason: "Needs input" },
  "blocked-dialog-plan-v2": { state: "blocked", blockReason: "Needs input" },
  "blocked-dialog-trust-folder": { state: "blocked", blockReason: "Needs input" },
  "blocked-do-you-want-to-proceed":    { state: "blocked", blockReason: "Needs input" },
  "blocked-prompt-editor":             { state: "blocked", blockReason: "Needs input" },

  // ── Blocked: API error — blockReason says what to DO (2026-09-29): "Login needed" /
  // "Usage limit" / "Model unavailable" / transient "API error" (see apiErrorReason) ──
  "blocked-rate-limit":                { state: "blocked", blockReason: "Usage limit" },
  // assistant-rendered "● API Error: 429 {…rate_limit_error…}" — how Claude Code actually
  // shows a failed call (its own isApiErrorMessage test is text.startsWith("API Error"))
  "blocked-api-429-message":           { state: "blocked", blockReason: "Usage limit" },
  // macOS renders the message bullet as ⏺ (U+23FA) instead of ● — same anchor
  "blocked-api-error-mac-bullet":      { state: "blocked", blockReason: "API error" },
  // client-composed billing / auth failures (v2.1.269 renders these as the message text)
  "blocked-credit-balance":            { state: "blocked", blockReason: "Usage limit" },
  "blocked-invalid-api-key":           { state: "blocked", blockReason: "Login needed" },
  "blocked-not-logged-in":             { state: "blocked", blockReason: "Login needed" },
  "blocked-gateway-auth":              { state: "blocked", blockReason: "Login needed" },
  "blocked-foundry-auth":              { state: "blocked", blockReason: "Login needed" },
  // "Gateway refused the request" is ordinary English: an agent's own sentence ending
  // with it (no " · credentials …" tail) must not read as an auth error (Opus review);
  // like the other in-prose fixtures the snapshot is undetermined (null), never blocked.
  "idle-gateway-prose":                { state: null },
  "blocked-request-timed-out":         { state: "blocked", blockReason: "API error" },
  // (2026-09-15 review of d88d9f5) forms the client emits that d88d9f5 missed
  "blocked-request-timed-out-env":     { state: "blocked", blockReason: "API error" },
  "blocked-shared-budget":             { state: "blocked", blockReason: "Usage limit" },
  "blocked-out-of-credits":            { state: "blocked", blockReason: "Usage limit" },
  "blocked-org-out-of-credits":        { state: "blocked", blockReason: "Usage limit" },
  "blocked-org-credit-cap":            { state: "blocked", blockReason: "Usage limit" },
  "blocked-model-unavailable-wrapped-50": { state: "blocked", blockReason: "Model unavailable" },
  "blocked-goal-paused-wrapped-45":    { state: "blocked", blockReason: "Usage limit" },
  // prose that starts with "API Error" but is not the renderer's "API Error: " form
  "idle-api-error-prose-no-colon":     { state: null },
  "idle-api-error-paren-in-prose":     { state: null },
  "idle-model-unavailable-in-prose":   { state: null },
  "blocked-high-demand":               { state: "blocked", blockReason: "API error" },
  // retry banner whose head names a hard status ("529 Overloaded · Retrying in 8s …"):
  // the user should see the block, not a green "retrying"
  "blocked-retry-banner-529":          { state: "blocked", blockReason: "API error" },
  // longer delays are formatted "1m 30s" / "5m", not seconds
  "blocked-retry-banner-minutes":      { state: "blocked", blockReason: "API error" },
  // the server's message text can itself contain "·"
  "blocked-retry-banner-dot-in-message": { state: "blocked", blockReason: "Usage limit" },
  // narrow pane: the head is truncated to ≥10 chars with "…" before the retry suffix
  "blocked-retry-banner-truncated-head": { state: "blocked", blockReason: "Usage limit" },
  // a mid-stream (SSE) failure has no HTTP status, so the formatted head is the bare
  // message ("Overloaded") — any non-generic head counts, not just "<status> …"
  "blocked-retry-banner-overloaded-stream": { state: "blocked", blockReason: "API error" },
  // delays of five minutes and up show the most significant unit only ("1h", "1d")
  "blocked-retry-banner-hours":        { state: "blocked", blockReason: "API error" },
  "blocked-overloaded":                { state: "blocked", blockReason: "API error" },
  "blocked-api-500":                   { state: "blocked", blockReason: "API error" },
  "blocked-no-healthy-deployments":    { state: "blocked", blockReason: "Model unavailable" },
  "blocked-model-issue":               { state: "blocked", blockReason: "Model unavailable" },
  // narrow pane (50 cols): the renderer wraps the message at a space, so the head's
  // delimiter " (" lands on the next line — end-of-line stands in for it
  "blocked-model-issue-wrapped":       { state: "blocked", blockReason: "Model unavailable" },
  // 45 cols: the head itself wraps ("… the selected" / "  model (…)"); the bullet line is
  // re-joined with its 2-space continuation lines before the head is tested
  "blocked-model-issue-wrapped-45":    { state: "blocked", blockReason: "Model unavailable" },
  // /goal notice, prefixed by a goal-spinner frame (∴ ∷ ∵): the API-caused pauses count
  "blocked-goal-paused-rate-limited":  { state: "blocked", blockReason: "Usage limit" },
  // claude's subscription / model limit heads, full screens (the line above an empty ❯
  // box). Wording from claude's own isApiErrorMessage records: "You've hit your session
  // limit · resets <time> (UTC)" (2.1.170-2.1.304), "…your 5-hour limit · …" (2.1.323),
  // "…your Fable limit · resets <date>, <time> (UTC). /model to switch models."
  // (2.1.323-2.1.333); "You've hit your usage limit" and the two /goal "usage limit
  // reached · continues automatically when it resets" / "· send a message after it
  // resets to continue automatic retries" are strings of the 2.1.357 bundle. Everything
  // else on these screens is invented. Which of them arm the outbox's timed send is
  // test-outbox 0b.
  "blocked-session-limit":             { state: "blocked", blockReason: "Usage limit" },
  // the composer border wider than the pane wraps onto a second row (an 80-column pane): still above the composer
  "blocked-session-limit-wrapped-border": { state: "blocked", blockReason: "Usage limit" },
  // between the message and the composer: a turn-duration line whose verb is not ASCII, a
  // finished background agent and its "⎿  1 background shell" row
  "blocked-session-limit-turn-time-unicode": { state: "blocked", blockReason: "Usage limit" },
  "blocked-session-limit-agent-finished": { state: "blocked", blockReason: "Usage limit" },
  "blocked-5hour-limit":               { state: "blocked", blockReason: "Usage limit" },
  "blocked-fable-limit":               { state: "blocked", blockReason: "Usage limit" },
  "blocked-usage-limit-bare":          { state: "blocked", blockReason: "Usage limit" },
  "blocked-goal-paused-usage-limit":   { state: "blocked", blockReason: "Usage limit" },
  "blocked-goal-paused-usage-limit-send": { state: "blocked", blockReason: "Usage limit" },
  // …a reply quoting the line (indented under its bullet) and the line above a later
  // prompt that answered it are not the block
  "idle-session-limit-quoted":         { state: null },
  "idle-session-limit-answered":       { state: null },
  // …nor a "You've hit your … limit" without claude's ● bullet: a reply's 2-space
  // continuation line quoting it, a lone reply line, or a draft in the composer box
  "idle-session-limit-continuation":   { state: null },
  "idle-usage-limit-reply-line":       { state: null },
  "idle-session-limit-draft":          { state: null },
  // "✻ Worked for 4s · done 6:01 PM" under it: current claude ends a model REPLY with that
  // line, so a reply that is the limit sentence must not read blocked. Pinned on purpose
  // until a real limit screen is captured (every usage-limit fixture here is synthetic).
  "idle-session-limit-turn-done":      { state: null },
  // the window is full: claude refuses the turn locally ("<synthetic>" record) and draws
  // "⎿  Context limit reached · /compact or /clear to continue" or "Prompt is too long";
  // "Context full", never "Usage limit" (the text carries "limit reached")
  "blocked-prompt-too-long":           { state: "blocked", blockReason: "Context full" },
  // …but the phrases as tool output (an agent grepping its logs — a ⎿ line is tool
  // output unless it carries claude's full "· /compact or /clear" suffix on the ⎿
  // line itself) or quoted in prose are not the block
  "idle-context-limit-in-tool-output": { state: null },
  // …and even the byte-exact banner under a tool-call bullet ("● Bash(cat fixture)")
  // is that tool's output (findApiError: underToolCall) — the real one never is
  "idle-context-banner-in-tool-output": { state: null },
  "idle-prompt-too-long-in-prose":     { state: null },

  // ── Inconclusive (no prompt, no recognized indicators) ──
  "inconclusive-mid-output":           { state: "inconclusive" },
  "inconclusive-empty-pane":           { state: "inconclusive" },

  // ── Alt-screen / full-screen TUI (pass altScreen:true) ──
  // A file buffer whose text would otherwise trip blocked heuristics ("Do you
  // want to proceed", numbered "Allow" options) must NOT be read as blocked.
  "altscreen-vim-edit":     { input: { altScreen: true }, state: "working", substatus: { type: "editor" } },
  // Claude's own prompt editor (vi on claude-prompt-*.md) → waiting for the user.
  "altscreen-prompt-editor": { input: { altScreen: true }, state: "blocked", blockReason: "Needs input" },

  // ── Reply text that quotes claude's status rows (synthetic screens) ──
  // Footer forms ("· 2 local agents", "◯ … N/M agents done") count only below
  // the input box's lower rule; "N shells / local agents still running" only as
  // the run of rows right above the box; thinking / compacting / propagating
  // only as a row starting with claude's spinner glyph (compacting/propagating
  // also bare at column 0). substatus: null = no shell substatus either.
  "idle-reply-mentions-local-agents":   { state: null, promptVisible: true, substatus: null },
  "idle-reply-still-running":           { state: null, promptVisible: true, substatus: null },
  "idle-reply-task-line":               { state: null, promptVisible: true, substatus: null },
  "idle-reply-bullet-ellipsis-cjk":     { state: null, promptVisible: true, substatus: null },
  "idle-reply-tool-ellipsis":           { state: null, promptVisible: true, substatus: null },
  "idle-reply-compacting-prose":        { state: null, promptVisible: true, substatus: null },
  "idle-reply-local-agents-narrow-40":  { state: null, promptVisible: true, substatus: null },
  "idle-reply-cjk-narrow-40":           { state: null, promptVisible: true, substatus: null },
};

let passed = 0;
let failed = 0;
let skipped = 0;

const files = readdirSync(FIXTURES_DIR).filter(f => f.endsWith(".txt")).sort();

for (const file of files) {
  const name = file.replace(/\.txt$/, "");
  const expected = EXPECTED[name];

  if (!expected) {
    console.log(`  ? SKIP: ${name} (no expected result defined)`);
    skipped++;
    continue;
  }

  const content = readFileSync(join(FIXTURES_DIR, file), "utf-8");
  const lines = content.split("\n");
  const result = detectState(lines, expected.input || {});

  let ok = true;
  const errors = [];

  // Check state
  if (result.state !== expected.state) {
    ok = false;
    errors.push(`state: expected "${expected.state}", got "${result.state}"`);
  }

  // Check promptVisible if specified
  if (expected.promptVisible !== undefined && !!result.promptVisible !== expected.promptVisible) {
    ok = false;
    errors.push(`promptVisible: expected ${expected.promptVisible}, got ${!!result.promptVisible}`);
  }

  // Check blockReason if specified
  if (expected.blockReason && result.blockReason !== expected.blockReason) {
    ok = false;
    errors.push(`blockReason: expected "${expected.blockReason}", got "${result.blockReason}"`);
  }

  // Check substatus fields if specified (null = none at all)
  if (expected.substatus === null && result.substatus) {
    ok = false;
    errors.push(`substatus: expected null, got ${JSON.stringify(result.substatus)}`);
  }
  if (expected.substatus) {
    if (!result.substatus) {
      ok = false;
      errors.push(`substatus: expected ${JSON.stringify(expected.substatus)}, got null`);
    } else {
      for (const [key, val] of Object.entries(expected.substatus)) {
        if (result.substatus[key] !== val) {
          ok = false;
          errors.push(`substatus.${key}: expected "${val}", got "${result.substatus[key]}"`);
        }
      }
    }
  }

  if (ok) {
    const pv = result.promptVisible ? " (promptVisible)" : "";
    const detail = result.substatus ? ` [${result.substatus.type}${result.substatus.tool ? `: ${result.substatus.tool}` : ""}]` : "";
    console.log(`  ✓ ${name} → ${result.state || "idle"}${detail}${pv}`);
    passed++;
  } else {
    console.log(`  ✗ FAIL: ${name}`);
    for (const e of errors) console.log(`      ${e}`);
    failed++;
  }
}

// A pane not yet full: blank rows under the content change nothing (the tail
// window counts from the last drawn row — before, 15 blank rows hid an API error).
{
  console.log("\n[blank rows under the content]");
  let bad = 0;
  for (const f of files) {
    const exp = EXPECTED[f.replace(/\.txt$/, "")];
    if (!exp || exp.input) continue;
    const lines = readFileSync(join(FIXTURES_DIR, f), "utf-8").split("\n");
    const a = detectState(lines), b = detectState([...lines, ...Array(30).fill("")]);
    if ((a.state ?? null) !== (b.state ?? null) || a.blockReason !== b.blockReason) { bad++; console.log(`  ✗ FAIL: ${f} + 30 blank rows → ${b.state} ${b.blockReason ?? ""} (alone ${a.state} ${a.blockReason ?? ""})`); }
  }
  if (!bad) { console.log("  ✓ every fixture reads the same with 30 blank rows under it"); passed++; } else failed += bad;
}

// What a later turn superseded is not live: an API error above a later "❯ try
// again" and a reply quoting a dialog question above the composer read at-prompt,
// with or without blank rows under them (astra25: the drawn-row tail reached them).
{
  console.log("\n[superseded text is not live]");
  const box = ["", "─".repeat(60), "❯ ", "─".repeat(60), "  ⏵⏵ bypass permissions on (shift+tab to cycle)"];
  const oldErr = ["❯ run the tests", "● API Error: 500 {\"type\":\"error\",\"error\":{\"type\":\"api_error\",\"message\":\"Internal server error\"}}", "", "❯ try again", "", "● All 12 tests pass.", ...box];
  const liveErr = ["❯ run the tests", "", "● All 12 tests pass.", "", "❯ try again", "● API Error: 500 {\"type\":\"error\",\"error\":{\"type\":\"api_error\",\"message\":\"Internal server error\"}}", ...box];
  const quoted = ["❯ what does claude ask before a command?", "", "● It shows a dialog headed \"Do you want to proceed?\" with numbered options.", ...box];
  for (const [lines, want, label] of [[oldErr, null, "an API error above a later prompt"], [liveErr, "blocked", "an API error under the last prompt"], [quoted, null, "a reply quoting \"Do you want to proceed?\""]]) {
    for (const pad of [0, 3, 20]) {
      const r = detectState([...lines, ...Array(pad).fill("")]);
      if ((r.state ?? null) === want) { console.log(`  ✓ ${label} + ${pad} blank rows → ${r.state ?? "at prompt"}${r.blockReason ? ` · ${r.blockReason}` : ""}`); passed++; }
      else { console.log(`  ✗ FAIL: ${label} + ${pad} blank rows → ${r.state} ${r.blockReason ?? ""} (want ${want})`); failed++; }
    }
  }
}

// The live rows win over stale ones, the composer is found by its structure and
// claude's banner / wait rows only count as the complete shapes claude draws,
// directly above the input box (review 2026-12-24: Codex #1 #3 #4 #7 #8, Opus O2 O5).
{
  console.log("\n[live rows, composer by structure]");
  const R = "─".repeat(60);
  const fx = (n) => readFileSync(join(FIXTURES_DIR, `${n}.txt`), "utf-8").split("\n");
  const survey = ["● How is Claude doing this session? (optional)", "  1: Bad    2: Fine   3: Good   0: Dismiss"];
  const localAgents = fx("working-local-agents");
  const bi = localAgents.findIndex((l) => /local agents still running/.test(l));
  const bash = fx("blocked-dialog-bash-v2").map((l) => l.split("rm -f zz.txt").join("echo · 2 local agents"));
  const isRule = (l) => /^─+$/.test(l.trim());
  const pushed = fx("working-thinking-pushed-out");
  // the composer's ❯ row: the lowest ❯ row with a rule within 2 rows above it
  const composerAt = (L) => { for (let i = L.length - 1; i > 0; i--) if (/^❯(?!\s+\d+\.)/.test(L[i].trim()) && L.slice(Math.max(0, i - 2), i).some(isRule)) return i; return -1; };
  const bang = (L) => { const p = composerAt(L); return L.map((l, i) => (i === p ? l.replace("❯", "!") : l)); };
  const noLower = (L) => { const p = composerAt(L); const j = L.findIndex((l, i) => i > p && isRule(l)); return L.filter((_, i) => i !== j); };
  const withImage = (L) => { const p = composerAt(L); return [...L.slice(0, p - 1), "  [Image #1] (↑ to select)", ...L.slice(p - 1)]; };
  const trimmed = (L) => { const a = [...L]; while (a.length && !a[a.length - 1].trim()) a.pop(); return a; };
  const fetchDlg = ["❯ fetch the page", "● Fetch(https://example.com)", R, " Fetch", "", " Do you want to allow Claude to fetch this content?", " ❯ 1. Yes", "   2. Yes, and don't ask again for example.com", "   3. No, and tell Claude what to do differently (esc)", "", R, "  ⏵⏵ bypass permissions on (shift+tab to cycle)"];
  const perm = fx("blocked-permission-with-shell").map((l) => l.replace("· 1 shell", "· 2 shells · 1 local agent"));
  const cases = [
    // [lines, want state, want substatus type (null = none), label]
    [["✻ Thinking… (9s)", ...fx("working-background-agents-spinner-prompt")], "working", "agents", "#1 an old thinking row above a live \"Waiting for N background agents\" wait"],
    [["✻ Thinking… (9s)", "● started two reviewers", "", R, "❯ ", R, "  Opus 4.8  |  ctx [███░░░░░░░] 35% (200k)  · 2 local agents"], "working", "agents", "#1 an old thinking row above a live local-agent footer"],
    [["❯ run", "  2 local agents still running", "────────", "bypass permissions"], "working", "agents", "#3 a historical ❯ row is not the composer (banner above the box)"],
    [["● hi", "", R, "❯ ", R, "  ⏵⏵ bypass permissions on", "❯ ◯ review 2/3 agents done · 3m 12s"], "working", "agents", "#3 a selected task row under a real box is footer, not the prompt"],
    [bash, "blocked", null, "#4 a dialog at the bottom whose command reads \"echo · 2 local agents\""],
    [["● Status:", "  2 local agents still running yesterday.", "", R, "❯ ", R, "  ⏵⏵ bypass permissions on"], null, null, "#7 reply text \"… still running yesterday.\" above the box is no banner"],
    [["● My test uses Waiting for 2 background agents to finish.", "", R, "❯ ", R, "  ⏵⏵ bypass permissions on"], null, null, "#7 a wait line quoted mid-sentence is no wait"],
    [["  Waiting for 2 background agents to finish.", "", R, "❯ ", R, "  ⏵⏵ bypass permissions on"], null, null, "#7 a wait line ending in a full stop is prose"],
    [["● hi", "", "❯ fix the bug", "  · 1 local agent is enough"], null, null, "#7 a draft's continuation row is not footer (no rules)"],
    [[...localAgents.slice(0, bi + 1), "", ...survey, "", ...localAgents.slice(bi + 1)], "working", "agents", "#8 the survey between the banner and the box"],
    [["● Tip below", "  1 shell still running", " Tip: press ctrl+b to run in the background", "", R, "❯ ", R, "  ⏵⏵ bypass permissions on"], null, "shell", "#8 a Tip row between the banner and the box"],
    [["● hi", "", R, "❯ ", R, "◯ refactor-auth-module 2/3", "  agents done · 3m 12s"], "working", "agents", "narrow pane: the task row's count wrapped onto the next row"],
    [["● done", "", "  2 local agents still running"], "working", "agents", "narrow pane: a banner with no rules drawn"],
    [["● done", "", "  2 local agents still running · ↓ to manage", "", R, "❯ ", R], "working", "agents", "a banner with a \"· …\" suffix"],
    [["● done", "", "✻ Waiting for 2 background agents to finish (esc to interrupt)", "", R, "❯ ", R], "working", "agents", "a wait line with a parenthesised suffix"],
    [perm, "blocked", null, "O5 a permission question over a footer with \"· 2 shells · 1 local agent\""],
    // re-review 2026-12-24 #1: claude's mode line under the box carries "shift+tab"; a
    // multi-line draft's ❯ row + continuation is a draft, never an unnumbered option list
    [["● done", "", R, "❯ fix the parser", "  add tests", R, "  ⏵⏵ bypass permissions on (shift+tab to cycle)"], null, null, "R1 a 2-line draft over the bypass mode line"],
    [["● Bash(make)", "  ⎿  Running… (3s)", "", R, "❯ fix the parser", "  add tests", R, "  ⏵⏵ bypass permissions on (shift+tab to cycle)"], "working", "tool", "R1 the same draft with a tool running above"],
    [["✻ Thinking… (3s · 12 tokens)", "", R, "❯ fix the parser", "  add tests", R, "  ⏵⏵ bypass permissions on (shift+tab to cycle)"], "working", "thinking", "R1 the same draft under a thinking spinner"],
    [["● done", "", R, "❯ fix the parser", "  add tests", "  and docs", R, "  ⏸ plan mode on (shift+tab to cycle)"], null, null, "R1 a 3-line draft over the plan mode line"],
    [["● done", "", R, "❯ fix the parser", "  add tests", "  ⏵⏵ bypass permissions on (shift+tab to cycle)"], null, null, "R1 no lower rule: the draft over the mode line"],
    [fx("idle-prompt-with-user-text").filter((l, i, a) => !(isRule(l) && i === a.length - 3)), null, null, "R1 idle-prompt-with-user-text without its lower rule"],
    [["● Next task", "", R, "❯ fix the parser", "  add tests", R, "  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents"], null, null, "R1 a draft over the auto mode line"],
    // #2: todo rows and the queued-notice pair between a live wait / banner and the box
    [pushed.map((l) => (/Booping/.test(l) ? "✻ Waiting for 2 background agents to finish" : l)), "working", "agents", "R2 a wait above the survey, the queued notice and the todo rows"],
    [pushed.map((l) => (/Booping/.test(l) ? "  2 local agents still running" : l)), "working", "agents", "R2 a banner above the survey, the queued notice and the todo rows"],
    [["✻ Waiting for 1 background agent to finish", "", "  ⎿  ◻ write the parser", "     ✔ read the spec", "     ◻ a long task that wraps", "       onto the next row", "", R, "❯ ", R], "working", "agents", "R2 a ⎿ todo list with a wrapped row"],
    [["✻ Waiting for 2 background agents to finish", "  ⎿  Agent \"a\" finished", "", R, "❯ ", R], null, null, "R2 an indented report under the wait ends the run (the wait is over)"],
    [["  2 local agents still running", "  some reply text", "", R, "❯ ", R], null, null, "R2 an indented row with no todo row under it ends the run"],
    // #8: the banner read on its trimmed row, claude's `!` bash-mode prompt as the
    // composer, the footer with no lower rule drawn, an image attachment row
    [localAgents.map((l) => l + "\r"), "working", "agents", "R8 working-local-agents with a CR on every row"],
    [localAgents.map((l) => (/local agents still running/.test(l) ? l + "   " : l)), "working", "agents", "R8 the banner row with trailing blanks"],
    ...["working-background-agents-with-prompt", "working-background-agents-spinner-prompt", "working-background-agents-one-finished", "working-agents-narration-finished"]
      .map((n) => [bang(fx(n)), "working", "agents", `R8 ${n} at the ! bash-mode prompt`]),
    [bang(fx("idle-shells-chrome")), null, "shell", "R8 idle-shells-chrome at the ! bash-mode prompt"],
    [noLower(fx("idle-shells-chrome")), null, "shell", "R8 idle-shells-chrome without the lower rule"],
    [noLower(fx("working-task-progress")), "working", "agents", "R8 working-task-progress without the lower rule"],
    [noLower(fx("working-local-agents-with-shell")), "working", "agents", "R8 working-local-agents-with-shell without the lower rule"],
    [withImage(fx("working-background-agents-with-prompt")), "working", "agents", "R8 an image attachment row between the wait and the box"],
    [["● done", "", R, "! ls", R, "  ! for bash mode"], null, null, "R8 a ! bash-mode prompt holding a command is at the prompt"],
    // re-check of 2083f8a #1: a dialog with claude's chrome (a rule, the statusline,
    // the mode line) drawn under its last option / hint is still the live dialog
    [[...trimmed(fx("blocked-dialog-ask-rule")), R, "  ⏸ plan mode on (shift+tab to cycle)"], "blocked", null, "R9 ask-rule dialog over a rule + the plan mode line"],
    [[...trimmed(fx("blocked-selection-4options")), R, "  ⏸ plan mode on (shift+tab to cycle)"], "blocked", null, "R9 4-option selection over a rule + the plan mode line"],
    [fetchDlg, "blocked", null, "R9 a Fetch dialog over a blank row, a rule and the mode line"],
    [[...fetchDlg.slice(0, -1), "  Opus 4.8  |  ctx [███░░░░░░░] 35% (200k)", "  ⏵⏵ bypass permissions on (shift+tab to cycle)"], "blocked", null, "R9 the Fetch dialog over a rule, the statusline and the mode line"],
    // #2: a draft over the mode line and the task HUD, no lower rule
    [[R, "❯ fix tests", "  ⏵⏵ bypass permissions on (shift+tab to cycle)", "  ↑/↓ to select · Enter to view"], null, null, "R9 a draft over the mode line and the task HUD row, no lower rule"],
    // #5: claude's todo rows only in the shapes claude draws them (column 0, or the
    // ⎿-led block at indent 5); an [Image #N] row only directly above the box
    [["● The log from yesterday ended with", "  2 local agents still running", "  ✔ Tests passed", "    Both agents exited.", "", R, "❯ ", R], null, null, "R9 reply text quoting a banner over an indented ✔ row is no banner"],
    [["● Summary:", "  2 local agents still running", "  ☐ write tests", "", R, "❯ ", R], null, null, "R9 an indented ☐ reply bullet right above the box ends the run"],
    [["● Here is the screenshot:", "  2 local agents still running", "  [Image #1]", "", " Tip: press ctrl+b to run in the background", "", R, "❯ ", R], null, null, "R9 an [Image #1] reply row away from the box is no attachment row"],
    [["  2 local agents still running", "  ⎿  ◻ write the parser", "     ✔ read the spec", "", R, "❯ ", R], "working", "agents", "R9 the ⎿-led todo block between a banner and the box"],
    [["  2 local agents still running", "     ✔ read the spec", "", R, "❯ ", R], null, null, "R9 indent-5 todo rows with no ⎿ row above them end the run"],
    // #7: the ! composer only at the box's own column; the no-lower-rule footer
    // starts at a footer-shaped row, never on a draft's continuation row
    [["● old", R, "  ! ls", R, "● reply", "  2 local agents still running", "", R, "❯ ", "  ⏵⏵ bypass permissions on (shift+tab to cycle)"], "working", "agents", "R9 an old indented `! ls` between two rules is not the composer"],
    [["● old", R, "! ls", R, "✢ Spelunking… (32s · ↓ 1k tokens)", "", R, "❯ ", "  ⏵⏵ bypass permissions on (shift+tab to cycle)"], "working", "thinking", "R9 an old `! ls` box above a live box with no lower rule is not the composer"],
    [["● hi", "", R, "❯ fix the bug", "  · 1 local agent is enough"], null, null, "R9 a draft continuation with a \"· 1 local agent\" phrase, no lower rule"],
    [["● hi", "", R, "❯ fix the bug", "  more of the draft", "  Opus 4.8  |  ctx [███░░░░░░░] 35% (200k)  · 2 local agents"], "working", "agents", "R9 no lower rule: the statusline under a draft is still read"],
    // re-check of 7d5bae7 #1: the input box holding a draft is at the prompt —
    // a last row with a hint token, a pasted menu under the draft's first row
    // (status + mode footer under the box), the same mid-turn under a spinner
    [["● Done.", R, "❯ two things:", "  rename the file", "  and bind ctrl+g to open it", R, "  ⏵⏵ accept edits on (shift+tab to cycle)"], null, null, "R10 a draft whose last row says ctrl+g"],
    [[R, "❯ explain this menu", "  ❯ 1. Yes", "    2. No", "    3. Always", R, "  Opus 5 | ctx [####] 40%", "  ⏵⏵ accept edits on (shift+tab to cycle)"], null, null, "R10 a draft quoting a 3-option menu"],
    [["✻ Thinking… (12s · 300 tokens)", "", R, "❯ explain this menu", "  ❯ 1. Yes", "    2. No", "    3. Always", R, "  Opus 5 | ctx [####] 40%", "  ⏵⏵ accept edits on (shift+tab to cycle)"], "working", "thinking", "R10 the menu draft typed mid-turn under a spinner"],
    [[R, "❯ explain this menu", "  it says:", "  ❯ 1. Yes", "    2. No", "    3. Always", R, "  ⏵⏵ accept edits on (shift+tab to cycle)"], null, null, "R10 the menu quoted under the draft's second row (selection row in the bottom 5)"],
    // the bang composer under a quoted list
    [["● Options were:", "  ❯ 1. Yes", "    2. No", "", R, "! ls", R, "  ! for bash mode"], null, null, "R10 `! ls` with a quoted list above"],
    [["● Options were:", "❯ 1. Yes", "  2. No", "", R, "! ls", "  ! for bash mode"], null, null, "R10 `! ls` with no lower rule, a quoted list right above"],
    // #4: claude's todo block in its other shapes between a wait / banner and the box
    // (synthetic screens)
    [["✻ Waiting for 1 background agent to finish", "", "  ⎿  ◻ write the parser", "     ✔ read the spec", "     … +4 pending, 2 completed", "", R, "❯ ", R], "working", "agents", "R10 a ⎿ todo block ending in its \"… +4 pending\" row"],
    [["  2 shells still running", "  ⎿  ◻ write the parser", "     ◻ a long task that wraps", "        onto the next row", "", R, "❯ ", R], null, "shell", "R10 a ⎿ todo block with an indent-8 continuation under a shells banner (idle, the shell counted)"],
    [["✻ Waiting for 2 background agents to finish", "  ⎿  ◻ write the parser", "", "     ✔ read the spec", "", R, "❯ ", R], "working", "agents", "R10 a ⎿ todo block with one blank row inside"],
    [["✻ Waiting for 2 background agents to finish", "  ⎿  ◻ write the parser", "", "", "     ✔ read the spec", "", R, "❯ ", R], null, null, "R10 two blank rows inside the block end the run"],
    [["✻ Waiting for 2 background agents to finish", "     … +4 pending, 2 completed", "", R, "❯ ", R], null, null, "R10 a \"… +4\" row with no ⎿ row above it ends the run"],
  ];
  // the draft × footer matrix and every dialog fixture with chrome appended
  // (re-check of 2083f8a #1 #2): drafts read at the prompt, dialogs blocked
  {
    const drafts = [["❯ fix tests"], ["❯ fix the parser so that it handles", "  wrapped rows too"], ["❯ steps:", "  1. fix tests", "  2. add docs"]];
    const footers = [[], ["  ⏵⏵ bypass permissions on (shift+tab to cycle)"], ["  ⏸ plan mode on (shift+tab to cycle)"], ["  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents"], ["  ⏵⏵ accept edits on (shift+tab to cycle)"],
      ["  Opus 4.8  |  ctx [███░░░░░░░] 35% (200k)", "  ⏵⏵ bypass permissions on (shift+tab to cycle)"], ["  ⏵⏵ bypass permissions on (shift+tab to cycle)", "  ↑/↓ to select · Enter to view"]];
    for (const d of drafts) for (const [fi, f] of footers.entries()) for (const lower of [true, false]) {
      cases.push([["● done", "", R, ...d, ...(lower ? [R] : []), ...f], null, null, `R9 matrix: draft "${d[0]}"${d.length > 1 ? ` +${d.length - 1}` : ""} over footer ${fi} ${lower ? "with" : "without"} the lower rule`]);
    }
    for (const n of ["blocked-dialog-ask-rule", "blocked-dialog-bash-amend", "blocked-dialog-bash-v2", "blocked-dialog-model-disabled", "blocked-dialog-plan-v2", "blocked-dialog-question-v2", "blocked-dialog-trust-folder", "blocked-dialog-webfetch-v2", "blocked-dialog-write-v2", "blocked-selection-4options"]) {
      for (const [fi, f] of footers.entries()) for (const rule of [true, false]) {
        if (!fi && !rule) continue;
        cases.push([[...trimmed(fx(n)), ...(rule ? [R] : []), ...f], "blocked", null, `R9 matrix: ${n} + ${rule ? "a rule + " : ""}footer ${fi}`]);
      }
    }
  }
  for (const [lines, want, sub, label] of cases) {
    for (const pad of [0, 30]) {
      const r = detectState([...lines, ...Array(pad).fill("")]);
      const gotSub = r.substatus?.type ?? null;
      if ((r.state ?? null) === want && gotSub === sub) { console.log(`  ✓ ${label}${pad ? " + 30 blank rows" : ""} → ${r.state ?? "at prompt"}${gotSub ? ` [${gotSub}]` : ""}`); passed++; }
      else { console.log(`  ✗ FAIL: ${label}${pad ? " + 30 blank rows" : ""} → ${r.state} [${gotSub}] (want ${want} [${sub}])`); failed++; }
    }
  }
}

// A list is typed into the input box only when the box ENCLOSES it (re-check of
// f905bda #1-#4): a col-0 ❯/! composer row under a box rule above it, a box rule
// or claude's footer below it, no dialog hint row under that closure — a rule
// alone above "1." is a dialog's top border, and a picker drawn under a "❯ /x"
// row and its lower rule is a dialog. Card and verdict come from one predicate.
{
  console.log("\n[input box encloses a draft, dialogs under a rule]");
  const { parseDialog } = await import("../../server/dialog.js");
  const R = "─".repeat(60);
  const fx = (n) => { const a = readFileSync(join(FIXTURES_DIR, `${n}.txt`), "utf-8").split("\n"); while (a.length && !a[a.length - 1].trim()) a.pop(); return a; };
  const seven = (sel) => Array.from({ length: 7 }, (_, k) => `${k + 1 === sel ? " ❯ " : "   "}${k + 1}. option ${k + 1}`);
  const cases = [
    // [lines, want state, want options (null = no card), label]
    [["● Bash(make)", "  ⎿  Waiting…", R, ...seven(1), "", " Esc to cancel"], "blocked", 7, "#1a top border rule directly above \"1.\", 7 options + Esc to cancel"],
    [["● Bash(make)", "  ⎿  Waiting…", R, " ❯ 1. Yes", "   2. Yes, and don't ask again for: make", "      build all", "   3. No", "", " Esc to cancel · Tab to amend"], "blocked", 3, "#1a rule above \"1.\", 3 options + amend + a continuation row"],
    [["● Bash(make)", "  ⎿  Waiting…", R, ...seven(2), "", " Esc to cancel"], "blocked", 7, "#1a rule above \"1.\", ❯ on option 2"],
    [["● Bash(make)", "  ⎿  Waiting…", R, ...seven(1), " Esc to cancel", R, "  Opus 5 | ctx [####] 40%"], "blocked", 7, "#1a rule above \"1.\", the hint, a rule and the statusline under it"],
    [[R, "❯ /x", R, ...seven(3), " Enter to select · ↑/↓ to navigate"], "blocked", 7, "#2 a picker right under a \"❯ /x\" composer row and its lower rule"],
    [["● done", "", R, "❯ /model", R, "  Select model", ...seven(2), "", " Enter to select · Esc to cancel"], "blocked", 7, "#2 a picker under the box's lower rule with a title row"],
    // item 3: a draft the box encloses is the screen's own verdict, never a
    // half-read block; a menu whose first row IS the col-0 ❯ row under a rule,
    // or one under a rule inside the draft, is a dialog's shape (AskUserQuestion
    // draws "❯ 1." at column 0) — read as the dialog, card included
    [[R, "❯ which one?", "  ❯ 1. Yes", "    2. No", "  Esc to cancel", R, "  ⏵⏵ accept edits on (shift+tab to cycle)"], null, null, "#3 a draft: question + menu + a hint row, inside the box"],
    [[R, "❯ which one?", "  ❯ 1. Yes", "    2. No", R, "  ⏵⏵ accept edits on (shift+tab to cycle)"], null, null, "#3 a draft: question + menu, inside the box"],
    [[R, "! cat menu", "  ❯ 1. Yes", "    2. No", R, "  ! for bash mode"], null, null, "#3 a \"!\" draft + a menu"],
    [[R, "❯ explain", ...Array.from({ length: 11 }, (_, k) => `  line ${k + 2}`), "  ❯ 1. Yes", "    2. No", R, "  ⏵⏵ accept edits on (shift+tab to cycle)"], null, null, "#3 a 12-row draft + a menu"],
    [[R, "❯ 1. Yes", "  2. No", "  Esc to cancel", R, "  ⏵⏵ accept edits on (shift+tab to cycle)"], null, "box", "#3 first row \"❯ 1. Yes / 2. No / Esc to cancel\" with the box closed under it and the mode line below — the draft (composer.js)"],
    [[R, "❯ look", "  ────────", "  ❯ 1. Yes", "    2. No", "  Esc to cancel", R, "  ⏵⏵ accept edits on (shift+tab to cycle)"], null, "box", "#3 a rule inside the draft above \"❯ 1.\" + a hint, the box closed under it — the draft"],

    // re-check a80072e: a list ON the composer row is the dialog unless the box
    // closes under it with no hint row; a list under a composer row of its own,
    // the box closed below, is the draft whatever blank / hint rows it holds
    [[R, "❯ No, exit", "  Yes", "", " Enter to confirm · Esc to cancel"], "blocked", 2, "r1 unnumbered list on the composer row, blank + hint, nothing closing → the dialog"],
    [[R, "❯ No, exit", "  Yes", " Enter to confirm · Esc to cancel"], "blocked", 2, "r1 …no blank row"],
    [[R, "❯ No, exit", "  Yes", "", " Enter to confirm · Esc to cancel", R, "  ⏵⏵ accept edits on (shift+tab to cycle)"], "blocked", 2, "r1 …a hint row before the box's lower rule"],
    [[R, "❯ look at this", "  ❯ 1. Yes", "    2. No", "", "  Esc to cancel", R, "  ⏵⏵ accept edits on (shift+tab to cycle)"], null, null, "r2a a draft quoting a dialog: blank + hint inside the box"],
    [[R, "❯ look at this", "  ❯ 1. Yes", "    2. No", "", "  Esc to cancel", "", R, "  ⏵⏵ accept edits on (shift+tab to cycle)"], null, null, "r2b …a blank row before the lower rule"],
    [["✻ Thinking… (12s · 300 tokens)", "", R, "❯ look at this", "  ❯ 1. Yes", "    2. No", "", "  Esc to cancel", R, "  ⏵⏵ accept edits on (shift+tab to cycle)"], "working", null, "r2c …typed under a spinner"],
    [[R, "❯ which", "  ❯ No, exit", "    Yes", "", "  Enter to confirm · Esc to cancel", R, "  ⏵⏵ accept edits on (shift+tab to cycle)"], null, null, "r2d a draft quoting an unnumbered dialog: blank + hint inside the box"],
    [[R, "❯ look at this", "  ❯ 1. Yes", "    2. No", "", "  Esc to cancel"], "blocked", 2, "r2 the same with nothing closing the box → the dialog"],
    [[R, "❯ look at this", "  ❯ 1. Yes", "    2. No", R, "  Esc to cancel"], null, "box", "r2 …a hint row under the closing rule: the operator's statusline, the list is the draft (the gate's parse guard holds it until it is the text pasted)"],
    [[R, "❯ 1. Yes", "  2. No", R, "  ⏵⏵ accept edits on (shift+tab to cycle)"], null, "box", "r3 a numbered list on the composer row, closed, no hint → the draft (\"1. fix the flaky test\")"],
  ];
  // every dialog fixture: a rule inserted directly above its first option, a rule
  // in place of the row above it, and a "❯ /x" composer + its lower rule above it
  const firstOpt = (L, d) => {
    for (let i = L.length - 1; i >= 0; i--) if (/^\s*(❯\s+)?1\.\s/.test(L[i])) return i;
    return L.findIndex((l) => l.replace(/^\s*❯?\s*/, "") === d.options[0].label);
  };
  for (const n of ["blocked-dialog-ask-rule", "blocked-dialog-bash-amend", "blocked-dialog-bash-v2", "blocked-dialog-model-disabled", "blocked-dialog-plan-v2", "blocked-dialog-question-v2", "blocked-dialog-trust-folder", "blocked-dialog-webfetch-v2", "blocked-dialog-write-v2", "blocked-selection-4options", "blocked-plan-approval"]) {
    const base = fx(n); const d = parseDialog(base); const f = firstOpt(base, d);
    cases.push([[...base.slice(0, f), R, ...base.slice(f)], "blocked", d.options.length, `#4 ${n}: a rule directly above the first option`]);
    cases.push([[...base.slice(0, f - 1), R, ...base.slice(f)], "blocked", d.options.length, `#4 ${n}: a rule in place of the row above the first option`]);
    cases.push([[...base.slice(0, f), R, "❯ /x", R, ...base.slice(f)], "blocked", d.options.length, `#4 ${n}: a picker under a "❯ /x" row`]);
  }
  for (const [lines, want, nopt, label] of cases) {
    for (const pad of [0, 30]) {
      const L = [...lines, ...Array(pad).fill("")];
      const r = detectState(L);
      const card = parseDialog(L);
      const gotN = r.dialog ? r.dialog.options.length : null;
      // "box": claude's whole composer is drawn around the list (composer.js) — the
      // verdict and the card on the wire (r.dialog, liveDialog) read the draft; the
      // keystroke gate's parse guard holds whatever parseDialog reads in it (as
      // a5d73e2's parseDialog check did) until it is the text just pasted.
      const guard = parseDialog(L, { draft: true }) ? "Needs input" : null;
      const agree = want === "blocked" ? gotN === nopt && card?.options.length === nopt : nopt === "box" ? !r.dialog && liveDialog(L) === null && claudeDialogHold(L) === guard : card === null && !r.dialog;
      if ((r.state ?? null) === want && agree) { console.log(`  ✓ ${label}${pad ? " + 30 blank rows" : ""} → ${r.state ?? "at prompt"}${gotN ? ` (${gotN} options)` : ""}`); passed++; }
      else { console.log(`  ✗ FAIL: ${label}${pad ? " + 30 blank rows" : ""} → ${r.state} [${r.substatus?.type ?? null}] card ${card ? card.options.length : null} verdict-card ${gotN} (want ${want}, ${nopt})`); failed++; }
    }
  }
}

// apiErrorReason on heads the fixtures do not carry: the retry banner's status codes
// and rate-limit metadata heads, and the generic / unknown fallbacks. The classifier
// never decides `blocked` (detection is API_ERROR_LINE_RE / RETRY_ERROR_LINE_RE); it
// only names what the operator must do.
console.log("\n[apiErrorReason]");
for (const [line, want] of [
  ["✻ 401 Unauthorized · Retrying in 3s · attempt 3/10", "Login needed"],
  ["✻ 403 Forbidden · Retrying in 3s · attempt 3/10", "Login needed"],
  ["● API Error: 401 {\"type\":\"error\",\"error\":{\"type\":\"authentication_error\"}}", "Login needed"],
  ["● OAuth token revoked · Please run /login", "Login needed"],
  ["● AWS credentials expired or invalid · run aws sso login", "Login needed"],
  ["● Microsoft Foundry authentication failed · credentials are managed by this environment — retry, or contact your administrator", "Login needed"],
  ["● Gateway refused the request · credentials are managed by this environment — retry, or contact your administrator", "Login needed"],
  ["✻ Session limit reached · Retrying in 3s (5pm) · attempt 3/10", "Usage limit"],
  ["✻ Weekly limit reached · Retrying in 1h · attempt 3/10", "Usage limit"],
  ["✻ 429 {\"type\":\"error\",\"error\":{\"type\":\"rate_limit_error\"}} · Retrying in 8s · attempt 3/10", "Usage limit"],
  ["● You've hit your monthly spend limit.", "Usage limit"],
  ["● You've hit your session limit · resets 4:50pm (UTC)", "Usage limit"],
  ["● You've hit your Opus limit · resets 1am (UTC). /model to switch models.", "Usage limit"],
  ["∴ Goal paused · usage limit reached · send a message to retry", "Usage limit"],
  ["  Error: no healthy deployments available for this model", "Model unavailable"],
  ["✻ 529 Overloaded · Retrying in 8s · attempt 3/10", "API error"],
  ["✻ 500 Internal Server Error · Retrying in 8s · attempt 3/10", "API error"],
  ["● API Error: 500 Internal Server Error", "API error"],
  ["● API Error: Please wait a moment and try again.", "API error"],
  ["● Request timed out", "API error"],
  ["● We are experiencing high demand for Opus 5.", "API error"],
  ["∷ Goal paused after 10 automatic retries · send a message to retry", "API error"],
  ["∴ Goal paused · the API rejected the last request · send a message to retry", "API error"],
  ["● Login expired · Please run /login", "Login needed"],
  ["● Please run /login", "Login needed"],
  ["● Google Cloud authentication failed · run gcloud auth login", "Login needed"],
  // the retry head is truncated to the pane width (≥10 chars) + "…" — every width, not
  // just the one the fixture happens to use (Opus review: "Session li…" read "API error")
  ["✻ Session li… · Retrying in 5m (5pm) · attempt 3/10", "Usage limit"],
  ["✻ Usage limit… · Retrying in 3s · attempt 3/10", "Usage limit"],
  ["✻ Usage credit l… · Retrying in 3s · attempt 3/10", "Usage limit"],
  ["✻ Weekly limit r… · Retrying in 1h · attempt 3/10", "Usage limit"],
  ["✻ Opus limit reached · Retrying in 1h · attempt 3/10", "Usage limit"],
  // an unmapped rate-limit type renders the raw header value + " reached"
  ["✻ Seven_day_overage reached · Retrying in 1h · attempt 3/10", "Usage limit"],
  // "<word> reached" outside the retry banner head is not a quota message
  ["● API Error: 400 {\"message\":\"maximum context length reached\"}", "API error"],
  ["● Maximum retries reached with no response", "API error"],
  // a truncated head that is NOT a prefix of a known limit type stays transient
  ["✻ 529 Overloa… · Retrying in 8s · attempt 3/10", "API error"],
  ["✻ Internal se… · Retrying in 8s · attempt 3/10", "API error"],
  // bucket order: a model message that happens to mention a rate limit is still the model
  ["● There's an issue with the selected model (x). It was rate limited.", "Model unavailable"],
  ["● The model is currently overloaded. Please try again later.", "API error"],
  [null, "API error"],
]) {
  const got = apiErrorReason(line);
  if (got === want) { console.log(`  ✓ ${JSON.stringify(line)} → ${got}`); passed++; }
  else { console.log(`  ✗ FAIL: ${JSON.stringify(line)} → ${got} (want ${want})`); failed++; }
}

// Classification never creates a block: a line apiErrorReason would label is not
// `blocked` unless detection accepted it, and the reason shown is the LATEST error in
// the tail, not the first (an old 500 above a fresh "Login expired" names the login).
{
  const prose = ["● Bash(npm test)", "  ⎿  60 passed", "  429 something rate limited in the logs", "", "❯ "];
  const r = detectState(prose, {});
  const label = apiErrorReason("  429 something rate limited in the logs");
  if (r.state === null && label === "Usage limit") { console.log(`  ✓ classifier would label prose "${label}" but detectState does not block on it`); passed++; }
  else { console.log(`  ✗ FAIL: prose → ${JSON.stringify(r)} / ${label}`); failed++; }
  const stale = ["● Bash(npm test)", "  ⎿  60 passed", "● API Error: 500 Internal Server Error", "● Let me retry that.", "● Login expired · Please run /login", "", "❯ "];
  const s = detectState(stale, {});
  if (s.state === "blocked" && s.blockReason === "Login needed") { console.log("  ✓ latest error wins: 500 above a later 'Login expired' → Login needed"); passed++; }
  else { console.log(`  ✗ FAIL: stale-error tail → ${JSON.stringify(s)}`); failed++; }
  const wrapped = ["● API Error: 500 Internal Server Error", "● There's an issue with the selected", "  model (claude-opus-4-6). It may not", "  exist. Run /model to pick a different", "  model.", "", "❯ "];
  const w = detectState(wrapped, {});
  if (w.state === "blocked" && w.blockReason === "Model unavailable") { console.log("  ✓ latest error wins for a wrapped block too → Model unavailable"); passed++; }
  else { console.log(`  ✗ FAIL: wrapped-later tail → ${JSON.stringify(w)}`); failed++; }
}

// Substatus fields are pane text drawn on the dashboard: a duration is carried
// only in the spinner's time shape ("8s", "1m 30s", ≤ 16 chars), anything else
// in the parentheses is null — "Compacting … (<img onerror=…>)" printed by any
// program's output never reaches a card.
console.log("\n[substatus shape]");
for (const [line, type, want, label] of [
  ["✢ Compacting conversation… (8s)", "compacting", "8s"],
  ["✢ Compacting conversation… (1m 30s · ↓ 2.1k tokens)", "compacting", "1m 30s"],
  ["✢ Compacting conversation… (<img src=x onerror=window.__pwned=1>)", "compacting", null, "hostile compacting parentheses → null"],
  ["✢ Compacting conversation… (8s<script>)", "compacting", null, "time + markup → null"],
  ["✢ Compacting conversation…", "compacting", null],
  ["✻ Propagating… (12s · ↓ 3.4k tokens)", "streaming", "12s"],
  ["✻ Propagating… (<b>x</b> · ↓ 3.4k tokens)", "streaming", null, "hostile propagating → null"],
  ["✻ Pondering… (2m 5s · ↓ 1.2k tokens)", "thinking", "2m 5s"],
]) {
  const got = detectState(["● working", line, "", "  ⏵⏵ bypass permissions on"], {});
  const sub = got.substatus || {};
  if (got.state === "working" && sub.type === type && (sub.duration ?? null) === want) { console.log(`  ✓ ${label || line} → ${JSON.stringify(sub.duration ?? null)}`); passed++; }
  else { console.log(`  ✗ FAIL: ${label || line} → ${JSON.stringify(got)} (want ${type} duration ${JSON.stringify(want)})`); failed++; }
}
{
  let bad = 0;
  for (const f of readdirSync(FIXTURES_DIR).filter((x) => x.endsWith(".txt"))) {
    const sub = detectState(readFileSync(join(FIXTURES_DIR, f), "utf-8").split("\n"), {}).substatus;
    const d = sub && sub.duration;
    if (d != null && !/^\d+[smh](?: ?\d+[smh]){0,2}$/.test(d)) { bad++; console.log(`  ✗ FAIL: fixture ${f} duration ${JSON.stringify(d)}`); }
  }
  if (!bad) { console.log("  ✓ every state fixture: a duration, when read, is a time"); passed++; } else failed += bad;
}

// contextFromPane — claude's own meter, printed only near the limit in each of
// its three phrasings, always BELOW the input box: only the bottom 16 rows are
// read and only those under the last `❯` prompt line, so a reply that quotes
// the phrase (a cat of this file, "you are at 91% context used") is never the
// meter; the bottom-most match wins; a pane without one is null (never 0),
// and no state-detection fixture except the 100% one shows a meter.
console.log("\n[contextFromPane]");
const quoted = ["● The footer says 91% context used when it is time to compact.", ...Array(10).fill("  more reply text"), "❯ ", "  ⏵⏵ bypass permissions on"];
for (const [lines, want, label] of [
  [["● done", "", "❯ ", "                     63% context used"], 63],
  [["❯ ", "  37% until auto-compact"], 63],
  [["❯ ", "  Context low (12% remaining)"], 88],
  [["  80% context used (old, scrolled)", "❯ ", "  91% context used"], 91],
  [["❯ ", "  91% context used", "", "", ""], 91, "trailing blank rows are skipped"],
  [["● I used 40% of the budget", "❯ "], null],
  [["● I used 40% of the budget", "❯ ", "  ⏵⏵ bypass permissions on"], null, "prose above the box, hint below: null"],
  [quoted, null, "a reply quoting \"91% context used\" ≥10 rows up: null"],
  [["● note: 91% context used", "❯ ", "  ⏵⏵ bypass permissions on"], null, "the phrase right above the box: null (above the prompt line)"],
  [["  72% context used"], null, "no prompt line at all (the phrase alone): null"],
  [["❯ 1. Yes", "  2. No", "  72% context used"], null, "a selection prompt is not the input box"],
  [["", "", "❯ ", ""], null],
  [[], null],
  [["❯ ", "  250% context used"], 100],
]) {
  const got = contextFromPane(lines);
  const gotPct = got ? got.pct : null;
  if (gotPct === want) { console.log(`  ✓ ${label || JSON.stringify(lines.slice(-1)[0] ?? "")} → ${gotPct}`); passed++; }
  else { console.log(`  ✗ FAIL: ${label || JSON.stringify(lines)} → ${JSON.stringify(got)} (want ${want})`); failed++; }
}
{
  let bad = 0;
  for (const f of readdirSync(FIXTURES_DIR).filter((x) => x.endsWith(".txt"))) {
    const got = contextFromPane(readFileSync(join(FIXTURES_DIR, f), "utf-8").split("\n"));
    const want = f === "idle-100pct-context.txt" ? 100 : null;
    if ((got ? got.pct : null) !== want) { bad++; console.log(`  ✗ FAIL: fixture ${f} → ${JSON.stringify(got)} (want ${want})`); }
  }
  if (!bad) { console.log("  ✓ every state fixture: null except idle-100pct-context (100)"); passed++; } else failed += bad;
}

// A hostile row (a tool printing 5000 digits, spaces or dashes) costs every
// reader a few milliseconds: rows are clipped to MAX_ROW (server/pane-rows.js)
// and no pattern backtracks over a whole row more than linearly.
console.log("\n[adversarial 5000-char rows]");
{
  const { detectCursorState } = await import("../../server/cursor-state.js");
  const { detectCodexState } = await import("../../server/codex-state.js");
  const { detectPiState } = await import("../../server/pi.js");
  const { parseDialog } = await import("../../server/dialog.js");
  const R = "─".repeat(60);
  const rows = {
    "◯ + digits": "◯ " + "1".repeat(4998), "digits": "1".repeat(5000), "✻ + spaces": "✻ " + " ".repeat(4997) + "x",
    "tabs": "  " + "\t".repeat(4998), "· 1 + digits": "· 1 " + "1".repeat(4996), "rule": "─".repeat(5000),
  };
  const readers = { detectState, contextFromPane, apiErrorReason: (l) => l.forEach(apiErrorReason), detectCursorState, detectCodexState, detectPiState, parseDialog };
  let bad = 0, worst = 0, at = "";
  for (const [rname, x] of Object.entries(rows)) {
    const screens = { above: ["● hi", x, "", R, "❯ ", R, "  ⏵⏵ bypass permissions on"], below: ["● hi", "", R, "❯ ", R, x], alone: [x] };
    for (const [where, lines] of Object.entries(screens)) for (const [name, fn] of Object.entries(readers)) {
      let ms = Infinity;
      for (let k = 0; k < 3; k++) { const t = performance.now(); fn(lines); ms = Math.min(ms, performance.now() - t); }
      if (ms > worst) { worst = ms; at = `${name} · ${rname} ${where}`; }
      if (ms >= 50) { bad++; console.log(`  ✗ ${name} · ${rname} ${where}: ${ms.toFixed(1)} ms (limit 50)`); }
    }
  }
  if (!bad) { console.log(`  ✓ every reader under 50 ms on every row (worst ${worst.toFixed(1)} ms: ${at})`); passed++; } else failed += bad;
}

// Whole hostile panes: 60 rows of one malformed row under 1000 chars, in three
// layouts (no box / a bare ❯ / a ruled box). Every reader stays under 20 ms per
// pane — a backtracking regex on one capture would stall the 1-s poll for every
// agent (review 2026-12-24: Codex #2 #11, Opus O3).
console.log("\n[hostile 60-row panes]");
{
  const { detectCursorState } = await import("../../server/cursor-state.js");
  const { detectCodexState } = await import("../../server/codex-state.js");
  const { detectPiState } = await import("../../server/pi.js");
  const { parseDialog } = await import("../../server/dialog.js");
  const sp = (n) => " ".repeat(n);
  const t0 = performance.now();
  detectState(["✻ a… (1s" + sp(950) + "x", "❯"]);
  const codexMs = performance.now() - t0;
  if (codexMs < 20) { console.log(`  ✓ Codex's repro ["✻ a… (1s"+950 spaces+"x", "❯"] reads in ${codexMs.toFixed(1)} ms`); passed++; }
  else { console.log(`  ✗ FAIL: Codex's repro reads in ${codexMs.toFixed(0)} ms (limit 20)`); failed++; }
  const shapes = {
    thinkOpen: "✻ a… (1s" + sp(950) + "x", spacesX: sp(900) + "x", glyphSp: "✻" + sp(990) + "x", glyphSp2: "✻ " + sp(990) + "…",
    retryHead: "✻ abcd" + sp(980) + "…x", retryHead2: "✻ abcd" + "…".repeat(5) + sp(900) + "· Retryin", boxRow: "│" + sp(990) + "x",
    ruleX: "─".repeat(990) + "x", ruleSpRule: "──" + sp(990) + "─x", noClose: "✻ Thinking… (" + "1s ".repeat(320),
    ellipses: "✻ a" + "… (1s".repeat(190), ctrlc: "→ " + sp(980) + "ctrl+c to stopx", piRule: "─" + sp(990) + "x",
    piRule2: "── ⠦ Working " + " ─".repeat(480) + "x", bulletSp: "●" + sp(990) + "x", waitSp: "  Waiting for 2 background agents" + sp(950) + "x",
    shellsSp: "  2 shells" + sp(980) + "x", apiSp: "● API Error" + sp(980) + "x", numSp: "  1." + sp(990) + "x", selSp: "❯ 1." + sp(990) + "x",
    promptSp: "❯" + sp(990) + "x", dots: "· ".repeat(490) + "x", digits: "1".repeat(990) + "x", tabs: "\t".repeat(990) + "x",
    optRow: "  (○)" + sp(990) + "x", keyRow: "  a" + sp(990) + "x", piFooter: "  ~/x" + sp(990) + "x",
  };
  const readers = {
    detectState, contextFromPane, apiErrorReason: (p) => p.forEach(apiErrorReason), parseDialog,
    detectCodexState: (p) => detectCodexState(p, { title: "x" }), detectCursorState: (p) => detectCursorState(p, {}), detectPiState: (p) => detectPiState(p, {}),
  };
  const R = "─".repeat(50);
  const worst = {};
  for (const [sn, row] of Object.entries(shapes)) {
    const panes = [Array(60).fill(row), [...Array(58).fill(row), "❯", R], [...Array(57).fill(row), R, "❯", R]];
    for (const [rn, fn] of Object.entries(readers)) for (const p of panes) {
      let ms = Infinity;
      for (let k = 0; k < 3 && ms > 20; k++) { const t = performance.now(); fn(p); ms = Math.min(ms, performance.now() - t); }
      if (!worst[rn] || ms > worst[rn][0]) worst[rn] = [ms, sn];
    }
  }
  for (const [rn, [ms, sn]] of Object.entries(worst)) {
    if (ms < 20) { console.log(`  ✓ ${rn}: worst ${ms.toFixed(1)} ms (${sn})`); passed++; }
    else { console.log(`  ✗ FAIL: ${rn}: ${ms.toFixed(0)} ms on ${sn} (limit 20)`); failed++; }
  }
}

console.log(`\n  ${passed} passed, ${failed} failed, ${skipped} skipped\n`);
process.exit(failed > 0 ? 1 : 0);
