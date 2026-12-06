// A stand-in for Pi (test-pi-control.js): run as `pi` (argv[0]) in a private
// tmux pane, it loads Hadron's REAL extension (extensions/pi/hadron.ts, via
// node's type stripping) with a small fake of Pi's extension API, paints Pi
// screens captured from Pi 1.8 (fixtures/pi), and logs what it is asked to do:
//   SEND <prompt|steer> <text>   pi.sendUserMessage (prompt when idle)
//   ABORT                         ctx.abort
//   MODEL <provider>/<id>         pi.setModel
//   THINKING <level>              pi.setThinkingLevel
//   TYPED <line>                  a line typed into the terminal (the paste path)
// A sent text starting "long:" runs until aborted, "ask:" opens a confirm
// dialog (answered by typing a line), anything else ends after 1.5 s.
// A typed "/compact" starts a compaction (session_before_compact) that lasts
// until "/compact-done" is typed (session_compact). A typed "/summarize" makes
// Pi busy with no run and no event (a /tree branch summary) until "/summarize-done".
// --noctl: an older extension — events work, the control channel never connects.
import { appendFileSync, readFileSync } from "fs";
import { join } from "path";
import { createInterface } from "readline";

const [LOG, SCREENS, ...rest] = process.argv.slice(2);
const flag = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : null; };
const sid = flag("--session-id"), ext = flag("-e");
if (rest.includes("--noctl")) {
  const real = globalThis.fetch;
  globalThis.fetch = (url, opts) => (String(url).includes("/pi-control") ? Promise.reject(new Error("old extension")) : real(url, opts));
}
const log = (s) => appendFileSync(LOG, s.replace(/\x1b\[20[01]~/g, "") + "\n");
const screen = (n) => readFileSync(join(SCREENS, `${n}.txt`), "utf8").replace(/\s+$/, "").split("\n").map((x) => x.slice(0, 78)).slice(-22).join("\n");
const paint = (n) => process.stdout.write("\x1b[2J\x1b[H" + screen(n));

const models = [
  { provider: "openai", id: "gpt-4o-mini", name: "GPT-4o mini" },
  { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true },
  { provider: "nocreds", id: "x1", name: "No Creds" },
];
let busy = false, model = models[0], thinking = "medium", running = false, dialog = false, timer = null;
const handlers = {};
const ctx = {
  isIdle: () => !running && !busy,
  abort: () => { log("ABORT"); end(true); },
  modelRegistry: { find: (p, id) => models.find((m) => m.provider === p && m.id === id), getAvailable: () => models, hasConfiguredAuth: (m) => m.provider !== "nocreds" },
  get model() { return model; },
  scopedModels: [],
  sessionManager: { getSessionId: () => sid },
};
const emit = (name, e = {}) => { for (const fn of handlers[name] || []) fn(e, ctx); };
function end(aborted = false) {
  if (!running) return;
  clearTimeout(timer); running = false; dialog = false;
  paint(aborted ? "idle" : "done");
  emit("agent_settled", { aborted });
}
const pi = {
  on: (n, fn) => { (handlers[n] ||= []).push(fn); },
  sendUserMessage: (text, opts = {}) => {
    log(`SEND ${running ? opts.deliverAs || "prompt" : "prompt"} ${text}`);
    if (running) return;
    running = true;
    paint("working");
    emit("agent_start");
    if (text.startsWith("ask:")) { dialog = true; paint("confirm"); emit("ui_prompt_start", { kind: "confirm", title: "Allow bash?" }); }
    else if (!text.startsWith("long:")) timer = setTimeout(() => end(false), 1500);
  },
  setModel: async (m) => { if (m.provider === "nocreds") return false; model = m; log(`MODEL ${m.provider}/${m.id}`); return true; },
  setThinkingLevel: (l) => { thinking = l === "max" ? "high" : l; log(`THINKING ${l}`); },
  getThinkingLevel: () => thinking,
};
(await import(ext)).default(pi);
paint("idle");
emit("session_start", { reason: "startup" });
createInterface({ input: process.stdin }).on("line", (line) => {
  const typed = line.replace(/\x1b\[20[01]~/g, "");
  log(`TYPED ${typed}`);
  if (typed === "/compact") emit("session_before_compact");
  if (typed === "/compact-done") emit("session_compact");
  if (typed === "/summarize") busy = true;
  if (typed === "/summarize-done") busy = false;
  if (dialog) { dialog = false; emit("ui_prompt_end"); end(false); }
  else paint(running ? "working" : "idle"); // the tty echoed the line under the screen
});
