// Hadron's Pi extension — Hadron adds `-e <this file>` to every Pi launch and
// resume. It tells the Hadron server what Pi is doing, from Pi's own events,
// so the agent's state does not rest on reading the screen alone:
//   agent_start      → working
//   ui_prompt_start  → blocked (a dialog: kind + title)
//   ui_prompt_end    → back to what it was (working inside a run)
//   agent_settled    → done (idle when the run was aborted)
//   session_start    → at the prompt (with /new, /resume, /fork: the session
//                      the pane now works in);  session_shutdown → exited on quit
// Each event is one POST to /api/hook/pi-event with this pane (TMUX_PANE) and
// this process's pid; the server checks that the pid is the Pi under the
// agent's own pane before it believes anything. Fire and forget: a POST that
// fails is dropped (the screen reader still runs), nothing is ever printed.
// Without HADRON_PORT / HADRON_TOKEN / TMUX_PANE (Pi run outside Hadron) it
// does nothing at all.
export default function (pi: any) {
  const port = process.env.HADRON_PORT, token = process.env.HADRON_TOKEN, pane = process.env.TMUX_PANE;
  if (!port || !token || !pane || !/^\d+$/.test(port)) return;
  const post = (event: string, ctx: any, extra: Record<string, unknown> = {}) => {
    let sessionId: unknown;
    try { sessionId = ctx?.sessionManager?.getSessionId?.(); } catch {}
    const body = JSON.stringify({ event, pane, pid: process.pid, at: Date.now(), ...(typeof sessionId === "string" ? { sessionId } : {}), ...extra });
    try {
      fetch(`http://127.0.0.1:${port}/api/hook/pi-event`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body,
        signal: AbortSignal.timeout(2000),
      }).catch(() => {});
    } catch {}
  };
  const on = (name: string, fn: (event: any, ctx: any) => void) => {
    try { pi.on(name, async (event: any, ctx: any) => { try { fn(event, ctx); } catch {} }); } catch {}
  };
  on("session_start", (e, ctx) => post("session_start", ctx, { reason: String(e?.reason || "") }));
  on("agent_start", (_e, ctx) => post("agent_start", ctx));
  on("ui_prompt_start", (e, ctx) => post("ui_prompt_start", ctx, { kind: String(e?.kind || "").slice(0, 20), title: String(e?.title || "").slice(0, 200) }));
  on("ui_prompt_end", (_e, ctx) => post("ui_prompt_end", ctx));
  on("agent_settled", (e, ctx) => post("agent_settled", ctx, { aborted: e?.aborted === true }));
  on("session_shutdown", (e, ctx) => post("session_shutdown", ctx, { reason: String(e?.reason || "") }));
}
