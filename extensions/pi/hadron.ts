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
//
// It is also Hadron's control channel into Pi (server/pi-control.js): from
// session_start to session_shutdown it long-polls /api/hook/pi-control and
// runs what comes back — send (pi.sendUserMessage, steered into a running
// turn), abort (ctx.abort), model (pi.setModel), thinking
// (pi.setThinkingLevel) — and reports each result on the next poll, with the
// models it can switch to. A server that cannot be reached is asked again
// with a backoff (1 s → 10 s); nothing is printed.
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
  const on = (name: string, fn: (event: any, ctx: any) => unknown) => {
    try { pi.on(name, async (event: any, ctx: any) => { try { await fn(event, ctx); } catch {} }); } catch {}
  };
  // ── control channel ──
  let stop: AbortController | null = null;
  // Results not yet reported live here, not in one loop: a loop stopped by
  // /new, /resume or a reload hands them to the next poll (or the final POST).
  let results: any[] = [];
  // Pi refuses a prompt while it compacts (prompt() throws, and
  // pi.sendUserMessage only logs that): such a send is "not taken".
  let compacting = 0; // since when (a cancelled compaction that never reported back stops counting after 10 min)
  // A run Pi is streaming (agent_start → agent_settled). Pi busy but NOT
  // streaming is compaction or a /tree branch summary — prompt() refuses both.
  let streaming = false;
  let loopDone: Promise<void> = Promise.resolve();
  // The held poll, aborted to re-poll at once with fresh info (a model or
  // thinking level switched in Pi's own terminal).
  let held: AbortController | null = null, refresh = false;
  const modelOf = (m: any) => (m && typeof m.provider === "string" && typeof m.id === "string" ? { provider: m.provider, id: m.id } : null);
  const infoOf = (ctx: any) => {
    let list: any[] = [];
    try { list = ctx.scopedModels?.length ? ctx.scopedModels.map((s: any) => s.model) : ctx.modelRegistry?.getAvailable?.() || []; } catch {}
    let thinking: unknown;
    try { thinking = pi.getThinkingLevel?.(); } catch {}
    let model: unknown = null;
    try { model = modelOf(ctx.model); } catch {}
    return {
      models: list.slice(0, 200).map((m: any) => ({ provider: m?.provider, id: m?.id, name: typeof m?.name === "string" ? m.name : undefined, reasoning: m?.reasoning === true })),
      model, thinking,
    };
  };
  const run = async (c: any, ctx: any) => {
    const id = String(c?.id || "");
    try {
      if (c.op === "send") {
        // What Pi would refuse (prompt() throws after sendUserMessage has
        // returned): reported as not taken, so Hadron types it into Pi's
        // editor instead — where the operator sees it — and nothing is lost.
        const idle = ctx.isIdle();
        if ((compacting && Date.now() - compacting < 600000) || (!idle && !streaming)) return { id, ok: false, notTaken: true, error: "Pi is compacting or summarizing" };
        if (idle) {
          const m = ctx.model;
          if (!m) return { id, ok: false, notTaken: true, error: "no model selected in Pi" };
          let auth: unknown = true;
          try { auth = ctx.modelRegistry?.hasConfiguredAuth?.(m) ?? true; } catch {}
          if (auth === false) return { id, ok: false, notTaken: true, error: `no credentials for ${m.provider} in Pi` };
        }
        // deliverAs only matters while a run streams (Pi checks again right
        // before it starts a run): steer = taken with the run's next step.
        pi.sendUserMessage(String(c.text), { deliverAs: "steer" });
        return { id, ok: true, value: { as: idle ? "prompt" : "steer" } };
      }
      if (c.op === "abort") {
        if (ctx.isIdle()) return { id, ok: false, error: "Pi is not running a turn" };
        ctx.abort();
        return { id, ok: true };
      }
      if (c.op === "model") {
        const m = ctx.modelRegistry?.find?.(String(c.provider), String(c.model));
        if (!m) return { id, ok: false, error: `Pi does not know ${c.provider}/${c.model}` };
        if (!(await pi.setModel(m))) return { id, ok: false, error: `no credentials for ${c.provider} in Pi` };
        return { id, ok: true };
      }
      if (c.op === "thinking") {
        pi.setThinkingLevel(c.level);
        return { id, ok: true, value: { level: pi.getThinkingLevel() } };
      }
      return { id, ok: false, error: "this Pi extension does not know that command" };
    } catch (e: any) {
      return { id, ok: false, error: String(e?.message || e).slice(0, 300) };
    }
  };
  const wait = (ms: number, signal: AbortSignal) => new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    signal.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true });
  });
  const control = (ctx: any) => {
    stop?.abort();
    const ac = new AbortController();
    stop = ac;
    loopDone = (async () => {
      let lastInfo = "", backoff = 0;
      while (!ac.signal.aborted) {
        // At most what one poll can report (the server reads 20); the rest next time.
        const sent = results.slice(0, 20);
        try {
          const info = infoOf(ctx), infoJson = JSON.stringify(info);
          const body: Record<string, unknown> = { pane, pid: process.pid, at: Date.now(), results: sent };
          if (infoJson !== lastInfo) body.info = info;
          results = results.slice(20);
          const req = new AbortController();
          held = req;
          const onStop = () => req.abort();
          ac.signal.addEventListener("abort", onStop, { once: true });
          const timer = setTimeout(() => req.abort(), 60000);
          let r: Response;
          try {
            r = await fetch(`http://127.0.0.1:${port}/api/hook/pi-control`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
              body: JSON.stringify(body), signal: req.signal,
            });
          } finally { clearTimeout(timer); ac.signal.removeEventListener("abort", onStop); if (held === req) held = null; }
          if (!r.ok) throw new Error(String(r.status));
          if (body.info) lastInfo = infoJson;
          const j: any = await r.json();
          if (j?.needInfo) lastInfo = "";
          backoff = 0;
          for (const c of Array.isArray(j?.commands) ? j.commands : []) results.push(await run(c, ctx));
          // Another poll from this Pi took over (the extension loaded twice):
          // wait before asking again, never answer each other in a loop.
          if (j?.replaced) await wait(5000, ac.signal);
        } catch {
          results = sent.concat(results);
          if (ac.signal.aborted) break;
          if (refresh) { refresh = false; continue; }
          lastInfo = "";
          backoff = Math.min(10000, backoff ? backoff * 2 : 1000);
          await wait(backoff, ac.signal);
        }
      }
    })().catch(() => {});
  };
  on("session_start", (e, ctx) => { post("session_start", ctx, { reason: String(e?.reason || "") }); control(ctx); });
  on("agent_start", (_e, ctx) => { streaming = true; post("agent_start", ctx); });
  on("ui_prompt_start", (e, ctx) => post("ui_prompt_start", ctx, { kind: String(e?.kind || "").slice(0, 20), title: String(e?.title || "").slice(0, 200) }));
  on("ui_prompt_end", (_e, ctx) => post("ui_prompt_end", ctx));
  on("agent_settled", (e, ctx) => { streaming = false; post("agent_settled", ctx, { aborted: e?.aborted === true }); });
  // Results of commands run since the last poll, reported before Pi tears this
  // extension down — else a delivered message would read "no answer". Sent
  // even with nothing to report: it tells the server this Pi stops polling, so
  // a command is not held for an extension that is gone. Waits (≤ 3 s) for the
  // loop to end first: a poll in flight puts its results back, a command still
  // running adds its own.
  const flush = async () => {
    await Promise.race([loopDone, new Promise((r) => setTimeout(r, 3000))]);
    do {
      const sent = results.slice(0, 20);
      results = results.slice(20);
      try {
        await fetch(`http://127.0.0.1:${port}/api/hook/pi-control`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ pane, pid: process.pid, at: Date.now(), results: sent, final: true }),
          signal: AbortSignal.timeout(2000),
        });
      } catch { return; }
    } while (results.length);
  };
  const repoll = () => { if (held) { refresh = true; held.abort(); } };
  on("session_before_compact", () => { compacting = Date.now(); });
  on("session_compact", () => { compacting = 0; });
  on("session_compact_failed", () => { compacting = 0; });
  on("model_select", () => repoll());
  on("thinking_level_select", () => repoll());
  on("session_shutdown", async (e, ctx) => { streaming = false; stop?.abort(); stop = null; post("session_shutdown", ctx, { reason: String(e?.reason || "") }); await flush(); });
}
