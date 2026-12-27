# Hadron — Project Instructions

## What is this

Hadron is a web-based workspace for managing multiple AI coding agents in parallel. Each agent gets its own tmux terminal, file artifacts, notes, and automatic state detection. See `README.md` for full feature list and configuration reference.

## First-time setup (onboarding)

If the user just cloned this repo or pulled it onto a new machine, **invoke the `/hadron-setup` skill** — it's the orchestrator for onboarding and walks through prerequisites, install, workspace scaffold, server start, and verification. The steps below are the contract that skill follows (and a manual fallback if the skill isn't available):

1. **Preflight**: Run `npm run setup:check` — deterministic verification of `node` (>=18), `tmux` (>=3.0), Claude Code on PATH, free port, and `.hadron/` config. It installs nothing; fix whatever it flags.
2. **Install dependencies**: Run `npm install` if `node_modules/` doesn't exist. Install `node`/`tmux` via the OS package manager only after confirming with the user.
3. **Ask for workspace root**: Ask the user which directory they want as their workspace root. This is where `.hadron/` config will live and where agents work. Examples: `~/work` (all projects), `~/work/demo` (single project). The user can run multiple Hadron instances for different workspaces on different ports.
4. **Create workspace config**: Run `node scripts/setup-workspace.js <path>` with the user's answers (it also installs a sample agent). Ask them:
   - Workspace name (defaults to directory basename)
   - Group names (defaults to "Workers" — suggest they think about how they want to organize agents)
5. **Start the server**: `node server/index.js <workspace-path>`. Binds `127.0.0.1` by default; a token is auto-generated at `.hadron/token`. For a second workspace, use `PORT=3001 node server/index.js <other-path>`.
6. **Verify**: Open `http://localhost:3000` in a browser. The user should see the Hadron dashboard with the sample agent. They can create agents from the Agents menu or `hadron spawn`.

## Agent awareness (when running inside Hadron)

If this Claude Code session is itself a Hadron-managed agent (running inside a `hadron-*` tmux session), run `/hadron-whoami` on session start to load your identity, task, artifacts, and related agents. Use the `hadron` CLI (`bin/hadron.js`) — not raw curl — for agent operations: `hadron whoami`, `hadron spawn`, `hadron artifacts pin`, `hadron notes`.

### Multi-workspace setup

If the user needs multiple workspaces (e.g., one per project):

```bash
# Each workspace gets its own port and .hadron/ config
node server/index.js ~/work/demo &           # port 3000
PORT=3001 node server/index.js ~/work &     # port 3001
```

Tmux sessions are namespaced by the workspace *directory basename* (e.g., `~/work/demo` → `hadron-demo-agent1`, `~/work` → `hadron-work-agent1`), so there are no conflicts.

## Project structure

```
server/
  index.js            # Express + WebSocket server, tmux management, file API
  state-detector.js   # Polls tmux panes to detect agent state (idle/working/blocked/done)
  agent-store.js      # Agent persistence — reads/writes JSON files in <workspace>/.hadron/agents/
client/
  index.html          # Single page app shell
  app.js              # All frontend logic (vanilla JS, no framework)
  chat.js             # Chat view (tab "chat"): the conversation from claude's transcript, polled via /conversation
  chat.css            # Chat view styles (loaded by the desktop page and the phone page)
  style.css           # Dark theme styles
  m/                  # Phone page at /m (index.html, m.js, m.css): agent list + conversation over chat.js, no terminal
examples/             # Demo artifact files (md, py, csv, sql, ipynb) + sample-agent.json
scripts/
  setup-workspace.js  # Interactive workspace initializer
shell/
  macos/              # Hadron.app: Swift + WKWebView around the web client (build.sh on a Mac, no Xcode project)
  android/            # Hadron for Android: Java + WebView on the phone page /m (build.sh on OCI → raw SDK tools on the PC, no Gradle)
test/
  unit/               # detectState/nextState fixtures + security HTTP suite (npm test)
  e2e/                # Playwright browser modules M1-M46 (npm run test:e2e)
```

## Conventions

- Use `python3`, never `python`; `python3 -m pip`, never bare `pip`
- Node.js: ES modules (`"type": "module"` in package.json)
- Keep dependencies minimal — vanilla JS on frontend, no React/Vue
- Dark theme: GitHub-dark palette (`#0d1117` background)

## Key concepts

- **Workspace**: A directory (e.g., `~/work`) containing `.hadron/` config. All agent file paths can be relative to this root.
- **Agent**: A named unit of work with its own tmux session, artifacts, notes, and state. Persisted as `.hadron/agents/<id>.json`.
- **State detection**: Every second the server reads the foreground command / alt-screen / cwd of ALL agent panes in one batched `tmux list-panes -a` (two spawns per tick total, not per agent; a third — `#{pane_title}` — only while a cursor-backend agent is live, Grok states its state in its terminal title), then `capture-pane`s each pane and pattern-matches Claude Code output to determine state (idle/working/blocked/done). Quiet panes (content unchanged for 3 captures, state not `working`) are captured only every 5th tick until the command, content, or input changes. See `server/state-detector.js`.
- **Artifacts**: Files attached to an agent, rendered in the right panel. Paths can be absolute, `~/`-relative, or workspace-relative.
- **Tmux namespacing**: Sessions are named `hadron-<workspace-basename>-<agent-id>` (the workspace *directory basename*, not the configurable display name) to prevent collisions between multiple Hadron instances.
- **Auth**: a Host guard runs before every route (loopback, own addresses when bound to 0.0.0.0, `HADRON_ALLOWED_HOSTS`; else 403). Every `/api` route needs the token except GET/HEAD `/api/health` and `/api/sessions` (OPEN_API_GETS in server/index.js; the open list is the stripped `resolvedSession` form, no `runtime` ever). The token comes from `x-hadron-token`, `Authorization: Bearer`, `?token=`, or — for GET/HEAD only — the HttpOnly SameSite=Strict cookie `hadron_token_<port>` that `GET /` sets (port-scoped: two instances on one host keep their own). The page still gets `window.HADRON_TOKEN` for its fetch wrapper and WS URLs; the cookie covers `<img>`, iframes, new-tab file links and the notebook proxies. `/api/file` serves text/html and image/svg+xml with `Content-Security-Policy: sandbox allow-scripts allow-popups allow-forms allow-downloads` (opaque origin) and the HTML artifact iframe has no `allow-same-origin`. The marimo/jupyter proxies (HTTP + WS) require the cookie or token, forward only to ports in marimoProcesses/jupyterProcesses (else 404), and strip the token cookie, Authorization and X-Hadron-Token upstream.
- **Session identity** (auto-resume): the id of the claude conversation in an agent's pane comes, in order, from claude's own session registry (`~/.claude/sessions/<pid>.json`, matched to the exact tmux pane and a live pid that is claude — `server/session-registry.js`, confidence `registry`), Hadron's own launch (`authoritative`), the operator (`hadron adopt`, `manual`), or a content-validated transcript scrape (`correlated`, refused in shared cwds). Identity and resumability are separate: a pinned id is never demoted by a scrape, but a missing transcript is refused by performResume and shown by `hadron doctor` — yellow while the transcript was never seen (claude has not written the first turn), red once it was seen and is gone (`runtime.transcriptSeen`). When the pid's start time cannot be verified (a record without `procStart`; on macOS when `ps -o lstart=` cannot be parsed; record and live start of different kinds) the match is `unverified`: it fills an empty checkpoint at scrape grade (`transcriptSeen: false`, so the missing-file drop waits for the file to have existed once) but never replaces a known id. `CLAUDE_CONFIG_DIR` relocates registry and transcripts together (`CLAUDE_CONFIG_DIR`/`CLAUDE_PROJECTS_ROOT` in session-registry.js).

## Running Hadron

```bash
# Install dependencies
npm install

# Start with a workspace root
node server/index.js ~/work

# Or use environment variable
HADRON_WORKSPACE=~/work npm start

# Multiple instances on different ports
node server/index.js ~/work/demo &          # port 3000 (default)
PORT=3001 node server/index.js ~/work &    # port 3001
```

## Testing

**Load rules** (shared 4-core box). `npm test` and `npm run test:e2e` go through
`scripts/test-run.sh`: the run is `nice -n 10` and holds one of 2 machine-wide slots
(`flock` on `/tmp/hadron-test-slots-<uid>/`, `HADRON_TEST_SLOTS` to change), so all
worktrees and subagents together run at most 2 test runs at once and a third waits in
line, saying so. Wrap a single suite the same way: `scripts/test-run.sh node
test/unit/test-x.js`. A coordinator handing several branches to subagents has them
test through the wrapper, never around it.

```bash
# Full suite (no external services; spins up a throwaway server + tmux internally).
# `npm test` = test/unit/run-all.js: runs EVERY suite below regardless of earlier
# failures and prints a summary (the old `a && b && …` chain stopped at the first
# failure and hid the rest); exit non-zero if any suite failed. New suites go in
# its SUITES list and here. Every suite runs its Hadron server on a private tmux
# server (test/unit/private-tmux.js: privateTmux(<mkdtemp dir>) → <dir>/tmux.sock,
# ≤ 100 bytes; `...PT.env` = HADRON_TMUX_SOCKET + TMUX="" into the server's env,
# `PT.tmux(args)` = `tmux -S <sock>` for the test's own reads; trackChild(server)
# so exit / SIGINT / SIGTERM / SIGHUP SIGKILL the server and then `tmux -S <sock>
# kill-server`; tracked temp dirs are removed — a signal does this only when no
# other handler for it is registered, a suite's own handler runs instead).
# test/unit/test-env.js (imported by private-tmux / hadron-home) drops every inherited
# HADRON_* (a prod pane carries HADRON_PORT/TOKEN/HOST/ALLOWED_HOSTS) except
# HADRON_LIVE_HARNESS and the runner's HADRON_TEST_RUN_DIR / HADRON_HOME; PT.env clears
# them in a spawn env too, so a CLI call reaches only the port/token its suite passes.
# The runner (test/unit/run-scope.js) makes a run dir (/tmp/hr-XXXXXX) and exports it as
# TMPDIR, so every suite's mkdtemp dirs, sockets and workspaces sit under it. Before and
# after each suite it reads the shared server's sessions (read-only `list-sessions -F
# "#{session_name}\t#{session_path}"`) and fails a suite that left a session whose path is
# under the run dir — another run's sessions never count; it also lists the tmux
# processes whose -S socket is under the run dir (/proc cmdline, `ps` fallback), fails a
# suite that left one running, names the socket and SIGKILLs only those pids.
npm test
#   = test-state-eval.js   (detectState snapshot fixtures; substatus durations carry only the spinner's time shape
#                            (durationShape: "8s", "1m 30s", ≤ 16 chars — anything else in the parentheses, e.g. a quoted
#                            "Compacting … (<img onerror>)", is null; every fixture's duration is a time); a background shell at an empty prompt is idle
#                            with substatus {type:"shell",count} — not working — and a permission dialog
#                            with a shell in the chrome is blocked; an API error's blockReason names what to DO —
#                            "Login needed" / "Usage limit" / "Model unavailable" / "Context full" (claude's own
#                            "⎿  Context limit reached · /compact or /clear" or "Prompt is too long" — the turn was refused
#                            locally, nothing retries it) / transient "API error"; a "Waiting for N background agents" line
#                            with an "Agent … finished" / "Message from @…" report BELOW it is a finished wait (idle, or the
#                            error under it), with nothing below it a stale working verdict when the prompt shows (prod
#                            2026-10-28: a stopped session read "working · agents" for 20 h);
#                            the environment-managed auth family (AWS / Google Cloud / Microsoft Foundry /
#                            "Gateway refused the request") is Login needed — "OAuth authentication failed" is an
#                            MCP server's callback error, a tool result, deliberately not an API block
#                            (apiErrorReason, classification only: it never decides `blocked`); contextFromPane
#                            reads claude's context footer only from the bottom 16 rows under the last ❯ prompt line —
#                            a reply quoting "91% context used" is null, so is the phrase with no prompt line at all;
#                            every fixture reads the same with 30 blank rows under it — the tail / bottom-5 windows count
#                            from the last DRAWN row, a pane not yet full no longer hides an API error or a ❯ 1. selection;
#                            only text below the composer's ❯ line can block on a dialog phrase, and only text below the
#                            operator's previous ❯ prompt can be the API error — an error above a later prompt, or a reply
#                            quoting "Do you want to proceed?", is superseded and reads null; claude's status rows count only
#                            where claude draws them (synthetic idle-reply-* screens, CJK and 40-col: a reply quoting them is at
#                            the prompt with no substatus) — the input box is the LOWEST ❯ row with a ──── rule within 2 rows
#                            above it (a labelled top border included) and one below — claude's "!" bash-mode composer row
#                            counts as the ❯ row there only at column 0 and below any ❯ box whose lower rule is not drawn, or directly under a rule when
#                            no lower rule is drawn ("! ls" over a quoted list reads at the prompt); a selection row ("❯ 1."
#                            / "Enter to confirm") in the bottom 5 rows blocks unless it is in a list the input box ENCLOSES
#                            (dialog.js listInInputBox via optionBlock — the verdict parseDialog drops a draft by, so card
#                            and state agree) or above the prompt row: a 2+ row draft whose last row holds prose naming a
#                            key, or a pasted menu — blank and hint rows included, a quoted dialog — under a composer row
#                            of its own closed by the box's lower rule or claude's footer, reads at the prompt (working
#                            under a spinner, the screen's own verdict over an API error); a list under a bare rule
#                            ("⎿ Waiting…", rule, 7 options, Esc to cancel) or under a "❯ /x" row and the box's lower rule
#                            is the dialog, blocked with its card (fixture × "rule above the first option" / "picker under
#                            ❯ /x" matrix); a list ON the composer row is the dialog when numbered ("❯ 1." at column 0 is
#                            AskUserQuestion's shape — never inconclusive) and when unnumbered unless the box closes under
#                            it with no blank or hint row (a row starting with the key) before or after; footer forms ("· N local agents" / "· N shells", "◯ … N/M agents
#                            done") only below its lower rule, and with the lower rule missing from the first footer-shaped row
#                            (statusline / mode line / task row) under the prompt row when a rule sits above it (a draft's
#                            continuation row is never footer); a mode line "(shift+tab to cycle)" under a draft is footer,
#                            never a dialog, and neither is the task HUD's "↑/↓ to select" row under it (draft × footer
#                            matrix: 1-line / wrapped / "1. …" drafts over every footer, with and without the lower rule, read
#                            at the prompt); a real dialog with claude's chrome under its last option or hint (a rule + up to
#                            4 rows, or mode / statusline rows alone) is still blocked (every dialog fixture × [footer] and
#                            [rule, footer]); the "Waiting for N
#                            background agents" row and the "N shells / local agents still running" banner only as whole,
#                            anchored rows directly above the box top (only blanks, the survey pair, Tip lines, an "[Image
#                            #N]" attachment row directly above the box, claude's todo list in its own shapes — column-0 rows,
#                            or a "  ⎿  ◻" row opening indent-5 rows, its "     … +N pending" sub-row, one blank row inside the list
#                            (synthetic fixtures) — with wrapped rows at the task's text column (indent 7 or 8) confirmed by
#                            the todo row above them (an indented "  ✔" / "  ☐" reply bullet, an unconfirmed indented prose
#                            row end the run) and the queued-message notice pair
#                            between; a row read trimmed — a CR or trailing blanks keep its count) — a reply quoting them, a
#                            draft row, "still running yesterday." are not; the lowest spinner row is a stale verdict's
#                            evidence; strong indicators and a live wait are read
#                            before stale evidence (an old ✻ Thinking above a live wait is working, not stale); a dialog verified
#                            at the bottom wins over every status row (a permission dialog over "· 2 shells · 1 local agent" is
#                            blocked), thinking / compacting / propagating only on a row starting
#                            with claude's spinner glyph [·✢✳✶✻✽*] at column 0 (compacting/propagating also bare there) —
#                            "  - 下一步：…" or "  ⎿  Building…" is reply text; every stale working verdict carries `evidence`
#                            (the row it was read from) and `asked` (the operator's last ❯ prompt row above the box, null when
#                            none); every reader (state-detector, dialog, cursor-state, codex-state, pi)
#                            clips each row to MAX_ROW 1000 chars (server/pane-rows.js — a capture-pane row is at most the pane
#                            width) and a 5000-char hostile row (digits after "◯ ", spaces after "✻ ", tabs, a rule) costs each
#                            reader under 50 ms on screens with it above, below and alone; [hostile 60-row panes]: 60 rows of
#                            1000-char hostile shapes cost each reader ≤ 20 ms — no backtracking regex, trailing blanks by
#                            trimEnd, leading by trimStart)
#   + test-state-machine.js (nextState reducer — temporal transitions; idle/done refresh a shell substatus
#                            in place, a turn ending with a shell still running settles to done; a block whose reason
#                            changes (Usage limit → Model unavailable) refreshes blockReason after 2 snaps in a row —
#                            { blockReason } decision, no new entry: attention not re-raised, state clock kept; a shell / non-agent /
#                            alt-screen tick in between restarts the count, a manual override in force keeps the reason;
#                            a stale working verdict at the prompt holds working only while it moves — its `evidence` row (a
#                            spinner's timer) or the pane content changes; staleSettleThreshold (120, HADRON_STALE_SETTLE_POLLS,
#                            passed through StateDetector) polls with neither moving settle to done marked settledFromStale
#                            (staleStreak, its own counter, reset by any shell / non-agent / alt-screen tick; the prompt
#                            debounce counts separately): a ticking spinner stays working, so does a ticking spinner over 24
#                            trailing blank rows (the detector's content hash covers the last 20 DRAWN rows); the reducer
#                            cases drive real captures; a stale settle is ONE raise in total — the working that follows does
#                            not ack it and the real done after it does not raise again while that raise is unread
#                            (test-pane-resolution) — once the operator read it, the next done (a second stale settle included)
#                            raises; the mark is dropped on evidence of a new turn: two clean prompt reads in a row with the
#                            agent in the foreground (one redraw frame, or a shell's prompt, is no end), or a stale read with
#                            another `asked` row or another spinner label than the settle saw — compared with all whitespace removed and
#                            a trailing ellipsis dropped, one a prefix of the other counts as the same row (sameRowText: a resize
#                            re-wraps the prompt and truncates the label, narrow/wide alternations raise nothing) — (a later
#                            turn's working acks,
#                            its done raises); a second stale settle in the same unread turn raises nothing, nor does one on the
#                            same spinner timer once the first raise was read (a redraw of the same frozen frame); a changed pane
#                            content restarts the streak (the check bites: the settle lands only threshold polls after it);
#                            while that done is on screen with its evidence (staleSettledOnScreen, runtime-only) the handoff
#                            and idleOnly outbox entries refuse/hold; a "Waiting for N background agents" verdict (substatus
#                            agents — claude never animates that line) is exempt and stays working until the agents' report
#                            under it (test-state-eval), and holds idle at idle; each idle-reply-* screen
#                            keeps an idle agent idle for 40 polls with attention untouched and ends a real turn in done
#                            after 8 polls with attention raised)
#   + test-security.js      (auth, cwd policy, injection, concurrency over HTTP, on a private tmux socket: a foreign Host
#                            → 403 on every route — GET /, static files, /api/file with the token — and the 0.0.0.0 bind
#                            accepts its own IP for GET / too; every /api GET but /api/health and /api/sessions → 401
#                            without the token (workspace, archived, whoami, orphans, kernels, browse, suggest,
#                            resolve-path, file GET + HEAD, annotations) and a walk over EVERY app.get/app.head route under
#                            /api in server/index.js (read from the source, :params filled) proves the same for all of them,
#                            and a probe GETs every /api path server/, client/ and bin/ name in any quote style (app.get/
#                            post/all/use, fetch templates; ${…} and :params filled) plus /api, /api/, /API/SESSIONS/x,
#                            /api//workspace, trailing-slash and ../ spellings and both proxies → 401 for all but the two
#                            open GETs, and OPEN_API_GETS in the source is exactly {/api/health, /api/sessions}, never
#                            changed at run time;
#                            GET / sets hadron_token_<port>=<64-hex HMAC-SHA256(token, "hadron-cookie-v1:" + a per-boot
#                            nonce)> — never the token — Max-Age=604800; HttpOnly; SameSite=Strict; Path=/ (+ Secure under
#                            X-Forwarded-Proto https); the cookie's value is 401 as X-Hadron-Token, Bearer, ?token=, the
#                            terminal WS token and on any POST; a header-token request with no / a stale cookie gets the
#                            current one (none when current); after a restart the old cookie is 401, one header-token GET
#                            hands out the new value and a cookie GET reads again; a cookie GET with Sec-Fetch-Site
#                            same-site / cross-site → 401 (same-origin / none / absent pass; the header token is unaffected;
#                            /api/sessions answers the open form); GET /, /index.html, static files, the manifest and /api
#                            carry CSP "frame-ancestors 'self'" + X-Frame-Options SAMEORIGIN; /api/file reads
#                            with the header or the cookie, another port's cookie name is 401, a POST with only the cookie
#                            401; .html / .svg served with CSP "sandbox allow-scripts …; frame-ancestors 'self'" (no
#                            allow-same-origin) + nosniff on GET, HEAD and a 304, the HTML artifact iframe's sandbox has no
#                            allow-same-origin; the open GET /api/sessions of an agent with every field set (task, notes,
#                            cwd, artifacts, checkpoint, related, pinned, parked) is exactly {id, name, group, state,
#                            tmuxSession, pinned, parked} (+ context {pct, source, level} when known), the token list
#                            carries the rest; marimo/jupyter proxies: no
#                            token 401, a port Hadron started no kernel on 404 over HTTP and WS upgrade, a throwaway
#                            listener on that port sees zero connections; the cookie on a proxy non-GET or WS upgrade passes
#                            only with an Origin naming this very host and Sec-Fetch-Site absent / same-origin (no Origin,
#                            another allowed host name, same-site, the raw token as cookie → 401); a fake marimo (a python3
#                            script as the kernel env's bin/marimo) started through /api/marimo/start is reached by header
#                            GET, cookie GET and cookie POST with no credential arriving upstream, and its port is 404 once
#                            its process is killed; a forced-adopted session id is in no open or
#                            token GET (sessions, whoami, archived — no `runtime` key); POST /api/file keeps 0750 / 0600
#                            mode bits, writes through a symlink to its target with the link kept, leaves no temp file; a
#                            file with two hard links is refused 409 "… has several hard links — edit it in the terminal"
#                            with both names untouched — a workspace hard link to .hadron/config.json or to the token is
#                            never written through (the jail judges the name, the inode may be anywhere); a folder swapped for a
#                            symlink between the check and the rename (HADRON_TEST_SWAP_PARENT_BEFORE_WRITE hook) → 409, a
#                            log line naming the path, the original untouched;
#                            /api/kernels PUT/PATCH reject a non-object / non-string map (400), write config.json atomically;
#                            the file jail (server/file-jail.js judge, over canonicalRealpath): (a) a workspace file is served
#                            by absolute and relative path, a file outside the workspace and every agent's folder → 403
#                            "… is outside the workspace and no agent's folder — pin it to open it" on GET/HEAD, POST 403
#                            "… is outside the workspace — read-only here; edit it in the terminal" with the file untouched
#                            (writes happen only inside the workspace), a MISSING outside path 403 too (no existence
#                            oracle; inside → 404), a workspace symlink to an outside file or folder → 403 for read and
#                            write, ../ escapes (relative and absolute) → 403, a .. that lands back inside → 200; (b) a shell
#                            agent whose pane cd's outside (the detector's cwd follows) makes that folder readable (never
#                            writable) only when it is in an allowed outside root (outsideRoot: tmp, home with no dot
#                            component below it, HADRON_PIN_ROOTS — colon-separated absolute folders, real-pathed at boot; a bad
#                            entry is ignored with warnOnce "pin-roots:-" and a yellow doctor row from /api/doctor.pinRoots
#                            {roots, bad}, not exercised by a suite) — a cwd of <home>/.config/app or /proc grants nothing
#                            (403 "outside the folders Hadron opens" / "system folder"), a cwd of / grants nothing, archiving
#                            the agent takes it back; the hard-deny list wins
#                            over (b): with HADRON_CREDENTIAL_HOME = a mkdtemp HOME-like folder of FAKE stores, ~/.ssh/<key>,
#                            ~/.netrc, ~/.codex/auth.json in an agent's folder → 403 "credential store", never written, a
#                            plain file beside them 200; a workspace symlink or HARD link (nlink > 1, dev:ino against the
#                            token and every file of the stores — linkDenied) to a store file → 403; .hadron/token GET/HEAD/
#                            POST → 403 "access token", through a symlink or a hard link too; resolve-path never lights a
#                            store up (404), nor a dot-folder path or /proc/self/status (404 for anything neither readable
#                            nor pinnable); identity, not spelling: judge with platform darwin and a case-folding stat seam
#                            refuses <ws>/.HADRON/token and <home>/.SSH/id_x (case-folded lexical compare + dev:ino of the
#                            target and each parent against the tokens, stores and .hadron dirs on every request); a hard link
#                            to ANOTHER instance's token (HADRON_HOME/servers record → <ws>/.hadron/token) → 403 "access
#                            token"; linkDenied stats the single-file stores directly and walks each store dir on its own
#                            2000-entry budget — 2100 files in .ssh no longer hide a hard link to .netrc, and a linked file a
#                            walk cannot finish is 403 "could not be checked against the credential stores"; annotation create + list on a jailed file → 403; server.log says "[file]
#                            refused a read of a path in the temp folder (outside)" once per kind, reason and agent (" for <id>"
#                            when the route has one), credential/token refusals likewise, never the path or the token;
#                            the file-jail round 4: writes under any .git component (any depth/case), .claude/settings(.local).json and
#                            under .claude/hooks → 403 naming the class, .claude/notes.md/.envrc/package.json stay writable; browser profiles
#                            and keychains (SECRET_STORES: Cookies, Login Data, key4.db, *.keychain-db, chrome-profile, ~/snap, ~/Library
#                            on darwin) never read or pinned, case-folded; homeRule (HADRON_PIN_HOME=0, HOME empty/relative/"/" → off);
#                            pinRoots refuses /, HOME, above HOME and system folders; workspace == HOME: .git-credentials, .config/gh,
#                            .docker/config.json, .kube, .npmrc, .pypirc refused, the 7 shell startup files unwritable, .env writable;
#                            a FIFO → quick 400 with /api/health answering meanwhile, HEAD too, a 21 MB file → 413 with its size; .hadron
#                            reads 403 except .hadron/uploads/** (read-only); the vim editor: a file named "+!touch X" opens in vim from
#                            an argv (screen shows the file, nothing runs), an editor upgrade naming a C0/C1 name → 400 with no tmux
#                            session, outside the jail → 403, missing → 404; pins with Ctrl-O / DEL → 400; an agent's RECORDED folder
#                            outside the workspace (record seeded before a restart) is writable, its .git/config is not, and a live
#                            pane folder elsewhere outside stays read-only; round 5: the recorded folder is the record's spawnCwd
#                            (written at spawn / handoff peer only, never by the detector) — a workspace agent whose pane cd'ed outside
#                            is still read-only there after a restart, a seeded spawnCwd outside grants across restarts with the pane
#                            elsewhere, a pre-field record takes its saved cwd once ("taken as its recorded folder" logged, saved, not
#                            again on the next boot — a one-time acceptance), a spawnCwd of /, HOME or /etc grants nothing and doctor
#                            lists it, a malformed one grants nothing and is kept; writes of .mcp.json / .claude.json (any level),
#                            .cursor/mcp.json, .codex/config.toml and ~/.gitconfig + ~/.config/git/** → 403 agent-config, reads 200;
#                            a hard link in the workspace to .hadron/config.json or .hadron/agents/<id>.json → 403, HEAD too;
#                            the phone page /m, /m/ and /m/index.html is served like / — token injected, session cookie set,
#                            no-cache, SAMEORIGIN, loads /m/m.js and never /app.js, 403 for a foreign Host; GET
#                            /m/manifest.webmanifest is open, no-cache, the same allowlisted fields with id/start_url/scope "/m",
#                            named "Hadron — <workspace>", never the token, and the page links it)
#   + test-annotations.js / test-message.js / test-upload.js (v0.8 surfaces; message to a
#                            bare-shell pane is refused 409 unless force — no paste into zsh, and `hadron message` without --force
#                            exits 1 with that reason, nothing queued (ifShell "refuse"); an annotation on a file
#                            outside the workspace is 403 until the file is pinned, then scope external, stored absolute;
#                            test-upload: a non-image file is taken only with an X-Upload-Ext header (octet-stream, pdf or
#                            text/* body; the extension from an allowlist — txt md csv json log pdf zip py ipynb sh sql yaml
#                            …, else 415 ".<ext> files cannot be attached"), saved as file-<ts>-<rand>.<ext> beside the images;
#                            test-annotations runs on a
#                            private tmux socket against the claude-m34 fixture: the review trigger types "/hadron-review"
#                            once, a pane at a bare shell gets nothing and the comment's dispatchError says "not running —
#                            its pane is at a <shell> prompt")
#   + test-resume.js        (v0.9 auto-resume gate: checkpoint, tombstone, scrape validation; tracker
#                            drops a correlated id whose transcript is gone (injectable fileExists);
#                            claude's session registry (server/session-registry.js: ~/.claude/sessions/
#                            <pid>.json → exact pane match + live pid that IS claude + procStart (pidDomain = machine id, not compared)
#                            guard — procStart keeps its platform's shape: clock ticks on Linux, the `ps lstart` date
#                            string on macOS (Mac fleet 2026-09-29: every record was rejected as bad-procstart), both
#                            compared through one normaliser (sameStart: different kinds → unverified, never stale), an unknown
#                            shape is null → unverified, never a rejected record; procStartFt read like claude does;
#                            psIdentity parses ONE `ps -ww -o lstart=,comm=` pinned to LC_ALL=C TZ=UTC (how claude
#                            renders the record) with an injectable exec, argv + env asserted;
#                            none/stale/ambiguous/unavailable never match) is consulted before any
#                            scrape and replaces ANY id — pinned included — with claude's own, same id is
#                            idempotent, restoreAttempt untouched; performResume refuses a missing
#                            transcript at every confidence and its log names agent + confidence, never
#                            the session id; pane_current_command "claude.exe" (macOS) normalizes to claude)
#   + test-file-revision.js (conditional /api/file writes: revision, 409 conflict, atomicity)
#   + test-artifacts.js     (browse + suggest jail (per-level realpath revalidation, hidden files, no
#                            client cwd, suggest { base, files } contract), artifact validation on EVERY
#                            write path (append, PATCH, session-create seed) + canonical path contract
#                            incl. symlink escapes, DELETE 409, store-level lock FIFO barrier; a url artifact must be an
#                            absolute http(s) URL (a relative one → 400 saying so) and must not point at this server —
#                            127.0.0.1 / localhost (any case) / 127.x / [::1] / *.localhost / IPv4-mapped IPv6 ([::ffff:
#                            127.0.0.1] = [::ffff:7f00:1], isOwnOrigin reads the embedded IPv4) on Hadron's port → 400 "points
#                            at this Hadron server" on POST, PATCH and session create, the same host on another port is
#                            accepted; client/artifacts.js frames both url iframes through urlArtifactSandbox, which drops
#                            allow-same-origin for a same-origin url; on a private tmux socket; file jail (c): a file outside
#                            the workspace is 403 until pinned, then GET/HEAD 200 with X-File-Read-Only: readonly and POST 403
#                            read-only, while its sibling stays 403, unpin → 403 again, the pinned name swapped for a symlink to the sibling → 403 (a pin
#                            is the real path at pin time), the pinning agent archived → 403, restored → 200; pinning a
#                            credential store file or folder (HADRON_CREDENTIAL_HOME fakes), ~/.netrc, .hadron/token or a
#                            workspace symlink to a store → 400 "… is a credential store or a Hadron token — it cannot be
#                            pinned" on POST, whole-array PATCH and session-create seed, nothing on the record; a pin outside the
#                            allowed outside roots (a home dot-folder file or folder, /etc/hostname "system folder") → 400 with
#                            the reason on the same three paths, <home>/notes/ok.md pins and reads; a legacy dot-folder pin
#                            seeded before boot stays on the record through a whole-array PATCH and reads 403)
#   + test-agent-ops.js     (agent ops, on a private tmux socket: DELETE ?force=true marks the record archived and deleted
#                            before the unlink, so a save in flight (autostart, a PATCH) never writes it back — deleteAgent
#                            waits for a save holding the agent lock, then unlinks, and saveAgent of a deleted record is a
#                            no-op; pinned AND parked strict-boolean PATCH + absent-unless-true persistence;
#                            coreDismissed PATCH = array of path strings (400 on any other shape, NUL/newline, > 4096
#                            chars, > 200 entries), de-duplicated, replaced whole, absent on disk when empty, on the
#                            token-bearing list only
#                            (parking leaves tmux running and never sets archived; both survive the restart block),
#                            archive/restore lifecycle over HTTP, CLI pin/unpin/park/unpark/close/restore/ls --archived;
#                            a folder pinned as type file (`hadron artifacts pin <dir>`) is stored as a dir artifact — the live
#                            folder listing — on every write path (validateAndCanonicalizeArtifact), outside the workspace 400
#                            "… is a folder outside the workspace" (prod 2026-10-09: an agent pinned a folder, the tab errored);
#                            a whole-array PATCH revalidates with { stored } (the record's current values) — a STORED file pin
#                            whose path became a folder outside the workspace stays the file pin it was (never a 400 blocking the
#                            other entries), inside it becomes the listing, an entry NOT on the record gets the fresh-pin rule (the
#                            PATCH is no way around what POST refuses); ambiguity is decided in removeAgentArtifact under the lock
#                            ({ ambiguous: [values] } → 409); migrateFolderPinsOn also runs on restore of an archived record; `hadron artifacts unpin <path...>` (alias rm) removes a pinned file by the path that
#                            pinned it — DELETE /api/sessions/:id/artifacts with { value } alone (index undefined; index: null is
#                            a bad index → 400) matches every canonical form the path could have been stored under WITHOUT an
#                            existence gate (canonicalCandidates: workspace base + the agent's cwd base — a deleted file still
#                            unpins, test-artifacts "deleted-file case"), two different pinned artifacts under the two bases →
#                            409 naming both and the absolute path `ls` prints, nothing pinned → 404; the index+value form is unchanged;
#                            the CLI prints each removal as it lands, a duplicated path is removed once and reported once,
#                            `--auto --agent` scores the target's cwd; at boot migrateFolderPins turns every in-workspace
#                            folder still pinned as a file on an active record into a dir artifact and saves it once
#                            (test-artifacts "[boot: …]"; outside the workspace left alone);
#                            a miss exits 1 after the hits in the same call are removed; `--agent <name|id>` on artifacts
#                            pin/unpin/ls acts on that agent's panel from outside its pane (name→id resolution, ambiguous → exit 1
#                            with nothing touched, no value → exit 1), without it outside a pane the verb exits 1;
#                            `hadron ls --all` walks HADRON_HOME/servers (default ~/.hadron/servers — each server writes
#                            {workspace, port, pid} at boot, removes it on clean exit, prunes dead-pid siblings at boot;
#                            the CLI lists only live hadron-server pids, --json marks the rest stale; it sends the token of
#                            each record's workspace when readable — without it the open list names agents only)
#                            with name→id resolution — ambiguous names exit 1 with candidates; custom
#                            launchers incl. argv quoting; Bearer alias; bulk close; kernels CLI with
#                            atomic PATCH merge; /api/file .hadron write jail; restart persistence; archive kills
#                            the agent's shell/vim sub-sessions too, and adopting an orphan tmux session of an
#                            agent that has a record on disk restores that record (name/group/task/notes,
#                            un-archived) instead of saving a blank one over it — for -shN and -vim-<ts>
#                            leftovers alike, never minting "<id>-vim-<ts>"; whoami/adopt try the full
#                            suffix as an id first, so a real agent foo-vim-3 (live or archived) is never
#                            read as a vim pane of foo; triage: PATCH state done/blocked raises attentionRev
#                            once per ENTRY (same state again does not), PATCH ackRev is a non-negative
#                            integer (400 otherwise), clamped to attentionRev, never moves back, leaves state
#                            alone; {state, ackRev} in one request cannot swallow its own bump; both revs
#                            persist and survive the restart block while state resets to idle; an accepted ack
#                            stamps ackAt ("you last looked or answered", persisted, an ignored ack does not restamp it); entering `working` ACKS
#                            the outstanding raise (ackByTurn: ackRev = attentionRev + ackAt, persisted — a new turn means the operator
#                            answered, from the dashboard, the pane, or claude's phone app, prod 2026-10-08: remote-driven agents stayed
#                            "needs me" for days) and the next done raises past it, working with nothing outstanding is a no-op; test-pane-resolution
#                            pins the same on the detector path incl. a first post-boot verdict of working on an unread agent; it also pins the
#                            context meter's sticky rule at the tmux boundary (agent-process pane with the footer → contextPct,
#                            a shell foreground keeps the reading while working and drops it otherwise, read before _applySnap); it
#                            covers the boot rule: a first post-boot verdict equal to the persisted attentionState is a
#                            re-recognition, not an entry — a read agent stays read across a restart; it holds once per server
#                            boot per agent (module-level set by agent id): a second detector for the same agent (backend
#                            follow, restore) raises on done like any entry; the exemption is consumed by the first CONCLUSIVE
#                            observation (a quiet idle that matches the state included), proven with a NEW session object
#                            carrying the same id;
#                            record durability (prod 2026-10-01: a 0-byte <id>.json made the agent vanish from the dashboard
#                            while its tmux session ran on for 15 h): writeAgentFile goes through <id>.json.<pid>.tmp + rename
#                            (21 saves → no temp file, every record parses); an unreadable record at boot is moved aside to
#                            <id>.json.corrupt-<stamp>, a placeholder (name = id, Workers, recoveredFrom {file, bytes, at})
#                            is written and the agent stays listed with its tmux session as its own — never an orphan, never
#                            killed, a second restart loads the placeholder without a second quarantine; recovery never
#                            touches a GOOD record: a read ERROR (EACCES/EMFILE — e.code) is skipped in place and loads
#                            intact once readable, a stem that is not an agent id is never minted, and recovery runs at
#                            boot only — GET /api/sessions/archived over a torn record quarantines nothing; a hand-edited
#                            recoveredFrom reaches the open list sanitised; `hadron ls` and
#                            `hadron doctor` (yellow) name the quarantined file; `hadron orphans [ls --json|adopt|kill] <tmux|id>`
#                            and `--all` reach the boot-time orphan list from the CLI, `hadron ls` appends its rows; the
#                            list is re-validated on every read and before every adopt/kill — an id spawned again drops
#                            out, kill/adopt on a session a live agent now owns is 409 and kill-all skips it, a vanished
#                            session is 404; .hadron/server.log (0600) mirrors the console with the recovery and orphan
#                            lines, carrying no token and no session id, and `hadron doctor` has a row for it — a log
#                            that cannot be opened or written warns once and shows yellow (silent-failure rule))
#   + test-terminal-ws.js   (terminal pty lifecycle — the macOS ptmx-exhaustion class: normal close
#                            releases the master fd (kill+destroy), ws heartbeat reaps half-open
#                            connections' ptys, /api/health livePtys count, no fd accumulation.
#                            The OS-level fd probe self-validates (+1/-1 for a pty opened in the
#                            test's own process) and prints an honest `skip` where it can't see
#                            ptys — never a vacuous 0 === 0; the pty starts at the client's fitted
#                            size (?cols=&rows= on the WS URL, clamped to 10-1000/5-1000, non-numeric → 80x24; shell-tab + primary WS reconnect with 1→4 s backoff) so an agent
#                            switch is one attach at the window's current size, not 80x24 → resize;
#                            messages that arrive before the pty exists (the handler is registered only after tmux
#                            answered has-session + spawn; the browser's first fit lands ~30 ms after open) are kept:
#                            the last early resize is the spawn size, early input is replayed in order (prod
#                            2026-11-08: a lost resize left the pty at the URL size, xterm had moved on, a 269-col
#                            pane wrapped into 134 cols until a reload — the client's same-size suppression never
#                            re-sends);
#                            a WS for an unknown or archived id is refused with close code 4404 — never
#                            mints an agent, no pty, no shell tmux session, archived record untouched;
#                            restore → attaches again; ?shell= must be sh<N> or vim-<ts> (the client's
#                            shapes) or the upgrade is refused with 400 — no pty, no tmux session;
#                            a tab whose session name <id>-sh<N> is another agent's id (live or archived — agent
#                            "pty-b sh4" vs pty-b's sh4) is refused with 409, no pty, no tmux session;
#                            {type:"input"} on the agent's OWN WS acks its attention (persisted, ackAt stamped), on a
#                            shell-tab WS it does not, and neither do xterm's terminal-query replies (DA / CPR /
#                            focus / OSC) on the agent's WS — attaching is not typing;
#                            a tmux server that does not answer (SIGSTOP on the private one) refuses the
#                            connect with 4503 "tmux busy" after ONE timeout (a has-session timeout is
#                            never followed by new-session — isTmuxTimeout), health keeps answering, the
#                            same tab attaches once tmux answers again, /api/health.tmux counts
#                            timeouts/slow calls/busy refusals (every tmux()/tmuxAsync() call is clocked,
#                            > 500 ms logged once per 10 s); the process guard (uncaughtException /
#                            unhandledRejection, installed after listen) logs with the stack, counts on
#                            /api/health.guard (counts + lastAt only on the open GET; the error text is on
#                            the token-gated doctor payload) + a yellow doctor row, and keeps serving —
#                            proven with HADRON_TEST_THROW_UNCAUGHT; the agent's OWN terminal is refused the
#                            same way, and POST /api/sessions during the stall answers 201 with the record
#                            saved, no monitor, no tmux session, autostart skipped with a log line — the first
#                            connect after tmux answers creates the session and starts the monitor. tmux error
#                            messages name the command + exit/signal + first stderr line, never argv (a failed
#                            set-environment would otherwise put HADRON_TOKEN in server.log and the 4503 line).
#                            Note the `created` semantics: the terminal connect's async ensure is passed to
#                            startMonitor as `ensured`, so auto-resume can fire from a connect that had to
#                            create the agent's session (before, a second sync ensure always saw it existing).
#                            Prod 2026-10-05: a paging tmux (5.6 GB RSS) made the shell-tab connect's sync
#                            has-session → new-session throw uncaught, twice)
#   + test-resume-live.js   (auto-resume at the REAL boundary: private tmux server (HADRON_TMUX_SOCKET) +
#                            a process actually named claude/claude.exe; checkpoint on disk, shared-cwd
#                            refusal warned once per agent, tombstone, reboot via HADRON_BOOT_ID (same id →
#                            no second launch, new id → launches), failed resume; self-validating fixture,
#                            honest skip where tmux reports a kernel proc name instead of argv[0])
#   + test-provenance.js    (/api/health provenance — version/commit/dirty/repoRoot/startedAt/
#                            managedBy captured at boot from a throwaway git copy; `hadron version`
#                            exit 1 on stale server (HADRON_TEST_COMMIT), dirty tree, or whenever the
#                            server can't be verified — down, stalled (5s timeout), HTTP error,
#                            malformed, older build; falls back to package versions without git)
#   + test-doctor.js        (`hadron doctor` at the REAL boundary — reuses test-resume-live's fixture:
#                            shell agent (n/a), seeded claude (green "resumes as correlated"), shared-cwd
#                            claude (red, shared-cwd text), a third shared-cwd claude that a registry record
#                            (written for the fixture's real pid + pane) names → green "resumes as registry"
#                            within the no-id poll interval, row registry=matched, a dead-pid record is
#                            registry=stale and never adopted, a record for the pane's OWN claude that lacks `tmux` (claude
#                            2.1.212) is never adopted either but turns the red row into "claude 2.1.212 under this pane writes
#                            its session registry record without the tmux field — upgrade claude (2.1.284 verified)…"; a sibling
#                            shared-cwd agent with no record of its own says both facts ("no record naming this pane; N records
#                            in it lack the tmux field … none was found under this pane's process" — proof the process-tree
#                            match never crosses panes); a tmux-less record whose version is a token-shaped string reads
#                            "(version unknown)" and the string reaches neither payload nor CLI (safeVersion); the CLI header
#                            says "2 records (claude 2.1.212) lack the tmux field … ; 1 not under a pane of this tmux server (a
#                            claude outside tmux never writes the field); 1 stale (process exited or pid reused)" (never
#                            "unreadable") — a tmux-less record counts as an old claude only when its live claude sits under a
#                            pane of THIS tmux server (classifyTmuxless, one `list-panes -a`, same depth-2 ancestry walk — a
#                            deeper claude is "not under a pane", never "fine"); a live claude outside every pane (desktop
#                            app, plain terminal) never writes the field on any version; a dead or reused pid is stale; neither
#                            reaches tmuxlessVersions or the per-agent "N records in it lack the tmux field" count; an unreadable
#                            pane list places nothing (panesKnown=false, warnOnce once per server, header says "N lack the tmux
#                            field — old claude or outside tmux, the pane list could not be read", and the per-agent row falls
#                            back to old + not-under-pane with the same caveat — proven on the second boot with
#                            HADRON_TEST_DOCTOR_PANE_LIST_FAIL; test-resume pins classifyTmuxless directly); with a readable
#                            list and no old claude under any pane, a no-id row says the records exist "but none is under a
#                            pane of this tmux server — if this agent's claude was launched through a wrapper, it may be one
#                            of them" instead of "before the registry existed"; the tracker's warnOnce says "old claude or a claude
#                            outside tmux; `hadron doctor` sorts them"; payload sessionRegistry carries counts only (rejected by reason
#                            + tmuxless {oldClaude, notUnderPane, stale, panesKnown} + tmuxlessVersions, capped at 5), registryAgrees
#                            is a boolean (never an id); a pinned id with a never-seen transcript is yellow, seen-then-gone is red;
#                            a disk-seeded MANUAL id without a transcript stays on disk but is red
#                            "checkpoint transcript missing … id is kept"; claude.exe with recognition disabled via
#                            HADRON_TEST_UNRECOGNIZE_CLAUDE_CMD (red "untracked"); GET /api/doctor is
#                            token-gated (GET but authenticated), leaks no sessionId key/value; disk-seeded
#                            malformed-id AND exhausted-attempts checkpoints loaded on restart with a live
#                            pane are demoted green→red by the decideResume cross-check (evaluated against a
#                            SIMULATED next boot, so "already attempted this boot" can't mask "attempts
#                            exhausted"); a VALID correlated id whose transcript file is missing under the
#                            agent's cwd (doc-nofile — prod 2026-09-28) is red "checkpoint transcript
#                            missing" before the tracker settles and red "no session id" after it (the
#                            tracker drops the id, re-scrapes in an exclusive cwd, never in a shared one;
#                            pinned ids are never re-validated); free-string checkpoint fields (confidence/observed/desiredRuntime/
#                            restoreState) are allowlisted before emission so a corrupt on-disk value (e.g. a
#                            token in confidence) can never leak in a field or refusal message; the three
#                            timestamp fields (cleanExitAt/lastObserved/lastPersistedAt) run through
#                            safeTimestamp — a token/malformed value emits null (no leak) and a materially-future
#                            value is rejected (can't dodge the durability + decideResume freshness checks), both
#                            proven by a shell-pane doc-badts fixture; `hadron adopt <agent> --session-id`
#                            (POST /api/sessions/:id/adopt) turns a shared-cwd red into green "resumes as
#                            manual" — transcript-verified unless force, 400 malformed / 404 unverifiable,
#                            never demoted by a later scrape, survives a restart; a launchd-managed server
#                            (XPC_SERVICE_NAME) is green like systemd; CLI exits 1 on any red row (incl.
#                            hand-started server) and reports "server unreachable" first;
#                            file jail rows: the home rule in force is an info row ("home folder rule on" / "off (HADRON_PIN_HOME=0)"),
#                            payload pinRoots {roots, bad, home {on, why}, recordedNoGrant}; HADRON_PIN_ROOTS with a relative entry, /,
#                            HOME, a folder above HOME and /etc/ssl → 5 bad, 1 used, one "[file] 5 HADRON_PIN_ROOTS entries" log line
#                            and a yellow "file jail: 5 HADRON_PIN_ROOTS entries ignored" row)
#   + test-watchdog.js      (`hadron watchdog`: heartbeat file + exit-code contract 0/1/2/3; SIGSTOP'd server
#                            → wedged, --restart SIGKILLs it; every kill guard has a not-killed case)
#   + test-cli-flags.js     (unknown --flags exit 1 with `unknown option: --x`; `hadron <cmd> --help` prints
#                            usage instead of running — no server needed)
#   + test-transcript.js    (server/transcript.js — the tier-0 "last reply" reader over claude's own transcript
#                            jsonl: last prompt / last reply (all text blocks of the last assistant message) /
#                            lastActivityAt; sidechain, tool_result carriers, isMeta, compaction summaries and
#                            slash-command envelopes are never prompts or replies; tail-only stat-gated reads,
#                            torn lines dropped, no session id in the summary; a tail of pure tool traffic
#                            carries the known reply forward (fresh cache: widens the window backwards);
#                            transcriptWire clips to WIRE_TEXT + `truncated`; `context` = the last assistant
#                            usage (input + cache-creation + cache-read) against claude's window for the model
#                            (contextWindowFor: 1M for "[1m]", else 200k), sidechain ignored, carried forward,
#                            numbers only, a "<synthetic>" / isApiErrorMessage record (claude's local "Prompt is too
#                            long" refusal, every counter 0) never moves it — the card badge's fallback (contextFromPane in test-state-eval
#                            reads claude's own "N% context used" / "N% until auto-compact" / "Context low
#                            (N% remaining)" footer, bottom-most line wins, null when absent). The wire-form contract
#                            (`transcript` on /api/sessions only for a token-bearing GET and only for an
#                            adopted/correlated session id, absent for a shell agent; full text at
#                            /api/sessions/:id/transcript, 401 without token; doctor row transcriptPreview)
#                            is in test-doctor.js). Files the session touched (collectFileOps: Edit/Write/
#                            MultiEdit/NotebookEdit `file_path`/`notebook_path` are writes, Read a read, sidechain
#                            included, Bash/Glob/empty paths nothing; readTranscriptFiles: whole-file cursor in
#                            chunks that stop at a newline, a torn tail waits, a budget-sized slice that cannot
#                            end on a newline waits too (never skips), a record longer than a chunk is read whole
#                            up to FILES_MAX_LINE and past that skipped + reported (`skipped`, warnOnce in the
#                            server), a shrunken or renamed-over file (inode) restarts, a malformed timestamp is
#                            null, FILES_MAX evicts the oldest read-only entry first and flags `evicted`; filesWire:
#                            written files newest first, FILES_WIRE on the list + total + complete + truncated)
#   + test-quota.js         (quota widget — server/quota.js readers: claude's statusline receipt (allowlisted
#                            five_hour/seven_day only — rounded percentage + resets_at, `at_limit` when claude's own figure is ≥ 100 (99.5 shows 100, not at
#                            the limit; the reader's `atLimit`) —, never the session id; atomic write, rewritten on change or
#                            after 5 min), codex's rollouts newest-first by mtime across day dirs (last `rate_limits`
#                            line in a 256 KB tail, torn first line skipped; a just-launched codex owns the newest
#                            file with no rate_limits yet → the previous rollout's picture, capped at 3 files, but a
#                            newest picture of "every window reset" is null, never an older one); a window whose
#                            resets_at passed is dropped; `hadron quota-sink [--tee]` echoes stdin byte-for-byte —
#                            a 900 KB payload whole, exit waits for stdout to drain past the 64 KB pipe buffer — and
#                            exits 0 on garbage, no stdin, over-cap stdin, or an unwritable config dir; `hadron quota
#                            --install/--uninstall` wraps and unwraps the existing statusLine.command in
#                            CLAUDE_CONFIG_DIR/settings.json (idempotent, other keys untouched, .hadron-bak written,
#                            invalid JSON / non-command / string statusLine refused untouched; "ours" is the sink's shape ('…hadron.js' quota-sink) — a user
#                            command that merely mentions quota-sink is wrapped/unwrapped, never repointed or removed; a sink pointing at
#                            ANOTHER checkout's hadron.js is repointed with the wrapped command kept and `hadron
#                            quota` says "installed from ANOTHER checkout" until then; bare-sink uninstall keeps a
#                            sibling key like padding); GET /api/quota 401 without token, {claude, codex, at} with it;
#                            doctor local row info (not installed / no receipt yet) or green (receipt age + numbers);
#                            generic sources <CLAUDE_CONFIG_DIR>/hadron-quota.d/<name>.json {at, label, windows:[{label,
#                            usedPct, resetsAt}]} (readQuotaSources / parseQuotaSource — strict, a bad file skipped WHOLE,
#                            stale after 24 h (still a problem, but carrying {stale, label, at, windows} — the last picture,
#                            windows read as of the receipt's own `at` so a reset since never empties it), 16 files / 64 KB caps, names = file stems of letters/digits/_.-) → `sources`
#                            + `sourceProblems` on /api/quota, `hadron quota` lines, doctor green row per source / yellow
#                            per skipped file; the widget draws each under its label behind a neutral gauge (M24); optional
#                            per-window `detail` (1-80 printable chars → tooltip + `hadron quota`, never the bar) and `level`
#                            (ok/warn/bad — the writer's verdict replaces the 50/80 colours, warn/bad draw the number under the
#                            Show Quota threshold, `[bad]` in the CLI/doctor text); an out-of-contract value of either is ignored
#                            per FIELD, never the value echoed — the window and file stay, `notes[]` on the source names
#                            'windows[i] ("label").level ignored: …' (index AND label: an expired window is dropped from the
#                            row, and a fully reset receipt WITH a note stays a windowless source so the typo is named now) on
#                            the wire, doctor's green row, a `hadron quota` note line and a warnOnce in server.log; "" detail is
#                            absent, not a note; CLEAN also refuses U+2028/9, zero-widths, bidi overrides and BOM (label, window
#                            label and detail alike); unknown keys at both levels are allowed and not forwarded (a writer's own
#                            `budget` block) — no reserved key)
#   + test-changes.js       (Changes view, server side — server/changes.js + GET /api/sessions/:id/changes
#                            (token; a non-git cwd → {root:null, cwd}; branch + one row per `git status -z`
#                            entry with status word (modified/added/untracked/renamed+from/deleted/conflict),
#                            +/− from `diff --numstat HEAD` (staged and unstaged in one number, untracked
#                            counted by lines, binary null), `touched` only for a path THIS session's
#                            transcript wrote, 500-row cap with total/truncated, 3-s per-agent cache) and
#                            …/changes/diff?path= (one changed file's unified diff — untracked via --no-index
#                            with a repo-relative header; 400 no path, 404 for anything outside the change
#                            set incl. ../ escapes and gitignored files — a diff viewer, not a file reader;
#                            clipped at 512 KB with truncated); nothing on the record, no session id on the wire; file
#                            jail (d): a /tmp file the session's transcript WROTE is served by /api/file, a POST to it →
#                            403 "… is outside the workspace — read-only here; edit it in the terminal" with the file
#                            untouched, a /tmp file the transcript only READ → 403; the grant matches canonical paths only — a
#                            written path whose parent was swapped for a symlink elsewhere afterwards → 403; with the workspace
#                            a git repo that does not ignore .hadron, /changes lists .hadron/agents/ but never .hadron/token and
#                            its diff is refused (judge(read) + linkDenied on the real path before gitDiffFile, hard-denied rows
#                            dropped from the list, a repo root the jail would not let be read → 403);
#                            server/safe-git.js: a repo whose config plants core.fsmonitor, diff.external, a diff driver command +
#                            textconv, core.pager and filter.x.clean/smudge/process (with .gitattributes naming them) runs none of
#                            them on /changes or /changes/diff; ?path=:(glob)** is a literal path (404); no .hadron/ row is listed
#                            and a .hadron diff is 404; a FIFO in the tree neither hangs the count nor the diff)
#   + test-checkpoint.js    (`hadron checkpoint` + claude's SessionStart hook — server/checkpoint.js: (A) the agent's
#                            own handoff {goal,next,blocked,outputs,at} — strings ≤ 500 chars, control chars rejected,
#                            ≤ 20 output paths, `at` is the server clock, all-empty clears; POST /api/sessions/:id/checkpoint
#                            404 unknown/archived, persisted on the record, sanitised again on the way out so a corrupt
#                            on-disk value never reaches the wire; on the token GET /api/sessions only (the open GET has no
#                            checkpoint key); CLI set/show/clear, --goal/--next/--blocked merge over
#                            the existing checkpoint, positionals replace outputs, `--goal` without a value dies;
#                            (B) POST /api/hook/session-start — the claim claude's SessionStart hook makes (session_id +
#                            $TMUX_PANE + its own pid + transcript_path): the pane must be the agent's OWN conversation
#                            pane (the main session's active pane, what the registry keys on) on THIS tmux server (a shell
#                            tab → 409, a split of the window → 409, another agent's pane → 403, a foreign pane → 404), the
#                            pid must reach that pane through exactly ONE live claude (verifyHookClaim, depth 8 — a forged
#                            POST with a random pid → 403, a NESTED claude launched by the conversation's Bash tool → 403,
#                            proven with a real two-claude fixture), transcriptPath must be <sessionId>.jsonl under the
#                            project dir of the agent's cwd (400 / 409 — a token holder cannot pin an arbitrary UUID), `at`
#                            may not be more than 5 s in the future (400) and the stored watermark (hookAt) is the claim's
#                            `at` clamped to the server clock (applyHookClaim `now`) — a claim stamped a little ahead never
#                            refuses the genuine one /clear makes right after it; registry `matched` with another id wins over the claim (409), a same-id
#                            claim keeps a pinned provenance (registry/manual/authoritative), scraped → promoted to
#                            `hook`, a different id replaces any provenance (transcriptSeen reset unless the file exists),
#                            a claim older than the last accepted one is refused (freshness across /clear); `hadron
#                            checkpoint --hook` reads claude's stdin JSON (cap + 2-s timer), needs HADRON_PORT/TOKEN/
#                            TMUX_PANE from the pane env (never runtime.json — instances never cross), always exits 0
#                            silently; `--install-hook`/`--uninstall-hook` edit hooks.SessionStart in
#                            CLAUDE_CONFIG_DIR/settings.json (idempotent, .hadron-bak, other hooks untouched, a hook from
#                            another checkout repointed, non-object hooks refused untouched); the real flow is proven with
#                            the fixture claude running the hook from the agent's pane → confidence `hook`, doctor green
#                            "resumes as hook"; logs name the agent, never the id or the token)
#   + test-tmux-health.js   (tmux server health probe — server/tmux-health.js, prod 2026-10-05 (5.6 GB tmux paging):
#                            latency is the wall time of the state detector's own per-second `list-panes -a` batch
#                            (setProbeObserver in state-detector.js — no extra spawn), RSS/VmSwap from /proc/<pid>/status
#                            every 30 s (pid from `display-message -p #{pid}`, asked again every 5 s while unknown); without
#                            /proc (HAS_PROC decided once — macOS 2026-10-06: ENOENT per read was taken for "pid gone", so the
#                            pid was re-resolved every 5 s forever and memory never read) RSS comes from `ps -o rss=,comm= -p`
#                            (readStatusViaPs, injectable exec; comm's basename is the pid-reuse check; swap null); judge: down = the last 3 probes failed in a row — the reason says "timed out" (not answering) vs "refused at once (no tmux server?)" (state-detector passes isTmuxTimeout through the observer), a threshold of 0 disables that memory check, a reused pid (/proc Name not tmux) is dropped and re-resolved (the first
#                            answered probe clears it), warn = ≥ 3 probes over 500 ms in the 60-s window or RSS ≥
#                            HADRON_TMUX_WARN_RSS_MB (2048) / swap GROWTH ≥ HADRON_TMUX_WARN_SWAP_MB (512) within the last
#                            hour (the figure itself never warns — 4 GB of an old peak's residue is ok, +600 MB in an hour is
#                            not; a drop resets the baseline; no growth figure on the first sample); never kills anything.
#                            Scrollback cap (server/tmux.js TMUX_HISTORY_LINES, HADRON_TMUX_HISTORY_LINES, 5000, 0 = off):
#                            every Hadron-created session gets history-limit set ON THE SESSION before its real window is
#                            opened (new-session → set-option -t → new-window → kill-window ^, one tmux process) — the
#                            global option and a hand-made session on the same server keep their limit, the agent env still
#                            lands; parseHistory over `list-panes -a` (one spawn per 30-s memory sample) → health.tmux.history
#                            {panes, lines, overCap (hadron-* panes HOLDING more than the cap — a cleared pane drops out, its limit stays), overCapLines, uncapped (limit above the cap), largest (session
#                            named only for hadron-*), cap, at}, skipped while down or pid unknown; a swap CEILING
#                            (HADRON_TMUX_SWAP_CEILING_MB, 4096) warns beside the growth rule; the sample ring is cleared when
#                            the pid changes/vanishes/is reused so a hand restart never reads as growth; a failed cap chain
#                            warns once per session and counts on health.tmux.historyCapFailures (yellow doctor row);
#                            the doctor tmux row (green or degraded) carries "scrollback N lines over M panes (largest …)"
#                            plus the uncapped count as information; a yellow "tmux scrollback:" row names the panes that
#                            HOLD more than the cap with `tmux clear-history` advice and the durable remedy (recreate the
#                            session) — the live fixture proves a clear-history makes the row go away while the limit stays
#                            (folded into the paging advice when memory is already bad; absent with the cap off).
#                            Live on a private tmux server: /api/health.tmux {level, reasons, since, pid, latencyMs,
#                            latencyP95Ms, rssMb, swapMb, swapGrowthMb, memError, history, ntfy:{enabled, topicReadable}} next to the call stats;
#                            SIGSTOP → down (server stays up), SIGCONT → ok on the next probe; PATCH /api/workspace
#                            tmuxAlerts = { ntfy: boolean } only (400 otherwise, persisted in .hadron/config.json, View →
#                            Notifications → "tmux Alerts via ntfy", DEFAULT OFF); PATCH landing = "chat"|"terminal"
#                            (400 otherwise; a config without the key reads "chat" on GET — the chat view is the default
#                            landing for every agent in every browser, View → "Chat View First"); with it on, one POST to
#                            HADRON_NTFY_URL/<topic> per level change (Title/Priority/Tags headers, body names `hadron
#                            doctor` and says nothing was killed, ≤ 1 per level per 30 min, a recovery push only after a
#                            sent push), none while off; the topic (~/.ntfy_topic_log, HADRON_NTFY_TOPIC_FILE in tests) is
#                            read at send time and is on no payload and in no log line; `hadron doctor` yellow "tmux is
#                            not answering / degraded since …" row with reasons, pid, RSS/swap, p95 and the alert setting,
#                            green row carries pid/RSS/p95 when healthy; the topbar pill (#tmux-health, polls /api/health
#                            every 30 s) exists only while warn/down)
#   + test-perf-log.js      (perf log — server/perf-log.js + `hadron perf`: <ws>/.hadron/logs/perf.jsonl, one compact
#                            JSON line per sample {t, kind, …}: http = every /api request as {method, route, status, ms}
#                            with the ROUTE TEMPLATE (`/api/sessions/:id/changes`), "(unmatched)" for 404/401 — never a
#                            query string, token or agent id; tmux = calls over 500 ms {cmd, ms, timedOut} (subcommand,
#                            never argv — setSlowCallObserver in tmux.js); ws = terminal connect → first pty byte {agent,
#                            shell, ms}. Buffered, appended once a second, flushed on SIGTERM and on an aborted response too; rotated by LOCAL day (or at 32 MiB within a day, -HHMMSS suffix) to
#                            perf-YYYY-MM-DD.jsonl, 7 days kept, pruned; an unwritable file holds lines in memory (cap
#                            5000, drops counted), warns once, recovers; /api/doctor.perfLog {ok, error, lines, dropped}
#                            → yellow doctor row only when not written. `hadron perf [--since 1h|30m|2d|all] [--json]`
#                            reads live + rotated files locally (server may be down): API latency per route n/p50/p95/
#                            max/5xx sorted by count, slow tmux calls per command with the timeout count, terminal
#                            connect → first byte; garbage --since exits 1 with the grammar; malformed lines are counted
#                            and skipped; ui = browser samples from client/perf.js via POST /api/perf/client (token; ≤ 50
#                            events, validateClientPerf allowlists every field — ev freeze|switch|chatload, ms 0-600000,
#                            view from a fixed set, agent id shape, marks/scripts as short labels, anything else dropped
#                            per field, t = server clock − ago) → `hadron perf` "page freezes" (n, total, p50/p95/max),
#                            "what the page was doing when it froze" (by perfMark label / LoAF script, "(nothing marked)"),
#                            worst 5, agent switch → next frame per view, chat opened → first items drawn)
#   + test-conversation.js  (chat view foundation — server/conversation.js: the whole conversation rebuilt
#                            incrementally from claude's transcript (byte cursor, torn tail waits, replaced/shrunken
#                            file restarts with the rev/ord counters kept and `generation` bumped so a stale
#                            after= cursor still gets every new item and the client knows to drop its picture,
#                            over-long record read whole up to MAX_LINE else skipped WHOLE and counted); items in file
#                            order with `ord` (position) and `rev` (change counter): user / command (<command-name>
#                            envelope → name+args; a `! cmd` run at claude's prompt — <bash-input> — is name "!") / output (<local-command-stdout>,
#                            or <bash-stdout> + <bash-stderr>, terminal escapes stripped (stripAnsi: CSI / 8-bit CSI / an OSC whose body is one line of
#                            ≤ 4096 chars — a lone ESC ] opener loses only those two chars, linear time: 1 MB of openers or junk under 200 ms;
#                            clipStrip clips BEFORE stripping, a 4 MB result under 300 ms) — tool results too (claude's tool_result, codex
#                            CommandExecution output, Pi toolResult); claude 2.1.3xx writes a local command and its output as system
#                            `local_command` records with the same envelopes — /rc recorded as /remote-control) / meta / assistant (blocks
#                            thinking|text|tool_use grouped by message.id across records, tool_result paired onto its
#                            block — rev bumped, ord kept) / summary (isCompactSummary) / compact (compact_boundary)
#                            / turn (turn_duration) / system / queue (queue-operation); sidechain ignored, uuids
#                            deduped, text/input/result clipped with `truncated`, MAX_ITEMS eviction flags the
#                            conversation; GET /api/sessions/:id/conversation (token; tail page, ?before=ord pages
#                            back, ?after=rev returns every item changed since in REV order with `nextAfter` as the
#                            cursor for a truncated page — a result bumps an old item, so ord order is no prefix;
#                            garbage params 400; the per-request read budget stops on a read that moved nothing (a
#                            torn tail spun for the whole budget); `readable:false` = cached picture served stale,
#                            distinct from complete:false "ask again"; skipped/orphanResults/evicted are counts on
#                            the wire, warnOnce per agent and a yellow `hadron doctor` note "chat view is a floor";
#                            a shell agent is {conversationId:null}; conversationId is a hash, no session id in any
#                            body; BLOCKS_MAX blocks per assistant message; at most 8 conversations cached); the
#                            composer draft GET/PATCH /api/sessions/:id/draft {text, attachments[{id,pos}], deviceId,
#                            revision, conversationId} — revision must match (0 = none) else 409 with the stored
#                            draft, empty clears, persisted on the record, short form (no text) on the token list;
#                            `stale:true` (computed) when its conversationId is not the agent's current one; the
#                            JSON body cap is 1 MB so a DRAFT_TEXT_MAX CJK draft fits; tail-first read: a transcript over TAIL_BYTES (4 MB,
#                            HADRON_CONVERSATION_TAIL_BYTES in tests) is read from its tail — ords from TAIL_ORD_BASE,
#                            `earlier: true` until the head is read — and backfillConversation reads the head backwards a
#                            chunk at a time on "Load earlier" (backfillBefore): item for item the picture of a full forward
#                            read at every (tail, chunk) size tried, a message split over a chunk boundary merged into the
#                            held item, orphan results stashed until their tool_use is read, maxItems → headCut, a replaced
#                            file restarts; queue lines still waiting at a chunk's end are paired by replaying the tail's
#                            waitAdd/waitTake log (replayWaits: a remove takes without dup, FIFO per text, leftovers wait
#                            for a later bubble, notices too — compared with a forward read); a held message keeps its place
#                            (a line between its fragments shows above it — documented); items read back into a picture
#                            that held none carry revs an after=0 poll sees; a record repeated across the cut (same uuid) is
#                            drawn once (the chunk's seen map starts from the tail's + every earlier chunk's, SEEN_MAX newest), a call repeated after the
#                            cut keeps the result read before it (results stashed in every chunk); settings only the
#                            head set (permission mode, model, effort, title) are kept, the tail's win; the conversation cache is dropped after 2 h
#                            unpolled (was 10 min); files changed per turn: the `turn` item carries `files` {list [{path,
#                            status edited|created|deleted|moved|null, add, del, from?, approx?}], total, truncated?, partial?,
#                            subagents?} — the successful file-writing calls (claude Edit/MultiEdit/Write/NotebookEdit, codex
#                            FileChange Edit/Write/Delete, Pi edit/write) since the turn's start (the previous turn, an aborted
#                            reply, a "[Request interrupted by user" line, an error reply — Pi stopReason error, an API error record —
#                            only when the next prompt comes before any further reply: Pi's retried run, claude's retry inside a turn
#                            and codex's error before its turn item stay one turn), paths resolved against the agent's cwd
#                            (createConversation({cwd}); "src/a.ts", "./src/a.ts" and the absolute form are one row), merged per path
#                            in first-seen order (codex created-then-moved = one "created" row at the new path; a move onto a path
#                            that already has a row merges into that row — counts added, its status kept, unless it was deleted
#                            earlier in the turn: then created if the source was created, else moved), +/− from
#                            client/tool-lines.js (the chat's one line counter, imported by the server; a Write that is not a known
#                            create counts its whole content and is `approx`; a claude Write whose result wording is not recognised
#                            has status null), failed calls left out, sidechain writes not listed — `subagents` counts the subagent
#                            calls that have a result (claude Agent/Task, codex distinct sub-agent threads — the Agent card carries
#                            `agent_thread`, 12 hex of sha256 of codex's agent_thread_id, never the id) and a turn with only those
#                            gets a card with an empty list, capped at TURN_FILES_MAX (50) with truncated; a turn whose start lies
#                            beyond the read part (unread head, headCut, evicted) is `partial`, and a backfill recomputes the first
#                            held turn (rev moves when its list changed) — tail-first + backfill = the forward read turn for turn,
#                            except at the MAX_ITEMS cut (headCut): there the first held turn stays `partial` and lists only the
#                            items held; Pi gets a turn item (durationMs null) after a reply stopped stop|length, codex's
#                            turn_aborted is an aborted reply (no card))
#   + test-outbox.js        (the composer's outbox — server/outbox.js at the REAL tmux boundary (private socket + a
#                            process named claude logging what it is typed): POST /api/sessions/:id/message with a
#                            `requestId` (+ when "now"|"auto", deviceId; enter/force fixed → 400) is an outbox entry on
#                            the record {id, text, at, state, deviceId, handedAt?, error?}: the same id again is a REPLAY
#                            (nothing pasted twice, 200/202/409 by its state); `when:auto` while the pane is working is
#                            pasted at once (claude queues mid-turn input itself; the entry is stamped handedWhile:
#                            "working", else "prompt") — only while blocked → 202 queued, delivered by the 1-s dispatcher
#                            once the detector reads the prompt (head of the list; the pane is captured again under the
#                            pane lock right before the paste and a dialog on it — one the detector's verdict is still a
#                            tick behind — puts the entry back to `queued`, nothing typed into the field; a capture tmux does not
#                            answer holds it the same way, never `failed` (warnOnce + a yellow doctor note, retried with backoff up to 30 s); a hold that cannot be saved → 500 "not queued",
#                            off the record, never delivered), `when:now` (the default with a requestId) goes
#                            at once with the same screen checks as "Send now" (a dialog → 202 queued with the reason,
#                            delivered once it is answered); POST …/outbox/:entryId/send forces a queued entry out now (200 handed / 409 unless
#                            queued or when the entry is `stale` / 404) — the chat's "Send now", which overrides only the
#                            wait for the turn: a dialog on screen or an unreadable pane → 202 still queued with the reason,
#                            nothing typed; an auto entry held over HADRON_OUTBOX_HOLD_WARN_MS (60 s) → warnOnce
#                            outbox-hold:<id> + a yellow doctor note naming the reason ("claude is showing a dialog (…)"); deliveries are
#                            serialised per pane (withPaneLock — five concurrent multi-line sends arrive in order, the
#                            legacy no-requestId path takes the same lock); a shell pane → 409 `failed` with the error
#                            on the entry; handed entries are forgotten after HADRON_OUTBOX_HANDED_TTL_MS (15 min); 20
#                            entries max → 429; GET …/outbox (token) and DELETE …/outbox/:entryId (404 unknown, 409
#                            while sending) — a queued one cancelled is never typed; a restart keeps queued entries and
#                            delivers them, turns a `sending` one into `uncertain` (never re-delivered), drops malformed
#                            ones; wire form on the token list `outbox` (text clipped to 500 + chars/truncated), absent
#                            when empty; an entry stamped with the conversation id it was written for is `stale:true` once
#                            the pane's conversation changed (never dispatched); a failed/uncertain entry gives way at the cap
#                            (makeRoom) and is pruned after a day; a failure after the paste (HADRON_TEST_ENTER_FAIL: a text
#                            carrying the marker fails the pre-Enter capture where there is one, else the Enter) is `uncertain`
#                            — "could not be read before Enter" for when:now and auto, legacy 409
#                            {pasted, uncertain} — never "failed" (a retry would paste it twice), and the operator's Enter
#                            in Primary submits it once; a record that cannot be
#                            saved (agents dir 0o500) → 500 "not queued", nothing on the record, never delivered; dispatch
#                            waits for the detector's first post-boot verdict (detector.verdictSeen);
#                            `when:"idle"` (the composer bar's /model and /effort) is an `idleOnly` entry (persisted): queued while
#                            the pane is anything but idle/done or a no-dialog block claude shows at its empty prompt (SWITCH_BLOCKS:
#                            Model unavailable / Usage limit / Context full / Login needed — a switch is the way out; a ✻ "Retrying
#                            in" banner on screen still holds it, the chat bar offers the pickers there too; during such a block a switch goes past
#                            queued ordinary messages — they wait on the block it ends — on the route and in the dispatcher, switches
#                            keep their own order, heldBehind in outbox.js), held under the pane lock when the fresh capture shows a turn
#                            (a spinner line counts only if a second capture 1.1 s later differs — a leftover never moves) or a
#                            dialog, when claude's ❯ input line is not in the bottom 16 drawn rows or the pane is on the alternate
#                            screen (an editor — never typed into) or the box holds a draft (text in the box — the ❯ row down to the ──── border — that is not claude's dim SGR-2 suggestion,
#                            read with capture-pane -e — the pick would join it), or a paste was handed < 3 s ago; "Send now" cannot force it
#                            (202 still queued), and anything posted after a queued entry queues behind it, re-checked under the
#                            lock so a message cannot overtake a pick being judged (order kept); POST /interrupt sends Escape
#                            only after re-checking working + no shell + no dialog on a fresh capture under the lock, for EVERY
#                            call — the screen must read a running turn whatever the verdict says (409 "no running turn") —
#                            and once per INTERRUPT_GRACE_MS (3 s): two concurrent POSTs → one 200, one 409, one Escape;
#                            2h (HADRON_STALE_SETTLE_POLLS=8): a done read from a frozen spinner holds an idleOnly entry (202,
#                            nothing typed) and refuses a handoff (409 "middle of a turn", the entry still held); /interrupt
#                            there is offered but on the frozen screen is 409 with no Escape (a stale read sends only when a
#                            second capture 1.1 s later shows its row moved with the same label — only the timer — a strong
#                            indicator at once; an older leftover drawn during the second look is 409), and once the
#                            spinner ticks again it sends the Escape (200); once the pane
#                            reads a clean prompt the entry is delivered and /interrupt is 409 again;
#                            a ■ while the verdict is a block answers "nothing to stop — the agent is blocked (<blockReason>)";
#                            no tmux buffers / temp files / token left behind; usage limit (0 / 0b pure + 2g live): the timed send is ARMED
#                            only for a claude agent on the builtin `claude` launcher (argv exactly ["claude"]; a wrapper's account may not be
#                            the receipt's) whose block head names the subscription window (state-detector usageWindowHead → session.usageWindow,
#                            runtime): ARM = "● You've hit your session limit · resets …" and "● You've hit your 5-hour limit · resets …" (→ the
#                            receipt's five_hour window — or, when another window of the receipt is used up too and resets later (the weekly one), that
#                            later reset: a paste at the five_hour reset would meet the weekly limit and use the message up) and "∴ Goal paused · usage limit reached · send a message after it resets to continue
#                            automatic retries" (names no window → the LATEST reset of a used-up window); NEVER ARM a head saying claude continues by
#                            itself ("Goal paused · usage limit reached · continues automatically when it resets"; "Usage limit reached · set to
#                            continue automatically …" is not even a block): claude resumes the turn at the reset and the ordinary dispatcher pastes
#                            queued messages mid-turn — a timed send would race it; a goal notice with its tail cut off does not arm either;
#                            BLOCK ONLY (blocked "Usage limit", handoff offered, never sent at a reset) = "You've hit your Fable|Opus|Sonnet limit"
#                            (a model's own limit), "You've hit your usage limit" / "…your limit", out of credits / credit balance / org or team budget /
#                            monthly spend / API 429 / goal paused rate limited / any ✻ retry banner; no weekly head is read (none found in claude's
#                            records or its 2.1.357 bundle); every "You've hit your session|5-hour|Fable|Opus|Sonnet|usage limit" head blocks only
#                            with claude's ● / ⏺ bullet at column 0 AND as the last thing above the composer (between them only blank rows, a "✻ <Verb>
#                            for 3s" line with any letters ("✻ Sautéed for 2s"), "⏺ Agent "…" finished · …" rows and "  ⎿  N background shell(s)"
#                            rows; then the box's ──── border (wrapped onto two rows in a narrow pane) over the ❯ row — state-detector SUB_LIMIT_RE +
#                            lastAboveComposer; fixtures blocked-session-limit-turn-time-unicode / -agent-finished / -wrapped-border); the
#                            "✻ Worked for 4s · done 6:01 PM" form is NOT skipped — current claude ends a model reply with it, so a reply that is the
#                            limit sentence would read blocked (idle-session-limit-turn-done reads no block, pinned until a real limit screen is
#                            captured); a reply's 2-space continuation line quoting it, a lone reply line, a multi-line draft in the box read no
#                            block (test-state-eval idle-session-limit-continuation / idle-usage-limit-reply-line / idle-session-limit-draft); a
#                            model reply line that IS the limit sentence at column 0 under a bullet, last above the composer, does read blocked ·
#                            Usage limit — the card lights, "Continue in …" shows (click-only), queued messages wait; "Send now" or typing in
#                            Primary gets out, and a timed paste still needs the receipt to agree (a used-up window with a reset to come); every
#                            usage-limit fixture is synthetic — the layout of a real limit screen has not been captured; the older heads (out of
#                            credits / spend / budget / "Goal paused · …" / "Goal paused after N automatic retries") still read blocked from a
#                            2-space continuation line of a reply, with no window, and never arm; 0b runs detectState on
#                            full-screen fixtures for both lists, a reply quoting the line and the line above a later prompt read no block; unarmed →
#                            wire resetsAt null, nothing sent, a reset learned earlier in the same block kept; a used-up window is the receipt's
#                            `at_limit` (claude's own used_percentage ≥ 100 — the rounded 100 of 99.5 is not) with a reset still to come and after
#                            the block's start (usageSince); the receipt's own `at` is not compared (the sink rewrites an unchanged picture only
#                            every 5 min, and usageSince is the restart time after a Hadron restart during the block — a receipt written 3 min
#                            before the block arms, a restart re-arms from it, a window that reset before the block gives nothing); none → doctor
#                            note "gives no reset time"; first attempt at reset + USAGE_GRACE_MS (90 s, HADRON_USAGE_GRACE_MS); every attempt
#                            counts, two per reset (usageTry {for, n, at, entry, landed}): a paste that landed (handed, or uncertain — e.pasted)
#                            with claude back on the limit → nothing more for that reset, the NEXT queued entry is not sent (wire gaveUp +
#                            stopReason); an attempt that failed before the paste → the entry back to queued and the SAME entry once more
#                            USAGE_RETRY_MS (15 min, HADRON_USAGE_RETRY_MS) later, only while it is still first in the queue (a stale entry — written for
#                            an earlier conversation — ahead of it is skipped as the dispatcher skips it, never "no longer first"); a later reset restarts
#                            the count; idle/done forgets it all; a held attempt never counts. Under the pane lock the attempt is re-judged:
#                            usageReady again (a block that changed while it waited for the lock → back to queued, nothing typed — proven with
#                            HADRON_TEST_USAGE_PICK_HOLD, a file whose existence holds the picked delivery inside the lock while the test flips the
#                            pane to Login needed), then the FRESH capture: still the same kind of usage-window screen, no dialog (claudeDialogHold — a
#                            reply above claude's box quoting a permission menu is transcript: 2g's session-limit screen carries one), claude's empty ❯
#                            (a draft holds it, nothing joined), no turn or "Retrying in" banner (the anchored RETRYING_RE, retryBannerLine), nothing
#                            queued ahead; a hold is s.usageHold {reason, since} (runtime), retried every 2 s; a queued switch (/model, /effort —
#                            idle-only, judged first during the block) as the dispatcher's next while the head message is due is a hold too
#                            (usageSwitchHold: reason names the switch, `switch` marks it, cleared when the switch is no longer next or the outbox
#                            empties, a hold the paste set is left alone), and once more than
#                            USAGE_HOLD_WARN_MS (5 min, HADRON_USAGE_HOLD_WARN_MS) past due → wire holdReason + warnOnce usage-hold:<id> + a yellow
#                            doctor note; gaveUp → a yellow doctor note "nothing more is sent after the usage-limit reset — <stopReason>"; armed with
#                            no receipt file → a yellow doctor note "no quota receipt exists"; usage* fields are
#                            runtime-only (not on the record, dropped on backend follow); 2g live: the goal-paused "send a message after it resets" screen for the hold / race /
#                            draft cases, claude's session-limit screen for the landed attempt → gaveUp with the next entry kept, a weekly-only
#                            used-up receipt sends nothing there, a later five_hour reset sends the head entry only, five_hour + weekly used up with
#                            the weekly resetting later → the wire waits for the weekly reset and nothing goes at the five_hour one;
#                            wire `usageLimit: {resetsAt, sendAt, retry?, gaveUp? + stopReason, holdReason?}` while so blocked and `handoffTo` (the backends
#                            the handoff route would accept, handoffLauncher memoised 2 s), both on the token-bearing list only; the server's paste
#                            temp dirs land in a TMPDIR of the run, so "no hadron-msg-* temp dirs" never counts another process's — chat.js:
#                            the HEAD queued row "Send when the limit resets · HH:MM" ("Fri 09:00" when not today), later rows "Follows the first
#                            queued message", retry / gaveUp ("Not sent after the limit reset — <stopReason>. Still queued: it goes when claude is back
#                            at its prompt, or use Send now / Edit / ×" — the entry stays queued and the ordinary dispatcher sends it at the prompt) / holdReason /
#                            "reset time unknown" rows; live line "Continue in Codex / Cursor /
#                            Claude" buttons on a Usage limit block; app.js context menu offers handoffTo)
#   + test-dialog.js        (permission cards — server/dialog.js parseDialog over the pane: the dialog claude shows
#                            (fixtures blocked-dialog-*-v2 from claude 2.1.304: Bash / Write / WebFetch permission, the
#                            amend line after Tab, AskUserQuestion, plan approval, folder trust) → {kind permission|plan|
#                            question|select, title, question, sections [{code, text}] split on ╌ fences (code dedented),
#                            options [{n, label, selected, detail? (the option's continuation lines), sepAbove?, text?
#                            (opens a text field), disabled? (claude's "(disabled)" row — its digit is ignored: the card's
#                            button is inert and the answer route 409s, prod 2026-11-27 an old claude's /model picker)}], hints, numbered, cancel (Esc hint or an "(esc)" option), amend (Tab
#                            to amend), truncated?, key (8-hex hash of body + options + hints + the dialog's UNCLIPPED rows,
#                            the ❯ marker blanked — the same screen is the same key, options that differ only past a row's
#                            1000-char clip, the 240-char line clip or the 40-line cap are different keys; `render` hashes
#                            the unclipped screen)}; the Tip line and the preamble above the first ──── are dropped, a body over 40
#                            lines keeps its LAST lines (the question) and says truncated, so does a prose line cut at the 240-char clip (a code row — the command, the diff — goes out whole) or a row
#                            cut at MAX_ROW (the phone shows such a dialog incomplete), non-dialog panes → null; on
#                            the 5a/5b blocked verdicts, `session.dialog` runtime-only (refreshed every capture while
#                            blocked, `at` kept across captures of the same screen, cleared when the state leaves blocked,
#                            never on the record), on the token-bearing list only. POST /api/sessions/:id/dialog/answer
#                            {action option|cancel|amend, n?, text?, key, at?} (at, optional: the showing answered — another
#                            showing of the same key → 409 "the dialog was shown again", nothing typed; not a string → 400) at the REAL tmux boundary (private socket +
#                            test/e2e/fixtures/claude-m34.sh, a process named claude showing the Bash dialog and logging
#                            each key; W shows a WebFetch dialog whose option 3 opens a text field): the pane is captured and parsed AGAIN under withPaneLock and the keystrokes
#                            come from that fresh read (a screen that no longer shows the key → 409 and the wire takes
#                            the fresh picture); a numbered option types its digit (a digit submits in claude's dialogs;
#                            n > 9 → 409, two digits would pick option 1), text on an option that opens no text field → 409 "option N opens
#                            no text field — the text was not sent" (checked before and again under the lock, nothing typed), + text → the text and Enter after the screen
#                            changed (the field opened; bounded wait, else 409 + answerError); an unnumbered row →
#                            Down/Up from where the ❯ IS in the pane (the operator moved it in the terminal → the wire
#                            and the card follow, the click still lands on the row it names), then Enter; cancel →
#                            Escape; amend → Tab, wait for the amend line, the text, Enter; then wake + ackByInput; the
#                            key must be the dialog on screen — a stale key, no dialog, an answered dialog, amend on a
#                            dialog without Tab, an unknown n → 409 carrying {state, blockReason, dialog} so the card
#                            repaints from the truth; `answeredAt` is stamped only once every keystroke went in (a tmux
#                            failure → 500 carrying the dialog with `answerError`, answerable again) and refuses a
#                            second answer only while the SAME screen is up (`render` = hash of the whole screen: the
#                            same dialog drawn again after a retried tool keeps its key and is a new showing with a new
#                            `at`) and the keystroke is recent (DIALOG_ANSWER_GRACE_MS 10 s, HADRON_DIALOG_ANSWER_GRACE_MS
#                            in tests — a dialog claude never took the answer for is answerable again); an unnumbered
#                            ❯ list without claude's hint row is not a dialog (quoted output), nor are ❯ rows between two box
#                            rules (a multi-line draft in the composer) or a list claude's input box ENCLOSES (listInInputBox: the
#                            composer's ❯/"!" row at column 0 right under a box rule — no other box's lower rule — as a row of
#                            its own above the list, reached over non-rule rows, AND a box rule or claude's footer under the
#                            list, AND no hint row under that closure; blank and hint rows inside are the draft's (claude does
#                            not draw its box with typed text above a dialog in the same pair of rules — an assumption from the
#                            fixtures, not a capture); a list ON the composer row is the dialog when numbered, and when
#                            unnumbered unless the box closes over non-blank rows none starting with a key (prose like "and
#                            bind ctrl+g" is draft text; draft × hint matrix: 32 of 168 read as the dialog); anything less is
#                            the dialog — a missed dialog gets a queued message pasted into it, a card over a draft types into
#                            it: a rule alone above "1." or a picker under a "❯ /x" row parses with every option), and claude's mode line "(shift+tab to cycle)" is
#                            never a hint row — it ends an unnumbered sibling run, so a draft over the mode line and the
#                            task HUD's "↑/↓ to select" row is no select card (draft × footer matrix; every dialog fixture
#                            with claude's footer appended, with and without a rule, parses as before); a "Needs input" screen the
#                            parser cannot read counts on session.dialogMisses, warnOnce + a yellow doctor note
#                            (silent-failure rule; the answer route's own re-read never counts — a dialog that went
#                            away before the click is not a parser miss); 400 on shape (text one line ≤ 500 chars —
#                            dialog text deliberately goes in with send-keys -l, NOT the buffer-paste path of
#                            /message: a paste into claude's dialog field is not proven and the field is one line;
#                            -l is reliable only for short text, hence the cap); no token → 401. Keystroke guards (same
#                            fixture: `P` arms a dialog on the next printable byte, $2 picks the start screen idle/trust/
#                            bash dialog): legacy /message to claude re-captures the pane under the pane lock and refuses
#                            409 with nothing typed while a dialog is up (claudeDialogHold = detectState's "Needs input"
#                            verdict OR the parse guard: parseDialog anywhere on the pane, the box's enclosed draft included,
#                            standing down only when claude's composer is drawn below the parsed block, or — between paste
#                            and Enter — when the box holds exactly the text just pasted, every row of it from the ❯ row to
#                            the closing rule, spacing aside (a paste "1" over a box that also holds a selection's other
#                            options and its hint row is held); so it never holds less than
#                            a5d73e2's bare parseDialog check, a quoted menu that check held included; an API-error block is
#                            no dialog), force included (force = paste into a bare
#                            shell, never answer a dialog), `hadron message` (an outbox entry: requestId cli-<uuid>, when auto,
#                            ifShell "refuse" — a pane at a shell prompt is refused 409 before anything is queued; --no-enter /
#                            --force keep the legacy path) prints "queued for …; nothing was typed" and exits 0, nothing in the
#                            pane, and the dispatcher types and submits it once the dialog is answered — once; the screen is
#                            read again between the paste and the Enter (claudeEnterHold over state-detector enterHoldReads: a
#                            clear first read sends at once; after a read that is a dialog, up to 5 reads 600 ms apart, and
#                            Enter goes only after TWO clear reads in a row — one clear frame between two frames of a dialog
#                            never lets it in (unit: D C D D D, D C D C D, D D D D C held; D C C, D D D C C sent) — logged
#                            "[message] <tmux>: the screen read as a dialog (verdict|parse|hint) after the paste and read clear
#                            twice in a row by read N — Enter sent" / "Enter not sent — … did not read clear twice in a row
#                            within N reads"; the rule and the read, never the screen; a `hadron message` entry carries
#                            conversation "any": no conversation stamp, a /clear before delivery does not make it stale) — a dialog that came
#                            up in between and stays gets no Enter: legacy 409 {pasted:true}, an outbox entry `uncertain`;
#                            13b: a NAMED session's box (top border "──── <name> ─", one dash after the label — composer.js
#                            RULE_RE / state-detector isRuleRow) holding a multi-line paste, with "ctrl+g to edit in Vim" on its
#                            statusline row, is the composer: the message via cli, legacy and outbox is submitted once each, the
#                            agent never reads blocked, no re-read needed (prod 2026-12-27: such a box read "Needs input", the
#                            Enter was held and a human pressed it; fixture claude-m34.sh modes `named` / `flash`); a
#                            dialog-looking frame drawn for 1.2 s after the paste is re-read and gets its Enter; claude's input
#                            box is never a dialog (server/composer.js findComposer: a column-0 ❯ row under a ──── rule —
#                            or two rows under it when the row between is the short rest of that rule wrapped —, its
#                            two-space continuation rows (a frame whose top rule closes a box of its own ❯ row is what that
#                            box opened — a picker between rules under "❯ /model" — and the box above is the composer), the closing rule, and footer rows to the last drawn row — the
#                            operator's statusline, arbitrary text: never read for a hint, a dialog phrase or options (only a
#                            picker under the box is read — footerPicker: two or more consecutively numbered rows, one marked
#                            ❯, a structure no statusline draws; its effort and hint rows then read with it — a list on the ❯
#                            row ("❯ 1." … "4.", consecutive) whose next number is the first footer row ("5. Chat about this"
#                            under AskUserQuestion's own rule) is one list in a dialog's frame, no composer); the footer makes the box no
#                            composer only on strong editor chrome: a row with two nano key tokens ("^G Help   ^O Write Out"),
#                            a whole-row vi mode / message row ("-- INSERT --", '"file" 2L, 40B'), the prompt-editor file name,
#                            or two "~" rows in a row — one "~", "ctrl+g to edit", "Enter to select a task", "Esc to cancel"
#                            or "Allow once" there is statusline: a rule pair over strong chrome is text in an editor's
#                            buffer, no composer; with no composer, the prompt-editor file named on screen and editor chrome
#                            in the bottom 3 rows is blocked "Needs input" before any step that can read working (a buffer
#                            holding "⎿ Waiting…" included); a dialog hint row (Esc to cancel / Enter to select|confirm /
#                            Tab to amend / ↑/↓ to navigate, wrapped over two rows too) inside the box, or in the bottom 5 rows
#                            when no rule pair is on screen at all, holds the keystroke gate by itself (hintGuard) unless the box is the text just
#                            pasted; the gate's parse reads a blank row between two options (optionBlock {draft}); liveDialog
#                            = detectState's card when it reads "Needs input", else null, the dialog key hashed over the
#                            unclipped rows both ways): claudeDialogHold,
#                            detectState's selection / "Needs input" steps (rows inside the box only — a picker under
#                            "❯ /x" is still read; a list inside the box, a numbered one on the composer's own row
#                            included, is the draft for the state and the card — the keystroke gate's parse guard still
#                            holds it until it is the text just pasted), the answer route skips it; the task HUD's
#                            "↑/↓ to select · Enter to view" row in the footer is no dialog hint (HUD_RE); the verdict
#                            counts a parsed dialog only at the bottom of the pane (dialogAtBottom, rows judged by
#                            position — an option row; a continuation row = indented text in an unbroken run right under
#                            its option, never a rule or a ❯ row; a hint row the parser read, or 2-4 adjacent plain rows whose
#                            joined text is a hint row ("Esc to" / "cancel", "Tab to" / "amend") right under the options;
#                            "Esc to cancel" wrapped is still the phrase for step 4 (with no composer drawn); the text-field
#                            flag comes from a numbered option's first label row alone (a phrase wrapped onto the next row opens
#                            no text field — a click in Primary; an unnumbered list opens none); the "(esc)" cancel comes from the option's label: its row plus
#                            the continuation rows that are the label wrapped (indentation first: a row at the label's text
#                            column whose row above reached the dialog's width, read off its rules — any other indent, a row
#                            that alone reads "Type something…" or "(esc)", and every doubtful row is description), in a question (☐ title or ↑/↓ hint) never the description rows under an option
#                            ("Type something to see suggestions" under option 1 is no text field), in any other dialog every
#                            continuation row); one quoted above a
#                            running tool is no verdict and no card (the parse guard holds it), a rule between them too: a "● Tool(" call or "⎿" row under the rule is
#                            transcript; a list or a dialog phrase above the turn's spinner row is never the question; with
#                            no composer, a ❯ row findBox finds unframed is an old prompt and a spinner or running-tool row
#                            under it is the live turn — unless a parsed option block or a permission phrase is under that
#                            row (the approval it waits for); a picker's frame under "❯ /x" is found over a wrapped shared
#                            border (consecutive rule rows); the prompt-editor file name counts anywhere with no composer
#                            drawn (nano's top row, vi's bottom rows, a ❯ line in the edited prompt) — with the box on screen
#                            a reply or a draft naming it is text; the gates read without altScreen: with it detectState only
#                            turns non-editor screens into working, which removes holds; the usage-reset delivery is held by the
#                            same claudeDialogHold), so text the paste
#                            just put in the box — wrapped, multi-line, starting "1. ", quoting a dialog — is no hold: with
#                            `composer` as the fixture's first screen (box + bypass footer, wrapped echo, SUBMIT logged
#                            base64) each such text via outbox auto, legacy /message and attributed `hadron message` is
#                            submitted exactly once, and left in the box (enter:false) it reads idle with no card (unit 1b:
#                            the same on spliced captures, every blocked-dialog-*-v2 fixture still a dialog, an earlier
#                            "❯ 1. …" prompt or a reply quoting a dialog above an empty box no hold; unit 1c: the card follows the
#                            verdict, the gate holds on the verdict or the parse guard, on 27 review shapes, each alone and under an earlier exchange — a picker
#                            under "❯ /x" with no hint row and a numbered dialog between two rules ("❯ 2." selected) are
#                            blocked with their cards; a numbered draft (a blank row in it, or a task row naming ctrl+g under
#                            the box) is the draft; an open live box ends findBox's search (an older ❯ above is history); a
#                            wrapped top border is skipped above the box (its banner / wait rows read); a session limit over
#                            a labelled top border is Usage limit; a "* item…" row above a "✻ Worked for 4s · done …" row
#                            is no spinner; a wrapped WebFetch dialog, a picker between rules under "❯ /x" over a statusline,
#                            a quoted menu under the operator's prompt with a thinking / running-tool row under it, a banner
#                            over a wrapped labelled top border; a question / Bash approval whose hint row wrapped, a picker under a
#                            wrapped shared border, nano / vi on the prompt file — blocked; a quoted menu (its detail naming ❯)
#                            above a drawn empty box — idle, no hold; property: every blocked-dialog fixture × as captured /
#                            60 / 50 / 40 / 30 columns × plain / long labels × bare / under an exchange × each parsed hint row
#                            split at every word boundary (1020 screens) holds claudeDialogHold and reads "Needs input" with
#                            liveDialog's card, holds before the Enter of a paste "1" / "2" / "y" / "Yes" (4080 reads), gives
#                            no option a text flag the capture lacks (as captured: the same flags); reverse: no idle-* fixture is held
#                            or carded, nor one with a draft in its box read with that draft as the paste; a numbered draft in
#                            the box (as drawn, wrapped at 30 / 20) is held unless the paste is its whole text — a paste of
#                            part of it is held; third review: a selection framed by two rules over a mode line is held before
#                            the paste and before the Enter of "1" / "2" / "y" / "Yes", nano's buffer holding a selection and a
#                            ❯ box between rules over its key rows has no composer and reads blocked "Needs input", a question
#                            whose option 1 description says "Type something…" flags only option 3 — each as given and at 40 /
#                            30 columns, bare and under an exchange; an empty box over claude's mode line / statusline /
#                            "? for shortcuts" is a composer, not held; fifth review: a numbered paste over a statusline "  ● Opus |
#                            main | 58%" goes (composer, Enter not held), a question whose option 1 label nearly fills the width
#                            over a "Type something…" description flags only option 3, nano's buffer on the prompt file holding
#                            a ❯ prompt and "⎿ Waiting…" is blocked and held, framed options with a blank row between them over
#                            "Esc to cancel" are held before the paste and the Enter — each as given and at 40 / 30 columns,
#                            bare and under an exchange; sixth review: an empty box over the statusline "● Opus · Enter to select
#                            a task" is not held before the paste nor the Enter, a numbered paste over "● Opus | ctrl+g to edit"
#                            gets its Enter, an AskUserQuestion option "Use inferred return type" over the description
#                            "Something TS can infer" has no text flag — each as given and at 40 / 30 columns, bare and under
#                            an exchange; one "~", "ctrl+g to edit", "Esc to cancel", "❯ Enter to select", "Allow once" or "^G
#                            Help" under an empty box is a composer at the prompt, not held; two "~" rows, a nano key-pair row,
#                            "-- INSERT --" or a vi file message there is no composer; a picker under "❯ /model" over an effort row
#                            and a hint is blocked, a numbered list cut by its own rule ("4." under it) is no composer and
#                            blocked, a numbered paste over "  2. ok · main" / "1. build · 2. test" / "● 1. main" gets its
#                            Enter; generated panes (3000, seed 20261225,
#                            widths 30-120, composed from exchange / dialog / framed list / editor / idle box fragments, hint
#                            rows wrapped, blank rows between options, statusline rows built from the matchers' own phrases
#                            with ordinary words and · | ● separators (a draw that is strong editor chrome is drawn again),
#                            option labels and descriptions ending in words that complete a text / cancel phrase when joined):
#                            every dialog, framed list and prompt editor is held before the paste and the Enter, an idle empty
#                            box is not held, an idle box is not held before the Enter of its own draft (plain, numbered,
#                            slash), a text flag appears only on a numbered option whose first label row holds the phrase;
#                            the same generator at 200k panes against a5d73e2's keystroke paths runs outside the suite); the annotation review
#                            trigger takes the pane lock and refuses a bare shell, an unreadable pane, a dialog or a turn on
#                            screen (dispatchError, nothing typed) and reads the screen again 250 ms after typing, before
#                            its Enter (a dialog up by then → dispatchError, no Enter), a retry types it once; /interrupt
#                            refuses 409 on a fresh read that is a dialog (claudeDialogHold — a Needs-input screen the parser
#                            cannot read included) while the verdict still says working — no Escape; a block that is no dialog
#                            (the fixture's R: claude's API retry banner over its box) gets the Escape, and while the verdict
#                            reads it blocked the 409 names the reason ("… blocked (API error)"); the plan dialog drawn
#                            box-like is a dialog by its "ctrl+g to edit" row (composer.js shares dialog.js's hint list
#                            minus "shift+tab", which the box's footer says too); autostart of a claude-kind launcher — or a kind-less one whose pane runs claude
#                            (pane command or its direct child, 10 s) — waits for claude's empty ❯ box (1-s polls under the
#                            pane lock, never typing into the folder-trust or any dialog, HADRON_CLAUDE_AUTOSTART_WAIT_MS,
#                            default 120 s) — the task goes once the trust screen is answered; never ready → nothing typed,
#                            one [autostart] log line, warnOnce autostart:<id> and runtime-only autostartError → doctor row
#                            " · autostart: …" (yellow); `autostartPending: true` is on the record until the task is typed
#                            (then autostartedAt is stamped), any message is delivered, the operator types into the agent's own
#                            terminal, or the record is revived or restored; boot never types it, doctor says so
#                            once no launch holds the pane; an autostart stops when its agent object is no longer the live
#                            one and DELETE releases launchLocks — spawn → force delete → spawn the same id types only the
#                            new task, once)
#   + test-shell-run.js     (▷ Run on a chat code block — POST /api/sessions/:id/shell-run {text, shell?, dryRun?, cwd?, expectNew?}
#                            (token) at the REAL tmux boundary (private socket): server/shell-run.js RUN_CHAR is client/chat.js
#                            CHAT_RUN_CHAR character for character (the suite reads both); every line printable ASCII / CJK with
#                            single spaces, no combining mark ((?!\p{M})), no conjoining jamo (U+1160-11FF, U+D7B0-D7FF), no `!`
#                            and no line starting `^` (history expansion), no line starting "$ ", ≤ 20 lines, ≤ 2000 chars, else 400; a single line is one
#                            command LINE, which may hold several commands (`;`, `&&`, `$(…)`), and must be complete — a trailing
#                            `\` or a `<<` heredoc start (`<<<` is fine; a `<<` shift inside a `$(( … ))` / `(( … ))` with no
#                            parentheses inside it too) is 400 "not a complete command line: it contains << (heredoc) or ends in \";
#                            shell is a hint
#                            (sh<N>, else 400); 404 unknown or archived agent (no tmux session made), 401 without token. Typed only
#                            into a RUN TAB — an sh<N> tab this server process opened for Run (runtime-only, per agent: after a
#                            restart a new one is opened, an operator's or another device's tab is never typed into), at most 3 per
#                            agent (all busy → 409 {busy} "… — close one (×) to open a new run tab"); a tab name that is another agent's id (live or archived) is skipped.
#                            Identity: the tab's #{session_id} + #{pane_id} + shell pid are recorded at creation and read back with
#                            #{pane_pipe} in the same display-message on every look — a run tab closed with × (DELETE /shells/:name
#                            drops it), killed, or recreated under the same name (the operator's "+" takes the lowest free n; a
#                            shell-tab reconnect recreates the session) is forgotten with its state file and never typed into; an
#                            agent archived drops its run tabs. Every tmux call on a known run tab (look, paste, Enter, capture)
#                            targets its recorded pane id %N, never the name (tmux.js tmuxArgv makes every bare session name
#                            exact `=name:` too): the tab killed between the check and the paste (HADRON_TEST_RUN_GAP) → the paste
#                            fails, nothing reaches …-sh1x / …-sh10 or the agent's pane; DELETE /shells/sh1 with no sh1 leaves
#                            …-sh1x and …-sh10 alive. Watcher: `pipe-pane -O` runs a perl filter that keeps ONLY the
#                            current state in a 2-byte 0600 file (seek 0 / truncate, written on change — 300 000 toggles leave 2
#                            bytes): bracketed paste h/l from \e[?2004h/l (tmux 3.4 has no format for it) and the prompt marker
#                            A/C; pane_pipe != 1 (no perl, watcher died) → the tab is passed over, warnOnce
#                            "shell-run-watch:<id>", session.runWatchFails (runtime-only) → yellow `hadron doctor` row, and a
#                            new tab whose watcher cannot start is killed with 409 {watch} "the run tab's watcher is not running"
#                            (HADRON_TEST_RUN_WATCH_FAIL). Shell integration: when the server's default-shell is bash and
#                            default-command is empty, the run tab's shell is respawned `bash --rcfile <0600 rc in the run dir>
#                            -i`; the rc deletes itself, reads the login files as a login bash does (/etc/profile, then the first of
#                            ~/.bash_profile, ~/.bash_login, ~/.profile — ~/.bashrc only through them, so it is read once; a PATH
#                            entry in ~/.profile is in a Run's PATH), turns history expansion off (`set +H`, after the login files), and on bash ≥ 4.4 (PS0; __hadron_bash_ok over BASH_VERSINFO —
#                            older bash, e.g. macOS's 3.2, sets no marker and the tab is a non-integrated one) appends to PROMPT_COMMAND (array-aware) a function
#                            printing OSC 133;A;<nonce>, the same marker to PS1, and to PS0 OSC 133;C;<nonce> (32 hex digits from
#                            the server, passed to the watcher through a nonce file it unlinks on start; none of the three exported); the watcher records A
#                            and C only with the right nonce; every other 133 marker (a terminal's own shell integration in
#                            ~/.bashrc: bare 133;A/B/C/D) moves nothing — such a tab integrates and runs several lines. The last
#                            marker decides for an integrated tab: C (a command of Hadron's or the operator's, or a builtin reader
#                            — `read -e -p "$ "`, `select` with PS3='$ ' — which draws no prompt) is busy until the next A, at any
#                            age: the reader gets nothing, the next unbound Run opens another tab, a confirmed one naming it is 409.
#                            A block that sets `PROMPT_COMMAND=` keeps the tab integrated (PS1 still draws A: single and multi-line
#                            runs go on there); one that replaces PS1 as well leaves the tab busy for good and Run opens another. Ready = the pane's foreground is a shell AND owns
#                            the terminal (ps tpgid == pane pid; otherwise "a command is running in it", or "the tab's shell is not
#                            in the foreground of its terminal" when pane_pid is no shell), not alternate screen / copy mode, the
#                            cursor row is a prompt with nothing after the cursor (an operator's unsent text is never joined), and
#                            for an integrated tab the last marker is the prompt AND the shell has no child in its own process group
#                            (a forged prompt marker over `set +m; sleep` → not typed) (a `read -e -p '$ '`, `printf '\e[?2004h'; read`
#                            or a nested `bash -c "read -e"` in the tab → 409, nothing typed); a tab without integration (dash,
#                            another default shell) needs its shell to have no child process and takes single lines only; two
#                            looks 150 ms apart agree; ready tab → withPaneLock: paste (bracketed buffer path), the guard re-reads
#                            the tab (paste mode and the multi-line rule too), beforeEnter checks the same pane is still at its
#                            prompt (else 409 {pasted, unsent} "the text is in shN unsent"), Enter, then the lock is held ≤ 1 s
#                            until the command took the terminal or the prompt came back (two concurrent Runs never share a tab; a
#                            duplicate new-session is "exists", the next name is picked). Multi-line only into an integrated tab
#                            with bracketed paste on, else 409 {multiline}; three lines arrive as ONE bracketed paste then one
#                            Enter (a fixture run as "bash" logs the raw bytes). Binding: dryRun answers {shell, cwd, created} with
#                            nothing typed; a multi-line run must send what the confirm row showed — {shell, cwd} or {expectNew:
#                            true, cwd} (400 otherwise) — and is typed only into that tab (or a new one in the agent's cwd) when its
#                            live cwd (realpath) equals the confirmed one, else 409 {changed} "changed since you confirmed —
#                            confirm again"; a one-line run into a tab outside the agent's cwd is 409 {confirm, shell, cwd} unless
#                            bound. At boot, run dirs /tmp/hadron-run-<pid>-XXXXXX of dead pids (strict name, our uid, kill(pid, 0)
#                            = ESRCH only) are removed, and a leftover pipe is turned off (`pipe-pane -t %N`, the session stays) only
#                            when it is provably a gone server's watcher of this workspace (stopLeftoverRunWatchers): the session is
#                            <prefix>-<id>-sh<N> with <id> an agent record here, one pane with a pipe, exactly one process under the
#                            tmux server with argv `perl …/hadron-run-<pid>-XXXXXX/watch.pl <dir>/<id>-sh<N>-<hex> <dir>/<id>-sh<N>-<hex>.n`
#                            (the stem names the tab) and <pid> no live Hadron server — a second server for workspace "<ws>-x" on
#                            the same tmux keeps its live watcher and its tab across this server's boot, an operator's `pipe-pane
#                            'cat >/dev/null'` on a matching session is left alone (warnOnce "shell-run-leftover:<session>"). The reply names the tab's live cwd; the log names agent + tab, never the
#                            text, the nonce or the token. Residuals — a run tab is trusted only as far as the blocks already run
#                            in it: the nonce is readable by the tab shell's own builtins (`declare -f`, `echo "$PS0"`), so a block
#                            that prints a forged prompt marker and sits in the builtin `read` takes the next Run as input (the
#                            client says "Typed into shN", never "Ran" — the tab shows what happened); dash's `printf '$ '; read x`
#                            is undetectable (single-line + no-child gate only); zsh and fish are not installed here — no
#                            integration, untested; bash 3.2 was not run (the version gate is tested with faked versions); the
#                            tpgid / child checks use Linux ps and are untested on macOS)
#   + test-cursor-state.js  (cursor backend — server/cursor-state.js over real cursor-agent 2026.11.x captures
#                            and Grok Build 2.0.13 ones (fixtures/cursor/grok-*, cursor-agent's successor: one backend, two
#                            dialects — cursorDialect = "grok" when the launcher's realpath basename is agent-host|grok,
#                            launcherDialect resolves a bare argv[0] through absolute PATH entries only): Grok's box composer
#                            (╭─╮ / │ ❯ draft │ / ╰── Grok 4.7 ─╯, model from the border, context from "16k / 256k") → at the
#                            prompt; "Ctrl+c:cancel" under the box → working, a "[stop]" line right above it alone → working
#                            stale; a ┃-gutter dialog over a hint row (blank rows between skipped) → blocked "Needs input" with
#                            cursorDialog approval (1/5:select · "Yes, proceed") or question (Tab:next answer), options keyed
#                            1-9/a-z, keyless rows key null; sign-in screens with no composer → blocked "Login needed" {kind
#                            login}; Grok's trust screen (grok-trust, a live 2.0.13 capture: question centred, "Yes, proceed   y"
#                            key after the label or "y Yes, proceed" before it, version footer pinned to the bottom row 27 rows
#                            down) → blocked trust, anchored on the question (readGrokTrust: yes-row within 10 rows, nothing under
#                            the options but the no-row / key hint / footer); sign-in / dialog text above a drawn composer is
#                            transcript; Grok's terminal title (tmux #{pane_title} — every tmux call carries -u (tmuxArgv): a
#                            server without LANG (launchd) read the title's non-ASCII as "_" and the signal went dark; grokTitle: items joined by " - " ending in "grok" — "⚠ Action required" (or
#                            "Action required" before the spinner; a session merely NAMED so is a name) → blocked approval,
#                            "<spinner> - Waiting for answers…" / "…plan approval" → question / plan (the plan title is from Grok's strings,
#                            not yet captured), a braille spinner first →
#                            working, else no spinner; any other title → no signal) only ADDS to the screen in
#                            detectCursorState(lines, {title}): blocked over an unreadable screen (a dialog the reader cannot
#                            parse, on the alternate screen too — screenUnknown, still counted by the "cannot read" warning) or
#                            the box at rest (cursorDialog {kind} only, signal "title"), never over a screen that reads working
#                            (the item is a notification, one left up after an answer must not hold the turn); working only over
#                            the drawn composer, never on the alternate screen; a blocked screen stands (details kept), no spinner
#                            is no evidence (an unknown screen stays unknown, the silent-failure warning fires); a title not
#                            ending in "grok" (classic cursor-agent sets none) is no signal; the
#                            blink (focus-events on: "Action required" comes and goes, the off frame reads like a tool) —
#                            grokTitleHold remembers the approval title, the same title without the action item within
#                            GROK_BLINK_HOLD_MS (5 s) is still the approval wherever the screen decided nothing (grokHoldApplies:
#                            unreadable, alternate screen, a verdict the title made): one blocked entry, held through (nextState
#                            sequence over all three); the memory is dropped once the screen reads the turn or the prompt; the detector reads titles in a third list-panes (parallel to the path
#                            list) only while a cursor detector is live and wakes a quiet pane when the title (spinner frame
#                            aside) changes — cursor agents only (test-pane-resolution: 2 list-panes per tick without one, 3 with; select-pane -T
#                            wakes, a spinner frame does not); every paste gate (autostart, legacy /message, outbox dispatch,
#                            the pre-Enter re-read) reads screen + title (readCursorPane — test-outbox 12b: empty box + title
#                            "Action required" → 202 queued, legacy 409, delivered once the title clears); Grok is read on the alternate
#                            screen too; paste hold names approval / question / sign-in; agent-host / grok are process names
#                            (pane command and argv[0]). Classic (fixtures/cursor): trust box / approval box (read bottom-up from its last option row: up to 2 wrapped rows
#                            joined into an option's label, blank rows skipped, the block ends at the question / "Not in
#                            allowlist" / the $ row / the ──── rule, which may be any distance up — a long wrapped command
#                            read idle under the old 30-row search, a command row ending in "(pwd)" is never an option; a
#                            right-aligned hint under it ignored) → blocked
#                            "Needs input" with cursorDialog {kind, question, options[{label, key, selected}]}; "ctrl+c to
#                            stop" on the bottom-most "→" composer row → working, a spinner above it without the hint →
#                            working stale; the composer → at the prompt with composer {text, empty} (the two placeholders
#                            are empty, a draft or the prompt Ctrl+C put back is not) and footer {model, contextPct}; a bad
#                            --model's model list, a blank pane, a composer above the bottom 14 rows → "unknown";
#                            cursorPasteHold: paste only into an empty composer (working included — cursor-agent queues
#                            follow-ups), never into approval/trust/unknown/alt screen/a draft; process identity: pane
#                            command cursor-agent|agent (Linux), else for ANY non-shell command a process within 3 levels
#                            under the pane pid whose argv[0] is cursor-agent or that runs `…/cursor-agent/versions/<v>/
#                            index.js` (macOS shows node; a tool cursor-agent runs may hold the foreground) — cached per
#                            command, a lookup that fails (tmux/ps) keeps the last answer (a slow ps never resolves a block),
#                            an unrelated program without it is cursorProc null (no doctor complaint), node without it false
#                            + warnOnce cursor-proc:<id>; resolveCursorAgent: override (never falls back), absolute PATH
#                            entries, ~/.local/bin, executables only; nextState takes `agent` from the caller and
#                            holds the state on "unknown" (counters reset, no decision); the detector warns once after
#                            CURSOR_UNKNOWN_POLLS unknown polls (cursorUnknownSince → doctor row) and forgets a cached
#                            node answer when a shell is back. Live in test-outbox 12b: launcher kind cursor → backend on
#                            the record; a process named cursor-agent painting those screens takes a mid-turn paste, an
#                            entry is queued while the approval box or a draft is up and delivered once the box is empty,
#                            legacy /message → 409 there, with force too (force = paste into a bare shell, never answer a
#                            dialog), "Send now" → 202 still queued with a cursor reason; the screen is read AGAIN between
#                            the paste and the Enter (cursorEnterHold) — an approval box that came up in between (fixture
#                            C_ARM paints it at the bracketed paste's end) gets no Enter, the entry is `uncertain` "Enter
#                            was not sent"; a held cursor entry backs the dispatcher off 2 s (outboxHoldRetryAt);
#                            when:idle → 400, /interrupt → 409; outside the suites: the annotation review trigger refuses a
#                            cursor agent (dispatchError, nothing typed), a respawn on the other backend drops runtime/draft/
#                            outbox, doctor's "not found on PATH" row only for the builtin `cursor` launcher)
#   + test-cursor-resume.js (cursor identity + resume — server/cursor-resume.js: Grok's store (cursorStore("grok"):
#                            <GROK_HOME|~/.grok>/agent-host/sessions/<id>/meta.json — null when archived or its workspacePaths
#                            lack the cwd; usage.json turnCount > 0 = has a turn; newestGrokSession; the tracker over it);
#                            Grok is launched `--no-alt-screen --session-id <id>` (a NEW session; --resume only opens an
#                            existing one) and resumed `--no-alt-screen --resume <id>`; handoff out of Grok reads `<bin>
#                            export <id>` Markdown (exchangesFromGrokExport: ## User / ## Assistant, ## Tools left out, a
#                            heading inside a code fence is text; grokExport passes only an id-shaped arg). Classic: chats dir = md5 of the absolute cwd
#                            (probed value), meta.json → {hasConversation, updatedAtMs} (another cwd / torn / path-shaped
#                            id → null), newestCursorChat counts chats with a turn at or after since; cursorIsUp: pane command
#                            cursor-agent|agent, or node with the detector's cursorProc; CursorRuntimeTracker: 3 polls to
#                            settle → desiredRuntime cursor (urgent save), recordSpawnedSession = the launch's --resume id,
#                            authoritative, next chat check at the short cadence; first turn → transcriptSeen; exclusive cwd
#                            (no other unparked agent of ANY backend there — a claude's Bash can run cursor-agent -p) → a newer
#                            chat with a turn is followed (correlated) only if the pane read working since the last check (an
#                            idle agent never moves: a hand-run cursor-agent in a terminal writes there too), an older one never
#                            pulls it back, a correlated chat gone is dropped, a pinned one kept; shared cwd never switches;
#                            3 down polls in a row after settle → clean-exit tombstone (one tool-shell tick is not), before
#                            settling none; decideResume(runtimeName) — a cursor checkpoint never resumes as claude; the boot
#                            resume holds launchLocks only when decideResume says resume (a new agent's autostart takes the
#                            same lock); `hadron adopt` on a cursor agent → 409. Live in test-handoff 4b/6b: the peer launched with --resume <uuid> = the record's
#                            authoritative id, doctor green, the way back reads THAT chat's transcript (a newer one in the folder
#                            is not carried), a revive opens a fresh chat, a reboot (new HADRON_BOOT_ID, pane gone) relaunches
#                            --resume <same chat> → restoreAttempt ready, Ctrl+C → clean-exit tombstone + doctor "exited
#                            cleanly"; the chat id is in no log line)
#   + test-backend-follow.js (the agent follows the program in its pane — state-detector.js paneProgram over
#                            `ps -A -o pid=,ppid=,args=`: the pane's process and its DIRECT children only (what the operator
#                            typed at the pane's shell) classified cursor (CURSOR_ARGS_RE: cursor-agent, agent-host, grok) /
#                            pi (PI_ARGS_RE) / claude (CLAUDE_ARGS_RE: claude[.exe], node …@anthropic-ai/claude-code/cli.js),
#                            two kinds or none → null; a cursor-agent run by claude's Bash tool is a grandchild and says
#                            nothing. _followBackend asks once per pane-command change, only when the command is neither a
#                            shell nor the current backend's own, and only in a session of ONE pane and window (a split →
#                            undefined, asked again next poll — never cached: the split may close under the same command
#                            name); the same answer for BACKEND_FOLLOW_POLLS (3) polls → onBackendSeen every poll from then
#                            on → index.js followBackend (declines during a handoff / launch): backend set (claude = absent),
#                            launchCommand = the one the record last used for that kind (launchersByKind, persisted — a
#                            cc-kimi wrapper survives a round trip through cursor-agent) else the builtin of that kind,
#                            runtime/draft/outbox dropped (the respawn rule), runtime-only reader fields cleared, Pi
#                            control channel dropped, "[backend] <id>: the pane now runs … (from → to), launcher a → b;
#                            dropped …" logged, monitor restarted with ensured:false (nothing launched, no resume) in a
#                            try/finally, then saveAgentLocked — a failed save sets runtime-only backendFollowError →
#                            warnOnce + yellow doctor row. Live on a private tmux: an agent on a claude-kind wrapper
#                            launcher whose pane starts a process named cursor-agent → backend cursor, launcher cursor,
#                            wrapper remembered, draft dropped and logged, read idle at the composer; a `sleep`, and claude
#                            in a split, change nothing; a process named claude → back to claude on the wrapper, idle at ❯)
#   + test-handoff.js       (handoff between backends, C3 — server/handoff.js + POST /api/sessions/:id/handoff {to,
#                            launchCommand?, model?} (token): the handoff text is written mechanically (title naming the source
#                            backend + agent, why it stopped, cwd, task, checkpoint, git changes with +/−, the last 6
#                            exchanges — user prompt + the text blocks after it, tools/thinking left out — the queued
#                            messages, "What to do"), control chars stripped; a text over 24000 is clipped (queued messages
#                            over 1500 chars cut, with a line saying they are whole in the file, then a trailer naming the
#                            file) — under that every queued message goes whole; the .md file always holds the whole text, and a
#                            clipped paste is saved beside it as <stamp>.paste.md (0600) — a pending handoff resumed after a
#                            restart pastes that file, the same text as the first delivery, "What to do" included (6b4);
#                            cursor exchanges from ~/.cursor/projects/<slug>/agent-transcripts/<chat>/<chat>.jsonl
#                            (newest written since the cursor agent's handoff-in / autostart, <user_query> unwrapped).
#                            Live on a private tmux: claude fixture → cursor fixture: 401 / 400 (bad to, same backend,
#                            launcher of the wrong kind) / 404 / 409 while working (no peer made) or while a message is
#                            `sending`; no launcher named → the builtin cursor if installed, else the workspace's own
#                            cursor launcher, else 409; .hadron/handoff/<id>-<stamp>.md 0600 in a 0700 dir; peer
#                            <id>-cursor created in the same cwd with task/group/artifacts, linked both ways
#                            (`handoff {peer, dir in|out, at, file, error?}` on the record + relatedAgents), source
#                            parked with its queued outbox entries moved into the handoff (6b3: a stale entry — written for an
#                            earlier conversation — stays queued on the source, a 3000-char one is whole in the file); the peer's handoff is an
#                            ordinary outbox entry queued only once its agent process is up (shell check, first verdict,
#                            cursorProc; a just-launched claude at its ❯ prompt) — never arrives within
#                            HADRON_HANDOFF_WAIT_MS → handoff.error + warnOnce; a second handoff reuses the linked peer;
#                            the way back unparks the source, carries the cursor transcript's exchanges and reaches the
#                            running claude; an archived peer is revived. UI: context menu "Continue in Cursor" /
#                            "Continue in Codex" / "Continue in Claude" — every other backend of the three (disabled
#                            mid-turn); CLI `hadron handoff [agent] --to claude|cursor|codex`; peers share the base id
#                            (alpha ↔ alpha-cursor ↔ alpha-codex); the linked peer is reused only when it runs the target
#                            backend, else a peer of that backend is made; an agent holding the peer id is taken only when
#                            it links back to the source or to another of its family in the same folder whose link points
#                            back into the family (familyLinked — alpha-codex made from alpha takes alpha-cursor's handoff),
#                            an unrelated one → 409; a live peer now running another program (backend-follow moved it,
#                            say to Pi) → 409, never pasted into; beta-claude hands to beta-codex (peerIdFor strips -claude
#                            on the way to cursor/codex); the menu reads the wire's `handoffFrom` (the server's backendOf:
#                            null for shell, Pi and other launcher kinds);
#                            6c: a Grok-shaped fixture (a script named agent-host painting the box composer, writing the
#                            Grok session store, answering `export`) — launched --no-alt-screen --session-id <Hadron's id>,
#                            takes the handoff, doctor green with no claude-transcript note (cursor agents never read a
#                            claude transcript), the way back carries `grok export`'s exchanges, a reboot relaunches
#                            --resume <the same session>; 6b2: a reboot while the way back to claude is still pending (a
#                            manual id with its transcript, source pane gone) → claude's resume holds launchLocks after
#                            decideResume says resume, so exactly one launch reaches the pane (`claude --resume <id>`, the
#                            fixture logs its argv) and handoffDeliver types no second launch line into the running claude;
#                            the handoff text follows it and pending clears; 6d: claude → codex — a script named codex painting codex's
#                            composer (fixtures/codex narrowed to 80 columns, bracketed paste, a turn writes a cli rollout
#                            under CODEX_HOME): no launcher named and no codex installed → the workspace's codex-kind
#                            launcher, a peer <id>-codex beside the cursor one, the handoff an ordinary (not idle-only)
#                            outbox entry; while the peer's handoff is pending (handoff.dir "in") a message posted to it is
#                            queued (202) and goes after the handoff ("# Handoff from Claude Code" first), and POST
#                            …/outbox/:entryId/send answers 202 still queued; the way back carries the rollout's exchanges (tools left out) — the rollout
#                            the checkpoint names (that one or nothing), else the newest interactive rollout of the folder
#                            since the handoff in / autostart (none without a start time — codex has no id before a turn in
#                            a folder of its own), never while another codex agent, parked included, works in that folder); delta-cursor → codex reuses delta-codex;
#                            `model` only with to "codex" (else 400) and shaped ^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$ (else 400): the peer
#                            is launched `<codex argv> -m <model>` (the fixture logs "ARGS -m gpt-5.6-sol") and keeps it as
#                            `codexModel` on its record; a handoff with a `model` other than the reused codex peer's codexModel
#                            while its program is up → 409 "<peer> is already running Codex with <model or its default model> —
#                            hand off without a model, or close it first", neither record changed; `effort` only with to "codex" and a
#                            model (else 400), one of that model's levels in codex's list (else 400 naming them), a model not in the list
#                            → 400 when the list is readable: the peer is launched `<codex argv> -m <model> -c model_reasoning_effort=<effort>`
#                            and keeps it as `codexEffort` (a handoff without one drops it); a reused running peer with another effort →
#                            409 "running Codex with <model> (<effort>)"; 6e: a reboot relaunches `codex -m <model> -c
#                            model_reasoning_effort=<effort> resume <id>`; 6f: a reboot of a peer whose stored effort is not among its listed
#                            model's levels relaunches `codex -m <model> resume <id>` and warns once (agent id only); the handoff route,
#                            the record and the launch line all check the model with codex-models.js CODEX_MODEL_ID_RE ("_lead", ".dot"
#                            → 400); GET /api/workspace (token) carries `codexModels` [{id, label,
#                            efforts, defaultEffort}] read from codex's own <CODEX_HOME|~/.codex>/models_cache.json (server/codex-models.js;
#                            the suite writes a synthetic one under its HOME) — the phone's model sheet lists them — and `codexDefaults`
#                            {model, effort} from the top level of <CODEX_HOME|~/.codex>/config.toml (`model`, `model_reasoning_effort`;
#                            the synthetic config.toml also holds a fake api key and a [profiles.quick] table, neither on the wire); the token-bearing
#                            sessions list carries `handoffPeers` [{backend, id, running, model, effort}] on the source: the peers the route
#                            would reuse (same matching, familyLinked included), running = the detector reads a non-shell foreground in the
#                            peer's pane, model / effort = its codexModel / codexEffort or null — absent from the open GET;
#                            6g: {when: "idle", message: {text, requestId}} queues the handoff while the source works (202 {queued, handoffQueued},
#                            nothing made, the source not parked): handoffQueued {to, model?, effort?, launchCommand?, messages [{text, requestId,
#                            at}], at, error?, started?} persisted, on the token list only (texts clipped); the same requestId → 202 replay, more
#                            messages appended in order (20 max → 429), another `to` → 409; at rest it runs at once and answers 200 {peer}; without
#                            `when` the route is unchanged (working → 409), `when` other than "idle" or an empty message → 400; DELETE
#                            …/handoff/queued → {texts} (404 when none, 409 once started); the source calm for 3 ticks → the handoff is made and the
#                            messages land in the peer's outbox after the handoff text, each exactly once, a replay then → 200 {replay, peer}; a
#                            restart keeps the queue; a fire-time failure → handoffQueued.error, one log line by agent id, a doctor note, no retry;
#                            calm = idle/done or a switch block, never a dialog; a new requestId after it fired → one peer outbox entry, no second
#                            handoff; a queue left on an already handed-off source at boot is passed on and dropped, no second handoff)
#   + test-codex-models.js  (server/codex-models.js parseCodexModels / readCodexModels over codex's models_cache.json: only
#                            visibility "list" entries, sorted by priority (lower = stronger), each {id: slug, label: display_name,
#                            efforts: supported_reasoning_levels' efforts, defaultEffort: default_reasoning_level when among them};
#                            ids and levels shape-checked, ≤ 30 models / 10 levels; CODEX_HOME respected; cached by path + mtime + size;
#                            a missing or unparsable file → [] and a warnOnce naming the path; parseCodexDefaults / readCodexDefaults
#                            read only the top-level `model` and `model_reasoning_effort` of config.toml (stops at the first [table],
#                            shape-checked, anything else null; a secret key in the file never reaches the result; cached by mtime +
#                            size); codexLaunchFlags(record, agentId, {models}) → `-m <model> [-c model_reasoning_effort=<effort>]`: a
#                            model failing CODEX_MODEL_ID_RE or an effort failing CODEX_EFFORT_RE is dropped with a warnOnce
#                            (codex-launch-model:<id> / codex-launch-effort:<id>), an effort not among a listed model's levels is
#                            dropped the same way, with the list unreadable or the model unlisted the effort passes through;
#                            orderCodexModels / featuredCodexModels put the newest Astra and the newest Sol first (family + version
#                            read off the id, highest version wins), the rest in codex's priority order — the wire's codexModels order)
#   + test-pi-state.js      (Pi backend — server/pi.js, @earendil-works/pi-coding-agent 1.8 launched `pi --tui-mode regular
#                            -e <checkout>/extensions/pi/hadron.ts --session-id <Hadron's uuid>` (the same --session-id opens it
#                            again on resume; Pi reuses the cursor machinery: CursorRuntimeTracker runtime "pi", performResume,
#                            doctor's screen-backend row). Screen (fixtures/pi = real captures): the editor is the LAST pair of
#                            ──── rules above the cwd + stats footer; "── ⠦ Working ──" / "Retrying" on the top rule → working,
#                            an extension dialog between the rules (confirm / select / input, "↑↓ navigate" / "enter submit" hint)
#                            → blocked "Needs input" with piDialog {kind, title, question, options}, else at the prompt with
#                            composer {text, empty} and footer {model, contextPct}; anything else / cut off → unknown (held);
#                            piPasteHold: only into an empty box (working included — Pi steers it in), never a dialog / draft /
#                            alt screen / unknown; process identity (pane command pi, argv shapes), resolvePi (HADRON_PI never
#                            falls back), the session store (cwd slug, PI_CODING_AGENT_DIR / sessionDir / session dir env,
#                            header cwd checked, newest session with a turn). Events: the extension POSTs session_start /
#                            agent_start / ui_prompt_start {kind, title} / ui_prompt_end / agent_settled {aborted} /
#                            session_shutdown to /api/hook/pi-event (token, pane + its own pid from the pane env, fire and
#                            forget) — validatePiEvent (allowlisted events and dialog kinds, title control chars stripped, a
#                            future `at` refused); verifyPiClaim: the claimant pid must BE a live pi and the only pi between it
#                            and the agent's conversation pane (verifyHookClaim includeSelf — a pi run by Pi's bash tool is a
#                            nested pi, refused); the route also refuses a non-Pi agent / shell tab / split / another session
#                            id / an older event (409); session.piEvent is runtime-only. reconcilePiEvent: the screen wins
#                            wherever it reads; the event fills an unknown screen (not the alternate screen); a disagreement
#                            for PI_MISMATCH_POLLS (event older than 3 s) → warnOnce + yellow doctor row; a turn the detector
#                            saw start (Pi at rest or launched in the pane) with no event → "no events from Hadron's Pi
#                            extension" warnOnce + yellow doctor row (silent-failure rule). Chat view (fixtures/pi/session-chat.jsonl:
#                            a real session, id/cwd rewritten, + synthetic records): conversation.js dialect "pi" (piRecords)
#                            turns Pi's session records into the claude-shaped ones the engine reads — toolCall → tool_use with
#                            its arguments, the toolResult message paired onto it (isError → ✗), thinking/text kept, an error
#                            reply shows its errorMessage marked error, an aborted one "Aborted", a bash run at Pi's prompt is "!" + output
#                            (+ "exit N" / "(cancelled)"), a Pi prompt shaped like claude's envelopes stays a prompt, a displayed
#                            custom message a meta line (hidden: nothing), compaction = boundary + summary; system messages,
#                            usage, custom state, labels draw nothing; model = the model_change pick (a reply's physical model only
#                            until one is recorded), effort = Pi's own thinking level (off = none), title from session_info (""
#                            clears it); tail-first + backfill = the forward read, settings included (piSet: a setting the tail
#                            recorded stands even as null — "off" / a cleared name is never refilled from the head);
#                            the same file read as claude draws nothing. conversationFor reads a Pi agent's session file
#                            (piStore().file, looked up once per session id; no file yet = "no transcript yet"); the composer
#                            names Pi; with Hadron's extension connected its model/effort pickers list Pi's own models and
#                            thinking levels and ■ stops the turn (test-pi-control), without it they say to switch in Pi's
#                            terminal and there is no ■. Handoff: not yet)
#   + test-pi-control.js    (Pi control channel — server/pi-control.js: Hadron's Pi extension long-polls POST /api/hook/pi-control
#                            {pane, pid, results, info?} (token; claimant checked like a Pi event — verifyPiClaimant, 403 for a pid
#                            that is not the pane's pi, 400 malformed); the server holds it up to HADRON_PI_CONTROL_HOLD_MS (25 s)
#                            or answers at once with {commands, needInfo?} (no info yet → asked for it). Commands send (pi.sendUserMessage,
#                            deliverAs steer — taken by a running turn), abort (ctx.abort), model (pi.setModel — false = no credentials),
#                            thinking (pi.setThinkingLevel, the level Pi settled on comes back); the result rides the next poll. A
#                            command never handed out within HADRON_PI_COMMAND_TIMEOUT_MS (8 s) is notDelivered (the caller pastes
#                            instead), one handed out and unanswered is noAnswer (an outbox entry → `uncertain`, legacy /message 504
#                            {uncertain}); a result {ok:false, notTaken} (the extension's own guard: Pi compacting or busy without a
#                            run — a /tree branch summary, isIdle false with no agent_start —, no model, no credentials — Pi's
#                            prompt() would throw after sendUserMessage returned) is notDelivered → pasted; another
#                            pid in the pane (Pi restarted): what the old one was HANDED is noAnswer, what it was never handed goes to
#                            the new pid; a second poll from the same pid answers the first {replaced:true} with no commands (the
#                            extension waits 5 s before polling again); {final:true} (the extension's flush on session_shutdown, sent
#                            every time, after its loop ended — results it ran since its last poll) is answered at once, marks the
#                            channel not connected, and is ignored from another pid;
#                            at most 20 commands per answer; connected = a poll held or one within 5 s; validators allowlist info
#                            (≤ 200 models, ids [A-Za-z0-9._:/@+-], names cleaned) and results (≤ 20).
#                            Live on a private tmux with fixtures/pi/fake-pi.mjs (run as `pi`, loads the REAL extensions/pi/hadron.ts
#                            over a fake of Pi's API, paints fixtures/pi screens, logs SEND/ABORT/MODEL/THINKING/TYPED): `piControl`
#                            {connected, models, model, thinking, levels} on the token list only; an outbox entry at the prompt →
#                            SEND prompt (handedWhile prompt), mid-turn → SEND steer (working), nothing typed; `hadron message` →
#                            via "pi"; /interrupt → ctx.abort (200 via pi), nothing running → 409; "/tree" / "!ls" (piTypedOnly) are
#                            pasted, so is `--no-enter` (staged in Pi's editor); a send while the fake compacts ("/compact" →
#                            session_before_compact) or is busy with no run ("/summarize") is not taken and typed instead; POST /api/sessions/:id/pi/setting {model:{provider,id}} | {thinking} → 200 (the wire follows),
#                            no credentials / unknown model → 409 with Pi's reason, bad level / both fields → 400, no token → 401; a
#                            dialog holds an auto entry (202) until it is answered, then it goes through the channel; an extension that
#                            cannot poll (--noctl) → connected false, messages pasted, /interrupt + /pi/setting 409, yellow doctor
#                            row "control channel is not connected", warnOnce pi-control:<id> only once a delivery still finds no poll
#                            15 s after the first that missed it (a Pi just started, or in its backoff after a server restart, is not a
#                            finding); no token in the log)
#   + test-codex-state.js   (codex backend — server/codex-state.js, OpenAI's codex CLI TUI 0.174 as a fourth screen-read backend
#                            (SCREEN_BACKENDS codex; launcher kind "codex", builtin `codex` = resolveCodex(): HADRON_CODEX never
#                            falls back, else absolute PATH entries, ~/.local/bin, ~/.npm-global/bin, /opt/homebrew/bin,
#                            /usr/local/bin). Screen (fixtures/codex = real captures, folder rewritten to /work/demo; codex draws on
#                            the alternate screen, so that is no signal): the composer is the lowest ──── rule pair near the bottom
#                            with a "› " row under the upper rule, a draft of any height (the two placeholders are empty, a draft or a typed unsent prompt
#                            is text), footer model from the row under it; "• Working (Ns • esc to interrupt)" within 24 rows above
#                            the box (queued "↳" previews between) → working (status = that row); "Press enter to confirm or esc to cancel" as the last row over
#                            numbered options (one marked ›, keys "(y)/(p)/(esc)" read off the labels) → blocked "Needs input"
#                            codexDialog approval, "enter continue · esc back" → trust; a box far above the last drawn row / a
#                            shell screen / blank → unknown (held). Title (codexTitle): "[ ! ] Action Required" (either blink frame)
#                            → approval — blocked over the box at rest or an unreadable screen (screenUnknown), never over a screen
#                            that reads working; a braille spinner first → working over the box at rest only. codexPasteHold:
#                            only into an empty box (mid-turn included — codex takes it into the turn), never a dialog / draft /
#                            unknown. Identity: pane command codex, or node/bun running @openai/codex/bin/codex.js found under the
#                            pane (cursorProc, codexIsUp). Rollouts (<CODEX_HOME|~/.codex>/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl,
#                            first line session_meta {id, cwd, source, originator}): only an interactive session of the agent's cwd (real path)
#                            counts — interactiveRollout: source "cli", or originator "codex-tui" with source "vscode" (a session
#                            opened from codex's home screen; any other source is not allowlisted) — a `codex exec` review or a sub-agent thread
#                            in the same folder never does; every day dir is walked
#                            (a resumed session appends to the file under its START date), session_meta cached per file; codexStore → CursorRuntimeTracker runtime "codex": no id at launch, the
#                            folder's newest cli rollout after a working turn → correlated, decideResume(codex) resumes it as
#                            `<launcher argv> [-m <codexModel> [-c model_reasoning_effort=<codexEffort>]] resume <id>` (-m / -c when the record carries the model / effort picked at handoff), never as cursor; 3 shell polls → clean-exit tombstone. Server side
#                            outside the suite: /interrupt on a codex agent sends Escape under the pane lock only when a fresh read
#                            is working with "esc to interrupt" (409 otherwise); when:idle → 400; handoff to/from codex: test-handoff 6d.
#                            Chat view (fixtures/codex/rollout-chat.jsonl, synthetic): conversation.js dialect "codex" (codexRecords) reads
#                            the rollout's event_msg records — item_completed (0.153+) UserMessage → prompt (a local image as "[image:
#                            path]"), AgentMessage → reply text, Reasoning summary → thinking (empty: nothing), CommandExecution → Bash
#                            (the -lc argument; output, "exit N"; ✗ for any status but completed — declined, interrupted — or a non-zero exit), FileChange → one card per file (update = Edit
#                            carrying the hunk-only unified_diff (+ move_path), add = Write, delete = Delete), web.search → WebSearch
#                            (result titles), ImageView → Read, SubAgentActivity → Agent, any other extension its kind, an item type not mapped yet a card named by its type (never nothing); legacy
#                            user_message / agent_message (0.137-0.144, never in one rollout with item_completed); task_complete → the
#                            turn's duration (+ its error as an error reply), turn_aborted → "Aborted"; records without an id are keyed
#                            timestamp + text hash (two replies in one millisecond both drawn); compacted → boundary + summary; turn_context → model /
#                            effort (any codex level — low … max / ultra / persist; "none" = no effort; piSet: the tail's value stands
#                            over the head's); response_item (injected context) draws nothing;
#                            tail-first + backfill = the forward read; the server reads a codex agent's rollout by its session id
#                            (codexStore().file, looked up once per id; none yet = "no transcript yet"). Client: the Edit card colours
#                            the diff, Delete says "file deleted", the bar shows codex's model/effort with the pickers off ("switch in
#                            its terminal"), no claude /model rows; a codex `/cmd` or `!cmd` row goes after 4 s like a row with no transcript
#                            (terminalOnly — codex records neither as a prompt), handed rows name the agent's program — M38)
#   + test-tmux-isolation.js (a lint over test/** .js/.mjs/.cjs/.sh — fixtures included —, not a proof: per CALL SITE,
#                            every spawn of server/index.js has HADRON_TMUX_SOCKET in its env (inline, `...<privateTmux()>.env`,
#                            or a named const / spread resolved from the code before the call); every tmux run directly names
#                            its socket with -S (after an optional -u) or is `tmux -V` — child_process calls under any alias,
#                            namespace or require destructure, node-pty's spawn, a binary held in a const, `env … tmux` argv,
#                            `sh|bash -c "…"`, execSync/exec strings and .sh lines (command position only: `command -v tmux`
#                            passes); private-tmux.js's read-only list-sessions is the one exception. A tokenizer that knows
#                            string, template and regex literals drops comments and hides literal text from the call
#                            search; a synthetic source per shape must be flagged and a correct one accepted (self-tests).
#                            privateTmux refuses a relative dir, a socket path over 100 bytes and a tmux-<uid> dir.
#                            test-state-detector.js — the opt-in live harness — is exempt)
#   + test-persistence.js   (writes across a restart — .hadron/config.json is written atomically (writeConfigFile: <file>.<pid>.tmp
#                            + rename) and only through updateWorkspaceConfig: a config that does not parse (a hand-edit typo,
#                            0 bytes) is left byte for byte — PATCH /api/workspace and PUT/PATCH /api/kernels answer 409 naming
#                            the file and the problem (before, the write replaced it with {name:"workspace"}: launchers, kernels
#                            and groups gone), the server boots on the built-in defaults (a 0-byte file used to kill the boot),
#                            warnOnce `config-unreadable:*` in server.log, /api/doctor `configProblem` and a yellow `hadron
#                            doctor` "workspace config:" row, cleared by a hand fix without a restart; every 2xx write (agent
#                            fields incl. pinned/parked/coreDismissed, artifacts in order with labels and types, related link,
#                            checkpoint, draft + revision, workspace landing/groups, kernels) is on disk across SIGKILL and
#                            SIGTERM right after it was answered, no temp file left; a runtime checkpoint the 30-s throttle
#                            still holds is written at SIGTERM (flushRuntimeSaves in cleanupSubprocesses); a 0600 config stays
#                            0600 and a symlinked config is written through to its target (the link stays); the boot-time warning
#                            reaches .hadron/server.log; an agent with a checkpoint on a custom launcher defined in the broken
#                            config is not auto-resumed (the fallback would be bare claude, another provider): the resume is HELD
#                            — runtime.resumeHeld {generation, at, launcher} on the record, warnOnce `resume-config:<id>` (only
#                            when decideResume says resume; an agent with nothing to resume gets no hold and no line), a red
#                            `hadron doctor` row "resume held: its launcher … does not parse" — and retried on the 3-s tick: once
#                            the file parses the held session resumes by itself, exactly one `--resume <id>` with the launcher's
#                            own argv, restoreAttempt ready, hold gone. A held resume is released ONLY into a pane nobody touched:
#                            the baseline is taken once, right after the pane is created (paneSnapshot: pane id `%N`, pane pid,
#                            cwd, the shell's reaped-children counter — /proc/<pid>/stat cminflt, it moves whenever the shell ran
#                            a program — and the screen's hash: capture -J of the last 200 lines, blank rows dropped, trailing
#                            whitespace trimmed, a row that is a strict prefix of the next one (readline's redraw fragment)
#                            dropped, so a window resize 80→200→30 columns is no use of the pane), read alike for a second; a
#                            program in the foreground before that (PROMPT_COMMAND running `sleep`) drops the hold "the pane ran
#                            a program before its screen could be recorded", no stable screen within 15 s drops it too ("the prompt
#                            keeps redrawing", or "the pane could not be read" when no capture answered), never baselined later; a
#                            keystroke on the agent's own terminal WS drops it for good "the pane was used (a key was typed in its
#                            terminal)" — a terminal-query reply does not, nor does a mouse report (server/terminal-input.js
#                            isOperatorTyping: SGR ESC[<b;x;y M/m, X10 ESC[M + 3 bytes, urxvt ESC[b;x;yM, also several in one
#                            message; proven live with tmux `mouse on`: wheel, click, motion keep the hold; ackByInput still
#                            counts a mouse report as input that acks — isKeystroke, unchanged); a pane in copy mode
#                            (`#{pane_in_mode}` — a wheel turn up with `mouse on` enters it, an Enter there would go to copy mode's
#                            key table) is "not now": the 3-s poll keeps the hold (doctor yellow "resume held: … the pane is in copy
#                            mode (scrolled back) — press q in it"), keys typed while in it are tmux's, not a use; found in copy mode
#                            between the release and the paste the resume is put back on hold ({refused, retry} → logResumeResult:
#                            no attempt spent); the plain boot line and the resumeCommand wait for copy mode to end
#                            (HADRON_TEST_RESUME_MODE_WAIT_MS, 60 s) and re-check before the Enter — copy mode is never cancelled
#                            for the operator; proven with a wheel-up on the agent's WS, then `send-keys -X cancel` → one resume;
#                            a display-message that TIMED OUT (tmux stalled) is "could not be read" without the gone-check's
#                            second synchronous list-panes, and the hold poll backs off 15 s (HELD_STALL_BACKOFF_MS) instead of
#                            asking every 3 s (a SIGSTOPped private tmux: /api/health keeps answering within one tmux timeout);
#                            a command run with Enter while held drops it; typed some
#                            other way (`tmux send-keys`, a direct attach) — `ls /` then `clear`, `cd /tmp; export FOO=1; clear`,
#                            `bash` then `clear`, an echo — the 3-s poll, the check right before the paste and the check right
#                            before the Enter (resumeDeliver under withPaneLock, every tmux call on the pane id, the buffer
#                            loaded before the synchronous check so nothing awaits between check and paste) require the same
#                            pane id and pid, the same cwd, the shell as the tty's foreground process group (`ps -o tpgid=` ==
#                            pane pid: a nested shell, su, sudo -s fail it), the same reaped-children count and the same screen
#                            (a screen change reads "the pane's screen changed since it was created (typed in, or the shell printed
#                            something late)" — an rc's background echo after the baseline is the same finding; before the Enter:
#                            the last row ends with the resume line, the rest as recorded); the held pane GONE while tmux answers
#                            (killed after a split-window, the session killed and made again under its name, the pane moved to
#                            another session: its %N no longer listed under the agent's session in `list-panes -a`) drops the hold
#                            "the held pane is gone (killed, split away or recreated)" — only a tmux that did not answer waits for
#                            the next poll (before, an unreadable pane waited forever and doctor said "resumes within seconds");
#                            text typed in the
#                            paste→Enter gap keeps the Enter back ("the resume line was typed but Enter was not sent");
#                            HADRON_TEST_RESUME_RELEASE_DELAY_MS / HADRON_TEST_RESUME_ENTER_DELAY_MS widen the two windows in the
#                            test. Not detectable: a shell builtin (`export X=1`) cleared with Ctrl+L in the same shell and cwd
#                            (no program run, nothing left on screen); on macOS (no /proc) also a program run and then
#                            `clear`ed. Every drop or refusal sets runtime-only `resumeRefused {why, at, what}` (never on disk or
#                            the wire list), warnOnce `resume-refused:<id>` (one server.log line) and a yellow `hadron doctor` row
#                            "resume was held and not sent — <why>" while the pane is at a shell; it clears once an agent program
#                            is seen up in the pane for 3 polls (refusalClearer — the operator started claude by hand; its later
#                            exit does not bring the row back); the held row reads the config
#                            at doctor time (red "does not parse" only while it does not); performResume rolls the
#                            restoreAttempt back ({refused}); the resumeCommand ("/rc") after the resume, on every path (held or
#                            plain boot), waits for claude's empty ❯ input line on screen (atClaudePrompt, the outbox's proof;
#                            HADRON_TEST_RESUME_PROMPT_WAIT_MS, 20 s) and is pasted under the pane lock only while a fresh read
#                            shows claude in the foreground and the pane out of copy mode (resumeFollowUpGuard, before the paste
#                            and before the Enter): a claude that exited inside the 6-s wait gets nothing typed into its shell
#                            ("claude is no longer running", fixture claude-brief: up 3 s), nor does a process named claude that
#                            never shows its prompt ("claude's prompt did not show within N s" — fixture claude-mute, `sleep`
#                            under the name: a resumeCommand writing a marker never runs at bash after it exits); log
#                            `resumeCommand "…" not sent — …`, warnOnce `resume-command:<id>`, resumeRefused {what:
#                            "resumeCommand"} and a yellow doctor row "resumeCommand was not sent — …" whatever runs in the pane
#                            (claude up included) — refusalClearer leaves it; it clears on the next successful send, the next
#                            resume attempt, or a key typed in the agent's terminal (operatorTypedInPane); fixture claude-prompt
#                            (painting ❯ and logging its input) → "sent resumeCommand" and the line read; a resume holds launchLocks on the claude path too and waits while a handoff is
#                            pending (one log line when it does not start); a fixed file without that
#                            launcher drops it too; every pane this boot creates starts a FRESH hold (no screen carried over) or
#                            drops the old one, archive removes it from the record (archiveAgent) and the 3-s retry list; a
#                            restart in the same machine boot keeps the hold (the pane is still there) only when its baseline was
#                            recorded — a carried hold without one is dropped "could not confirm the pane is untouched", never
#                            baselined on the current screen; a hold from an earlier boot is replaced by that boot's own
#                            decision; a healthy boot with the custom launcher launches once; no session id in the log; a stale config.json.<pid>.tmp
#                            of a dead pid is removed at boot (a live pid's is kept), only beside the workspace's own
#                            .hadron/config.json (never beside a symlink's target); a write onto a removed config recreates it
#                            with `name` = the workspace basename; GET /api/workspace carries `configProblem: true` (a boolean, the
#                            reason is on the token-gated doctor payload) while the file does not parse — `[]`, `"x"` and `null`
#                            included (PATCH 409, file untouched) — and names the workspace by its folder when config.json is
#                            broken or missing; private tmux socket)
```

### Reliability gate

The suites that define "the core works" — run them before every merge, and
grow them whenever a core defect ships past them: `test-resume.js`,
`test-message.js` (dead-pane refusal), `test-agent-ops.js` (CLI front door),
`test-terminal-ws.js` (fd accounting), `test-provenance.js`, `test-resume-live.js`
(resume at the real tmux boundary), `test-doctor.js` (`hadron doctor` — the
reboot-readiness probe).
Rationale and the full plan: `design-notes/reliability-plan.md`.

**Silent-failure rule.** An invariant that, when false, silently *disables* a
feature instead of breaking it (a process name we don't recognise, a cwd we
refuse to scrape, a boot id we couldn't read) must warn loudly — once per
distinct (invariant, agent) pair via `warnOnce("<invariant>:<agentId>", msg)`
in `server/log.js`, never a process-global boolean — and must surface as a
`hadron doctor` finding. Logs carry agent ids, never tokens or session ids.

Individual suites can be run directly, e.g. `node test/unit/test-state-eval.js`.
`test/unit/test-state-detector.js` is a separate live integration harness that
expects an already-running server on localhost:3000 and drives its shared tmux
server; it is in no runner and exits 2 unless `HADRON_LIVE_HARNESS=1` is set.

### End-to-end module tests (browser)

```bash
npm run test:e2e   # requires: npx playwright install chromium (one-time)
#   = test/e2e/m1-onboarding.js  (fresh workspace boots → dashboard paints)
#   + test/e2e/m2-lifecycle.js   (create agent → terminal connects + round-trips; a shell tab's WS reconnects
#                                 after a drop and keystrokes flow again, closed tabs stay closed)
#   + test/e2e/m3-agent-mgmt.js  (CLI spawn → group + artifacts + mutual related link)
#   + test/e2e/m4-artifacts.js   (editor WS close → vim tmux reaped; shells preserved)
#   + test/e2e/m5-data-preview.js (CSV stats strip + notebook error/changed cells)
#   + test/e2e/m6-copy.js        (Copy/Download buttons + tab context menu)
#   + test/e2e/m7-editor.js      (text/vim editor toggle, save, paste-image flow; a file named `a$(touch pwned).md`
#                                 opens in vim with the name single-quoted — nothing runs, no pwned file, vim reaped)
#   + test/e2e/m8-annotations.js (review loop: comment → send → resolve → reopen)
#   + test/e2e/m9-artifact-reload.js (mtime poller baseline + HTML update pill, tab & split; a tab opened before the
#                                    file exists paints it when it appears; live jupyter iframes get the pill +
#                                    cache-busted proxy reload (marimo --watch reloads itself); a directory-as-file
#                                    artifact is not re-rendered every poll — proxies route-stubbed, no kernels needed; a png
#                                    artifact is an <img> (renderImageArtifact — an image whose first GET is 401 (the cookie is stale
#                                    for a few seconds after a restart; route-stubbed) waits for the token-bearing HEAD and retries once
#                                    with a cache-buster, then paints; IMAGE_EXTS = the server's IMAGE_MIMES minus svg, which stays
#                                    an editor file (markdown previews still get it served as an image), cache-busted by mtime, the poller's silent
#                                    reload repaints it, split panes watched like HTML panes via data-img-path; before, the
#                                    text editor painted the bytes as garbage); the
#                                    silent md/csv reload keeps the reader's place (prod 2026-10-08: every rewrite by the
#                                    agent yanked the preview back to the top): scrolled partway → same scrollTop after the
#                                    rewrite, scrolled to the bottom → bottom of the longer file (rememberArtifactScroll /
#                                    restoreArtifactScroll around the cache eviction in artifacts.js))
#   + test/e2e/m10-clipboard.js  (OSC 52 from pane → browser clipboard; read-request ignored)
#   + test/e2e/m11-terminal-paths.js (clickable terminal path → resolve vs pane cwd → open as current agent's artifact)
#   + test/e2e/m12-artifact-folders.js (artifact folder collapse persists across the 3s deck refresh)
#   + test/e2e/m13-command-palette.js (⌘K palette: fuzzy switch agents / open artifacts / add files via suggest)
#   + test/e2e/m14-group-case.js (agent groups are case-insensitive: "Workers"/"workers" merge into one deck group; rename re-tags every casing)
#   + test/e2e/m15-md-links.js (clicking a link in a rendered .md preview opens the target as an artifact tab; external → new tab; missing → flash)
#   + test/e2e/m16-editor-drafts.js (editor draft model: preview renders draft, reload restores it, agent-write → Save 409s with Compare/Overwrite/Cancel, Discard confirms)
#   + test/e2e/m17-annotation-ux.js (annotation UX: FAB follows the selection; cross-block/formatted/duplicate/overlapping selections anchor + paint honestly; hover card edit (a click pins the card and cancels the hover timer the mark's focus armed on mousedown — before, that timer repainted the pinned editor as the read-only hover card 150 ms later), sent read-only; CLI excerpt for formatted anchors; marks survive auto-reload — runs at a <560px preview so the P0 surfaces stay authoritative)
#   + test/e2e/m18-comment-rail.js (comment rail: cards permanently visible at ≥560px previews (width-adaptive 190-260px — split panes qualify), aligned with highlights; rail composer + in-rail edit/delete; mark↔card two-way linking; orphan + doc sections; annRailBusy edit guard; split-layout context derivation; <560px falls back to the P0 hover card)
#   + test/e2e/m19-artifacts-ux.js (artifacts add/remove UX: Browse popover survives folder clicks (pointerdown close model) + keyboard nav + hidden-files toggle; atomic add with canonical de-dupe; URL validation + escaped labels; remove with 409 drift recovery; dir artifacts — live folder groups where new on-disk files appear automatically; ephemeral file: tabs; add concurrency; viewport clamp; two pinned folders named alike with a file pinned inside each → one group per folder titled `retro — A` / `retro — B` (full path in the tooltip), each file once inside its own group open (📌 row) or collapsed (`1📌` in the header), no extra display group, collapsing one leaves the other; POST answers `coveredBy` / `covers`)
#   + test/e2e/m20-agent-ops.js  (agent ops: context-menu Pin → "📌 Pinned" section first in BOTH deck modes, card moved not duplicated, survives 3s refresh + reload; `hadron pin <name>`; `hadron close <name>` → tmux dead + JSON archived + ls --archived + restore, with the dashboard left ON the closed agent: its WS is refused (4404), no reconnect loop, record not blanked/resurrected; in-pane `hadron message` sender attribution + --raw; ambiguous names exit 1, nothing delivered)
#   + test/e2e/m21-needs-me.js   (triage: cards light on unseen done/blocked with a "N need me" counter; a 1-s dwell on the agent's terminal in a focused window acks it — card goes quiet, ackRev persisted, and the client never PATCHes `state`; an unread agent stays lit when its state moves on; Alt+N jumps to the next unread and wraps; a re-raise on the active agent is acked as the rev moves; "Only Agents That Need Me" keeps the active card and survives a reload; the palette lists all agents (no 8-row cap) with a "needs me" hint; an unread agent whose pane goes to `working` (PATCH twin) goes quiet with no client PATCH — the server acked the turn — and the next done lights it again)
#   + test/e2e/m22-stale-fold.js (cards + stale fold: a seeded agent whose three timestamps are days old folds under its
#                                 OWN group's "▸ N stale" row — the last line of the group, opened in place with the cards
#                                 dimmed under the live ones, no global Stale section (harness `seed(ws)` hook writes it before
#                                 boot); fresh or timestamp-less agents stay visible; a row click toggles that group and the
#                                 open state (deckStaleOpen = Set of group keys, "status:<state>" in the status layout, which
#                                 folds per bucket too) survives the 3-s refresh + a reload; View → "Show Stale Agents"
#                                 (deckShowStale) opens every row, persists, and a row click while it is on closes just that
#                                 row and turns it off; a closed row takes no Alt+N slot while the
#                                 palette's full order still reaches it; the active agent never folds; context-menu Park →
#                                 fold + ⏸ + `parked:true` on disk with tmux alive and nothing archived; PATCH state done
#                                 pulls the parked card out lit and acking folds it again; Unpark restores; View → Fold
#                                 Stale After "Never" removes the age fold, persists, "1 day" folds again, an unknown value
#                                 falls back to 3 days; the tooltip spells out the timestamps; a seeded UNREAD raise 5 days old (the
#                                 phone-app case: attentionRev 2, ackRev 0) counts for nothing at 3 d — folded, counter hidden, tooltip
#                                 "last needed you 5d" — lights and counts again under Never ("waiting for you 5d"), ages out again at 1 d)
#   + test/e2e/m23-context-badge.js (context badge: seeded transcripts (CLAUDE_CONFIG_DIR relocated) → "64%" plain,
#                                 "85%" red (level "hot": 10k before auto-compact on 200k), "30%" for 300k on a
#                                 "[1m]" model and 950k of 1M is "95%" but only amber (colour is headroom in tokens,
#                                 not a percentage); the open GET carries {pct, source, level} only, tokens/window
#                                 and the transcript text need the token; a shell agent has none; appended usage
#                                 moves the badge within poll + refresh, amber at 75%; tooltip "context 64% used
#                                 (128k of 200k, from the transcript)"; a pane under an agent process showing
#                                 claude's footer (❯ line, then "72% context used") → source "pane", gone again when
#                                 the foreground is a shell; the same footer in the pane of an agent WITH a
#                                 transcript wins over it and hands back on exit; nothing persisted)
#   + test/e2e/m24-quota.js (quota widget in the top bar: seeded receipt + codex rollout (CLAUDE_CONFIG_DIR /
#                            CODEX_HOME relocated) → each vendor is its logo (inline SVG, aria-labelled), and a
#                            window's number is drawn only once View → Show Quota (default 30%) of it is used — 28/4/9
#                            stay in the tooltip, "5h 61%" is the bar and Claude keeps a dimmed logo (q-quiet); all
#                            windows under the threshold → logos only, tooltip intact, never hidden like "nothing
#                            known"; "Always" shows all four, persists across a reload, an unknown value falls back to 30; amber from 50 / red from 80, tooltip with
#                            source + age + reset countdowns; a new receipt moves the number on the next poll, a
#                            vendor with nothing known drops out, both gone → hidden; anonymous GET /api/quota is 401; a skipped source stays in the bar — a stale receipt as "<label> ⚠ stale 21d" red when
#                            its last receipt had a bad/≥80 window else amber, last picture in the tooltip; an unreadable file "<name> ⚠" + reason)
#   + test/e2e/m25-switch-latency.js (agent-switch latency: a shell agent seeded with 35k CJK lines (history-limit
#                                 raised on the session + window re-created, tmux's default 2000 would trim it; ≥ 20000
#                                 rows asserted), viewed in a vsplit beside its artifact while the other agent is
#                                 full-width (prod 2026-09-29: 134 vs 269 cols); timed card clicks small↔big ×3 must
#                                 paint the pane's content within 3 s each; every switch's WS URL asks for the TARGET
#                                 agent's fitted cols/rows up front (switchSession lays out + fits before connectWs —
#                                 before, the outgoing agent's size went on the URL, the pty was spawned wrong and a
#                                 resize corrected it: two reflows + two claude re-renders per switch, seconds on a
#                                 long session), no correcting resize frame follows a connect (framesent captured),
#                                 one connect per switch, and each tmux window keeps its own size across the
#                                 switches = fitted xterm minus the status-line rows)
#   + test/e2e/m26-changed-files.js (file panel Changed / Core / Pinned: seeded transcripts (CLAUDE_CONFIG_DIR
#                                 relocated) → CHANGED rows newest write first, relative to the agent's cwd, "2× 2m",
#                                 a Read-only file absent, two agents in one cwd list their own; the panel order is
#                                 Pinned, Changed, Core, Related — Changed and Core start COLLAPSED (collapsedArtFolders
#                                 holds the deviation from a group's default: data-af-default="closed"), a header click
#                                 opens one and it stays open across the 3-s refresh; CORE ranks every touched file by
#                                 3·writes + reads (ties by recency, reads included) and only INSIDE the workspace
#                                 (namedUnderWorkspace in resolvedSession's coreSkip — lexical, realpath fallback memoised
#                                 30 s, a ranking hint and NOT the insideWorkspace jail; a /tmp write is a Changed row, never
#                                 core, prod 2026-10-09: a young agent's Core was all /tmp screenshots; wire-level proof in
#                                 test-changes.js); 📌 on a Core row
#                                 → a file artifact under Pinned + the row leaves
#                                 Core (the server drops pinned files from core); × → `coreDismissed` on the record,
#                                 hidden across the 3-s refresh, Changed still lists it; an Edit appended to a
#                                 transcript re-ranks Core and puts the row on top of Changed, and a file both agents
#                                 wrote says "also Beta" / "also Alpha" from each side; a row click opens an ephemeral
#                                 tab (no artifact); the header collapse survives the refresh; the Artifacts header
#                                 reads "Pinned", the button "+ pin a file", `hadron help` documents `hadron artifacts
#                                 pin` (add = alias); wire: `files` {changed, core, total, complete, truncated?,
#                                 partial?} and `coreDismissed` on the token-bearing list only, /files 401 without the
#                                 token, null for a shell agent, no session id anywhere; file jail in the panel: a /tmp
#                                 text file the transcript wrote is a Changed row whose click opens it with its text in a
#                                 read-only editor (no Save, status "outside the workspace — read-only here; edit it in the
#                                 terminal"), typing and Ctrl+S change nothing on disk; switchTab("file:<outside file>")
#                                 paints .artifact-file-error with the server's "… outside the workspace and no agent's
#                                 folder — pin it to open it" and no editor (fileErrorText in markdown.js: a 403's error
#                                 text replaces "Could not load file" in the tab, the split pane, the image and HTML
#                                 artifacts, the text editor and a markdown link's flash))
#   + test/e2e/m27-changes-view.js (Changes view: "⎇ Changes" by "+ pin a file" opens a tab with git's picture of the
#                                 agent's cwd — branch, rows in git status order with status letter + path + "+2 −1",
#                                 no written-by-this-session dot for a shell agent; a row click paints the unified diff
#                                 with coloured +/− lines and a hunk header, × closes it; an edit on disk moves the
#                                 numbers and the open diff within the poll with the selection kept; a non-git agent's
#                                 view says so; Primary hides the view)
#   + test/e2e/m28-system-notifications.js (OS-level notifications: View → Notifications → "System Notifications" asks for
#                                 permission once, ✓, persists in the ui state across a reload, raises a confirmation;
#                                 while the tab is hidden (document.hidden / hasFocus stubbed) a done/blocked agent —
#                                 the active one included — raises "<Name> is done|blocked" tagged hadron-<id> with
#                                 the block reason as body, click switches to the agent and closes it; visible + focused
#                                 raises nothing (banner + title flash cover it); Notifications Off silences it, Banner
#                                 Only makes it silent, System off stops it while the level stays; no Notification API or
#                                 permission denied → an in-page message saying why, item stays off. Notification is
#                                 stubbed via addInitScript (headless raises none). Fixed on the way: submenu items were
#                                 bound twice in bindMenuClicks, every submenu action fired twice)
#   + test/e2e/m29-checkpoint.js (checkpoint: `hadron checkpoint --goal … --next … -- <outputs>` typed INSIDE the agent's
#                                 pane lands on the record (goal/next/outputs/at, no blocked key) and the CLI echoes it; the
#                                 card's sub line shows "→ next" (.dk-cp) while idle, the tooltip lists goal/next/outputs under
#                                 "checkpoint", the token GET carries it and the open GET does not; `--blocked` merges (goal + next kept) and wins the sub
#                                 line as "⚠ …"; survives a reload; `show` prints it, `clear` removes line, record and wire)
#   + test/e2e/m30-pwa.js (installable web app: GET /manifest.webmanifest is an open, no-cache
#                            application/manifest+json with EXACTLY the allowlisted fields, named "Hadron — <workspace>"
#                            (two instances → two names), never the token; every listed icon is a real PNG of the
#                            declared size (client/assets/icons, regenerated by scripts/make-icons.py), index.html links
#                            manifest + theme-color + apple-touch-icon and carries the workspace name HTML-escaped as
#                            apple-mobile-web-app-title; Dock badge (navigator.setAppBadge/clearAppBadge stubbed) follows
#                            the needs-me count — set on done, cleared by the M21 dwell ack, not re-sent when unchanged,
#                            NEVER touched while /api/sessions polls fail (a frozen count beats a false zero), a rejecting
#                            API breaks nothing and an absent one leaves the topbar counter alone; an OSC 52 write the
#                            browser refuses (Safari: no user gesture) becomes a one-click Copy offer that writes from the
#                            click (ages out after 60 s; one at a time). No service worker on purpose. The M28 notification body carries the workspace name.)
#   + test/e2e/m31-corrupt-record.js (an unreadable record is recovered, never dropped: a 0-byte <id>.json seeded before
#                            boot paints a card named by its id with a ⚠ badge whose tooltip names the quarantined
#                            <id>.json.corrupt-<stamp>; the healthy sibling has no badge; on disk a valid placeholder with
#                            recoveredFrom beside the untouched original)
#   + test/e2e/m32-chat-view.js (chat view — client/chat.js over GET /api/sessions/:id/conversation (server/conversation.js,
#                            test-conversation.js): "💬 Chat" in the file panel opens a Chat tab beside Primary (the last-reply strip above the work area is the terminal's summary — not drawn over the chat tab, back on Primary): the prompt as a
#                            bubble (Chinese verbatim), the finished turn folded into a "Worked for 45s" row (M42) that a click opens, the reply's markdown rendered, a code block with a sticky header (language +
#                            Copy), Thinking one collapsed line, tool cards one line (name + path relative to the cwd, ✓/✗ from the
#                            result; Edit expands to a −/+ diff of old/new with the error text; a Read + Edit run sits behind one summary row
#                            "Read a file, edited a file · +1 −1 · 1 failed" until clicked — M35; the density switch: Verbose opens all), the
#                            turn's duration; an appended exchange lands within the 1-s poll by PATCHING the DOM (elements already
#                            on screen keep their identity — a marker survives — so a selection and the reader's place do) and the
#                            view follows the tail only while the reader is at the bottom; scrolled up, a "↓ N new" pill counts
#                            arrivals and a click jumps down (autoScrollPaused; programmatic scrolls flagged); a replaced shorter
#                            transcript (generation moved) drops the picture; more than a page → "Load earlier (N more)" prepends
#                            with the reader's place kept; View → Chat View First (the workspace's `landing`, default chat, PATCHed
#                            to /api/workspace) lands every agent on its chat with the Primary tab HIDDEN — the file panel's
#                            "⌨ Primary" opens it as a closable tab, the landing tab has no × — in a split layout the terminal
#                            is a pane already, so Primary has no × there and the chat is an ordinary closable tab (a chat landing
#                            is always in the agent's open set — opened for the agent actually shown, a fresh browser with no ui
#                            state included, and by the View toggle in a split too; a terminal landing adds no entry — so a split
#                            straight from the cold landing shows terminal + chat;
#                            the terminal a split forces is never saved as the agent's tab, and back in tabs the tab active
#                            before the split returns); a ui state
#                            written before the workspace landing (every agent on "terminal") is migrated once
#                            (landingMigrated) so the new default shows, and the last-seen landing is cached in it for a load
#                            where GET /api/workspace fails — a shell agent's chat says it has no
#                            conversation; legacy modules boot with landing: "terminal" via the harness; the
#                            live line shows only while the agent is working. Stable reading (astra's FIX FIRST pass, G2b): the
#                            reader's place is an anchor {id, offset} taken on every reader scroll while paused — Primary and
#                            back puts the item they were on where it was with the pill still up, a new exchange counts on it
#                            ("↓ 2 new") without moving them; while following, EVERY arrival lands the reader at the bottom, a
#                            multi-screen reply included (the operator's rule 2026-11-08: only an explicit scroll up pauses it;
#                            the 1200-record catch-up while paused leaves "↓ 1000 new"); an assistant message is patched
#                            block by block (data-sig = length + FNV-1a of the block, chatRenderAssistant; nodes matched by block index — an empty thinking block renders no node) so a text block
#                            landing on the same message keeps its Thinking node (a selection in it would survive) AND counts
#                            on the pill (added + grew); hidden items (turn without duration, queue dequeue) never count; a
#                            same-conversation cache rebuild keeps a scrolled-up reader's place (finishRebuild: earlier pages
#                            loaded, bounded, until the anchored item is back) and counts what was written meanwhile by ord,
#                            only a different conversationId goes to the bottom. Honest state: "Working · last activity Ns ago
#                            · running: Bash ls -la" / "· Bash ✓" (the age of the last RECORDED item, never the turn's length);
#                            blocked → "Needs input — <blockReason> · Open Primary" (click → terminal tab) and the chat tab does
#                            NOT ack attention (chatAttentionVisible, read by app.js terminalOnScreen: not while scrolled up,
#                            offline, mid-rebuild or blocked — done with the latest on screen IS acked); a result-less tool
#                            card's "…"/"–" glyph is CSS from .chat-working, so it follows the pane's state every tick without a
#                            re-render; the server unreachable → an "Offline — …" banner (chat-banner, never the ellipsized
#                            header slot) and no live claim, the last picture stays; a refresh in flight is never overlapped by
#                            the next tick (busy); a tail page's `more` (earlier items) is not paged forward; queue items read
#                            "claude queue · …" (claude's own historical queue, not G3's outbox); Thinking is not italic.
#                            Review-driven: the paging cursor advances only as far
#                            as the pages applied (1200 records appended at once — more than CHAT_PAGES_PER_TICK pages — all
#                            arrive; with `m.rev = data.rev` the client stalled 200 behind for good); a page fetched with a cursor
#                            the conversation does not honour (adopted/resumed/cleared conversationId, or rev went backwards)
#                            drops the picture and refetches the tail in the same tick (an adopted second session id paints the
#                            new conversation, never a blank one); a server-side cache rebuild (HADRON_CONVERSATION_IDLE_MS=1500
#                            in the test, prod 2 h; a fresh cache's generation is seeded from the clock, index.js
#                            conversationFor) is a new generation → fresh last page + "Load earlier", nothing silently extended
#                            past a hole; markdown goes through markdown.js mdRender = marked + mdSanitize (an ALLOWLIST: parsed
#                            in an inert DOMParser document, a new tree built in a second one from MD_ALLOW elements/attributes only,
#                            serialised once; SVG/MathML and MD_DROP_SUBTREE (script, style, iframe, form fields, media…) go with their
#                            subtree, other unknown elements are unwrapped; no on*, id, name, style, hidden, srcset; href/src only
#                            http/https/relative/#, mailto on links, data:image/(png|jpeg|gif|webp) on <img>; class only
#                            language-X on code and "dataframe" on a table; every <pre> rebuilt as <pre><code> plain text, then
#                            hljs-highlighted — what a block draws is what Copy and ▷ Run read) for the chat, the .md artifact
#                            preview and notebook markdown cells / text/html outputs (M39) — a reply quoting <img onerror> / <script> /
#                            [x](javascript:) renders inert; an open Thinking survives its message's rev moving (m.open keyed
#                            `<id>:think:<i>`); an unchanged tick never scrolls; Standard after Verbose closes the hand-opened card too; the density persists
#                            in the ui state; chatModels is an LRU of 6 pictures; a path is offered as a link only under the
#                            agent's cwd or the workspace)
#   + test/e2e/m33-composer.js (the composer under the chat view — chat.js chatComposer over /draft + /message +
#                            /outbox, against a fixture process NAMED claude exec'd into the agent's pane after boot
#                            (test/e2e/fixtures/claude-m33.sh: bracketed paste on, logs what it is typed, appends a user
#                            record to the seeded transcript per paste, ❯ prompt): the composer is focused on open; typing
#                            Chinese is saved locally (localStorage hadron-draft-<id>) then PATCHed with the revision
#                            (500 ms debounce, 3 s max wait, flushed on leaving the tab / hiding the page) — status line
#                            "Draft saved locally" → "Draft synced", a reload restores it, a second browser context sees
#                            it; another device advancing the revision → the next PATCH's 409 becomes "Draft changed on
#                            another device" with Use this device / Use other device, nothing merged, the composer keeps
#                            its text; a draft for an earlier conversation (`stale`) is offered Restore / Discard, never
#                            pasted in; Enter with isComposing / keyCode 229 (the IME committing) sends nothing,
#                            Shift+Enter is a newline, Enter sends: the composer is cleared at once, the draft cleared on
#                            the record, a row under the composer with a fresh requestId → POST {when:"auto"}; the row
#                            follows the entry (Sending… / Send after this turn + Send now (not on a stale row) + Edit + × / Sent ·
#                            waiting for claude… / Delivered mid-turn · claude reads it with its next step (handedWhile working:
#                            claude records it as a prompt when it takes it at its next step — staging 2026-11-08, the bubble
#                            came at the end of a 25-s tool call — so the row goes with the bubble like any other; once the
#                            pane has left `working` it says "Delivered mid-turn · waiting for claude…" and after 20 s
#                            "Delivered mid-turn, not in the conversation — Primary shows what claude did with it": a lost
#                            paste stays visible) / two or more queued → "Merge N into one message" (clipped
#                            wire rows are filled from GET /outbox first — proven across a reload with a 600-char row —, each
#                            DELETEd and folded in only when the DELETE says `removed: "queued"`, one new entry, texts joined
#                            by a blank line; a DELETE the server does not answer stops the merge with what was taken off the
#                            record put back into the composer, nothing reordered) / Not delivered — <error> + Retry + Edit +
#                            Discard / Not sure this was sent + Send again + Edit + Discard, textContent only; Edit fills a
#                            clipped row the same way) and goes — the entry DELETEd — once claude recorded the same
#                            text as a user bubble; a multi-line Chinese message reaches claude as one paste; typing
#                            right after Send stays in the composer and is the draft; working/blocked → "Send after
#                            this turn" on the record, nothing typed into the pane or the dialog, delivered once idle,
#                            × cancels it for good, Edit takes it back, the queued row survives switching to another
#                            agent and back; the POST aborted on the wire → "Not sure this was sent" after GET /outbox
#                            finds nothing, never resent on its own, "Send again" delivers exactly once; an image pasted
#                            into .chat-input is uploaded and its bare path inserted (markdown.js IMAGE_PASTE_TARGETS);
#                            a handed row not seen as a bubble for 20 s says "Handed to claude, not in the conversation yet" — no pointer to Primary by default;
#                            the bar under the input (Claude-app style): model ▾ / effort ▾ from the transcript (conversation.js: the last
#                            assistant record's message.model + top-level effort, or claude's own "Set model to …" / "Set effort level to …" (the label on one line — a line break in it is other output)
#                            output — ANSI and backticks stripped; <synthetic> / API-error records never move it; wire `model`/`effort`),
#                            the permission mode, a context ring (sessions' `context`, contextLine tooltip); a pick is `/model <alias>` /
#                            `/effort <level>` through the outbox, offered only at claude's prompt (working/blocked → the menu says why, rows
#                            inert), "switching…" until claude records the command (chatObserved matches command items), the menu says
#                            /model also saves claude's default for new sessions; ■ only while working → POST /api/sessions/:id/interrupt
#                            (one Escape under the pane lock; 409 unless the pane reads working or when a shell is in the foreground);
#                            a recorded command is drawn with one slash; a composer message that IS a slash command ("/rc", not "/tmp/x …")
#                            is an idleOnly entry too — mid-turn claude would queue it as prompt text — and its row goes once
#                            claude records the first command after the hand-off with the same args, under any name (an
#                            alias is recorded by its full name: /rc → /remote-control, a system local_command record);
#                            ↑ in the EMPTY composer with queued (not stale, not idleOnly) rows takes back the NEWEST one for
#                            editing — the Merge path (takeBack: clipped rows filled from GET /outbox, DELETEd, folded in only on
#                            `removed: "queued"`, a DELETE with no answer stops with what was taken kept); ↑ again while the
#                            composer holds only what was taken back takes the next one, above with a blank line (order kept);
#                            "Took back N queued messages · Re-queue" under the composer queues the text again as one entry, the
#                            next edit takes the line away; without queued rows ↑ recalls this conversation's prompts — M45)
#   + test/e2e/m34-permission-cards.js (permission cards under the chat view — chat.js chatDialogCard reading
#                            `dialog` off the 3-s sessions poll, against test/e2e/fixtures/claude-m34.sh exec'd into the
#                            pane: a .chat-dialog card between the outbox and the composer with the kind badge + title,
#                            code sections as <pre>, the question, one full-width row per REAL option stacked vertically
#                            (number, label, the ❯ one marked, the parser's scope detail under option 2's label), Amend… (an
#                            inline field → {action amend}) and Cancel (Esc); the live line says "Needs input · answer below"
#                            (no card → "Open Primary" as before); a click POSTs with the card's key, disables the buttons
#                            while in flight, then one line "Answered: <label>" (textContent) stands in the card's place until
#                            the pane leaves blocked or the next dialog shows; while keyboard focus is INSIDE the card (a
#                            keydown listener on .chat-dialog, tabindex -1: a click on its non-button area or Shift+Tab from the
#                            composer puts it there, the card never takes focus by itself) a digit 1-9 answers that numbered
#                            option like a click and Esc is Cancel, and the foot shows "1-9 answer · Esc cancel"; never on
#                            auto-repeat, with a modifier, while the IME composes, from the card's own field or on a disabled
#                            option; a key anywhere else (reply text, a file-panel button, a menu, a selection, the composer) is
#                            no answer and other Esc handlers are untouched — M45); the dialog back → the card is back; the operator
#                            answering in Primary while the card is stale → the click's 409 repaints the card from the
#                            server's picture, nothing typed twice; the folder-trust list is a Choose card whose row
#                            click sends Down, Enter, and a ↓ typed in the terminal moves the card's mark — the next
#                            row click moves from THERE (Up, Enter); chatAttentionVisible stays false while blocked)
#   + test/e2e/m35-chat-density.js (chat collapse rules — chat.js CHAT_RULES, one table of kind × density (Compact / Standard /
#                            Verbose, the header's switch, `chatDensity` in the ui state; a state with the older chatExpandAll: true reads
#                            Verbose): Standard draws a run of tool calls with nothing said between them (across assistant messages, thinking
#                            inside the run counts; broken by a text block, any other visible item or an API error) as ONE row "Ran a command,
#                            read a file, edited a file · +1 −1 · 1 failed" (chatGroup: counts per kind, Edit/Write/MultiEdit line totals of
#                            the calls whose result succeeded — a failed or pending edit adds nothing,
#                            ✗ + red count when a call failed — failed cards are not opened for you, claude retries constantly; "· now: Bash
#                            pwd" while the pane works) with the cards hidden until a click; the open run stays open as it grows (keyed by
#                            its tool ids); Thinking a collapsed line; a `hadron message` (bin/hadron.js attribution "[hadron message from
#                            NAME (id)]") is "✉ from NAME" — whole under 3 lines, else one line "✉ from NAME · first line · N lines" — the
#                            id never drawn; a prompt taller than 12 DRAWN lines (chatMeasureClamps after layout,
#                            so one unbroken CJK paragraph folds too) clamped with "Show all · N lines, X chars" / "Show less";
#                            command output of ≤ 2 lines and ≤ 300 chars inline, longer a collapsed line "… +N lines" over its last 3 lines. Compact hides Thinking; Verbose
#                            opens every card, Thinking, agent message, prompt and output with no run rows; a hand choice (m.open / m.shut)
#                            holds through every poll and a density switch resets them all; under Standard a finished turn's tools and
#                            the short interim line "先跑测试。" are behind its "Worked for …" row (CHAT_RULES.turnFold, M42) while a report
#                            holding a list stays visible (CHAT_RULES.turnProse); under Compact the report folds with the work; the final
#                            reply stays at every density;
#                            the "files changed" card at a finished
#                            turn's end (the server's turn `files`; CHAT_RULES.turnFiles clamps it to 8 rows at every density):
#                            "Files changed · 11", rows status + path relative to the cwd + "+N −M", a failed Edit not listed, 8 rows
#                            then "and 3 more" that expands to "Show less" and folds back — a hand action (m.handAt: the tail-follow
#                            does not snap the reader down), the card re-rendered alone; a row click opens a file: tab, "⎇ Changes"
#                            (only when GET …/changes says the cwd is a git repo — a no or a failed request is asked again after
#                            CHAT_GIT_RETRY_MS (60 s) when a card is built, never sooner) opens the Changes view, "N subagent calls —
#                            their writes are not listed" when the turn had any, the card is the same node across later polls and
#                            raises no pill (the reader stays on the tail after expanding); a turn whose list is empty (subagent
#                            calls only) is one dim line "N subagent call(s) — files they wrote are not listed" + "⎇ Changes", no
#                            "Files changed" header, and nothing under Compact (CHAT_RULES.turnSubagents))
#   + test/e2e/m36-freeze-log.js (freeze log — client/perf.js: a 100-ms heartbeat, a gap ≥ 200 ms between beats is a freeze
#                            (ms from the long-animation-frame entry when the browser timed one, else the gap — an upper
#                            bound, so a 200-ms block is never missed), carrying the perfMark labels set inside it (an
#                            allowlist: UI_MARKS in perf-log.js), the view and agent; a 700-ms busy loop after
#                            perfMark("render") is ONE freeze of ~700 ms with that mark, a 50-ms stall is nothing, a hidden
#                            page records nothing, card clicks are switch samples; with long-animation-frame hidden, three
#                            210-ms blocks run right after a heartbeat are three freezes of ~210 ms; `hadron perf` prints the
#                            freeze section and the switch table)
#   + test/e2e/m37-chat-tail.js (tail-first chat: a 150-exchange transcript with HADRON_CONVERSATION_TAIL_BYTES=24000 opens
#                            on its tail with "Load earlier" (no count); clicking until it goes shows every reply and prompt
#                            once, in order, each split message (text record + tool_use record) with both parts, an exchange
#                            appended between clicks at the bottom; a cursor poll never places a backfill-merged item above
#                            the loaded window (chat.js applyPage firstHeld filter); a transcript whose last record alone is
#                            over the window answers its first page with the records before it; a queue line hidden on the
#                            client because a record named it in `hides` shows again once that record's newer copy drops it —
#                            a backfill re-pairing — whichever update lands first (m.hidden: line id → hiding record, clientDup); an older copy
#                            of the record (page crossing a poll) changes nothing; a ▷ Run row "!cmd" is seen (chatObserved) once claude
#                            records the bash input as command "!" with that command, never by another command)
#   + test/e2e/m38-codex-chat.js (codex chat view: a synthetic rollout (originator codex-tui, source "vscode") seeded under a
#                            relocated CODEX_HOME for a codex agent with a manual session id → GET /conversation reads it (no session
#                            id on the wire), the Chat tab paints the Chinese prompt, the replies and the usage-limit error turn;
#                            Verbose: the Edit card's diff coloured + / −, Write, Delete "file deleted", a failed command ✗ + exit 2;
#                            the bar shows "gpt-6.1-sol" / "High", pickers off with "switch … in its terminal", the menu has no
#                            rows, the composer says "Message codex"; a codex agent whose rollout is not there yet says "waiting
#                            for codex's first turn"); the turn that changed files ends with a files card (README.md edited +1 −1,
#                            NOTES.md created, old.txt deleted and not a link, no "⎇ Changes" outside a git repo))
#   + test/e2e/m39-hostile-content.js (hostile content drawn as text: a transcript, an .md artifact and an .ipynb seeded with
#                            SVG set/animate href, <img name=getElementById> clobbering, on* handlers, javascript:/vbscript:/data:text
#                            links (case, entity, whitespace, newline forms), <noscript>/<math> mutation shapes, hidden/styled text,
#                            a <pre> with a hidden span, a bidi `!` line → window.__pwned never set, no dialog, every hostile link
#                            clicked; no svg/math/script/style/form, on*, id/name/style/hidden/srcset or script URL in the chat or the
#                            preview (headings' md-<slug> ids aside); a hidden-span <pre> draws all its text and ▷ Run names exactly
#                            it (without the `!`); ▷ Run only for a command visible whole (chatRunnable: printable ASCII, single spaces, CJK letters/
#                            punctuation, ≤ 300 chars) — a tail past 200 spaces, bidi, NBSP, U+180E/U+034F, Hangul fillers, tag
#                            chars, variation selectors, U+3000 get none, `!ls -la` and CJK arguments do, with a wrapping <pre>;
#                            50k nested <div> (chat reply, .md file) is drawn as its escaped source (mdTooBig: > 10000 "<" or
#                            > 2M chars, counted on the markdown source; first 100k chars + "N more characters not shown")
#                            within 5 s with no page stall ≥ 2 s;
#                            legit markdown still renders (table, task list, ```js with language-js + hljs spans, https/mailto/
#                            relative links — a relative link still opens its tab —, a data:image/png image, details, align on
#                            <p>/<img>, width="50%", heading ids md-<slug> with CJK and -1 repeats); [x](#legit-heading) scrolls
#                            the preview to its heading with the URL unchanged; Ctrl+click / middle-click on /api/file?path=… opens
#                            the file as a tab and no browser tab; the pinned CDN
#                            scripts load with their SRI hashes; notebook: a markdown cell renders through mdRender with its <script>
#                            inert, a text/html DataFrame shows as table.dataframe, image/svg+xml (onload + <script>) is an
#                            <img src=data:image/svg+xml…>, application/javascript shows its text/plain; deck card: icon /
#                            blockReason PATCHed as markup show as text, a sessions list rewritten in flight (page.route) with
#                            state/blockReason/substatus/icon as `x" onmouseover=…` builds no attribute over two deck refreshes
#                            (knownState + esc), a pane printing "✢ Compacting conversation… (<img onerror>)" under node reads
#                            "compacting" with no element on the card; the dashboard paints after a reload; vim on a file named
#                            `x$(touch PWNED).md` opens it (shellQuote: one single-quoted word, a control char in the path → the
#                            text editor) and no PWNED file appears)
#   + test/e2e/m43-run-shell.js (▷ Run on a chat code block — chat.js chatRunPlan / chatWireRun + terminal.js runInShellTab over
#                            POST /shell-run (test-shell-run.js): a seeded ```bash block → ▷ Run (tooltip "Run in a shell tab: <cmd>",
#                            a spinner until the route answers, an inline error on failure, no "Sent") makes "Shell 1" the active
#                            tab with the output on its screen, nothing typed into the agent's pane, and the note under the block
#                            says "Typed into sh1 · <cwd>"; a two-line block first asks with dryRun and shows a confirm row (the shared
#                            chatConfirmRow) with the whole text, the tab and its cwd — nothing typed until Run, then both lines in
#                            the same tab, the run POST carrying the confirmed {shell, cwd} (a 409 changed asks again with the new
#                            facts); after `cd /tmp` in the run tab one line opens a confirm row naming /tmp and runs there once
#                            confirmed; a console block mixing "$ " prompts with output offers no Run and no ▾ (all lines "$ " →
#                            prompts dropped; a `!` in the text → no ▷ Run, only the ▾); ▾ "Run in claude's session (!)" —
#                            claude agents, single-line blocks only — opens the confirm row with the exact `!cmd` and the agent's
#                            cwd: Cancel / Esc send nothing, Run / Enter sends the `!cmd` as the idle-only outbox entry; with a
#                            permission dialog up the item is disabled with the reason as tooltip, while working it says "queued
#                            until the turn ends"; a cursor agent's block has ▷ Run and no ▾. Runs on the shared tmux server like
#                            every e2e module — the harness has no private-socket option)
#   + test/e2e/m42-chat-polish.js (chat readability, one seeded conversation: diff rows one line each; a run's +N −M from
#                            successful edits only; Delete "file deleted" / "not deleted" by result; MultiEdit "edit k of n" + a diff
#                            each, no JSON; secondary text ≥ 4.5:1 on #0d1117 and #161b22 (.chat --text3), .ci-auto opacity .75 still
#                            ≥ 4.5:1; reply h1/h2/h3 18/16/14px, no underline; a <system-reminder> meta record and a prompt that is
#                            wholly a hook envelope are one "⟨⟩ <kind> · first line" row whose body opens as "name: value" text, no
#                            tags (chatEnvelope); a 1280-char one-line CJK prompt folds at 12 drawn lines, a 248-char one has no
#                            button; a Bash row shows input.description with the command as tooltip + in the card, no description →
#                            the command, never repeated in the card; an open run's cards hang under it (14px, 2px rail, no card
#                            border, the rail unbroken across messages); the hover time clear of every caret; ANSI-free output;
#                            "… +7 lines" over rows 8-10; code Copy without the trailing newline; the "↓ N new" pill centred on the
#                            scroll area, clear of the send button; column 860px.
#                            What to hide: a finished turn (ended — a turn record or an end_turn reply — or followed by another
#                            prompt) whose last reply comes after tool calls folds under Standard and Compact (CHAT_RULES.turnFold,
#                            chatTurns / chatTurnFold) into one .chat-turnfold row "Worked for 2m 14s · Ran a command, edited 2 files ·
#                            +1 −1 · 1 failed" (duration from turn_duration, else prompt → final reply; counts and +/− as chatGroup)
#                            in front of the turn's work, the final reply under it; a click opens it in place with the reader's place
#                            kept, the hand choice holds across polls, a density switch resets it, Verbose draws no rows; a turn
#                            with an API error, a plan (ExitPlanMode), an answered question (AskUserQuestion), a compaction or a
#                            system error, an abort (a reply "Aborted" / stopReason "aborted" or "error" — Pi, codex) or claude's
#                            "[Request interrupted by user]" line (never a prompt in chatTurnStarts), and the running turn, never
#                            fold; a mid-turn notice stays inside its turn (chatTurns and chatFold read it alike); under Standard a
#                            text block that matters (over CHAT_PROSE_CHARS = 280, or a code block / table / list / heading —
#                            CHAT_RULES.turnProse, Compact folds it) stays visible and splits the work: one row per stretch with a
#                            tool call ("Worked for 50s · Ran 2 commands", then "Ran a command"), the short interim line folded; the
#                            row carries the duration so the record's "turn · 50s" line is hidden (ci-turn-inrow); a queued prompt
#                            that splits claude's turn gives the duration only to the part with the turn record; a turn that ends
#                            while the reader is scrolled up inside it (the anchor is one of its items) or whose prompt arrives with
#                            "Load earlier" (m.heldBefore) starts open — a hand choice (m.turnSeen); "↓ N new" counts only arrivals
#                            on show (chatNodeShown: folded into a turn's or run's row = not counted; a turn arriving whole while
#                            scrolled up counts its prompt and reply); a "New" divider whose first new item is folded sits above
#                            the fold row; TodoWrite is a "Todos · k of n done" checklist card (☐ / ◐ activeForm / ☑) and, while any item is
#                            unfinished, a one-line .chat-todos strip above the composer (click → the list), gone once all are done,
#                            read from the latest TodoWrite after the last compaction, not shown while that list's card is on screen
#                            with < 48 px drawn under it (content terms, so the strip's own height never flips it) nor once its turn
#                            ended with the pane not working;
#                            ExitPlanMode is an open "Plan · approved" card whose plan is mdRender'd markdown (code block + Copy, never
#                            ▷ Run — a plan's "! npm test" is to read);
#                            AskUserQuestion an open question card with the picked option marked; both end a tool run; a "New"
#                            divider above the first item that arrived while the page was hidden, scroll unchanged, cleared once
#                            the reader reaches the bottom; a sticky one-line header names the prompt above the view, a click puts
#                            it 8px under the top, Alt+↑ / Alt+↓ (focus in the chat or an empty composer) jump between prompts;
#                            the rail runs on after a message that starts with Thinking; promptKey ignores the IME (isComposing /
#                            keyCode 229) and only Alt+↑/↓ are its keys; the sticky header is opaque and .chat-scroll has
#                            scroll-padding-top; at 1280×600 the todo strip, two outbox rows, a permission card and the composer
#                            are all in the window with ≥ 60 px of conversation (blocked state, dialog and outbox stubbed on the
#                            sessions poll, m42-600.png))
#   + test/e2e/m45-chat-composer.js (composer conveniences — chat.js, Alpha on the M33 fixture, Beta on the M34 one: prompt
#                            recall — ↑ in an EMPTY composer with the caret on the first line brings back this conversation's
#                            prompts from the loaded chat model newest first (consecutive repeats once; agent messages, images
#                            and envelopes left out), ↑ again further back, ↓ (caret on the last line) forward and back to empty;
#                            nothing while the IME composes; ↑ with typed text only moves the caret; an edit ends recall and the
#                            text is an ordinary draft (synced), a recalled text alone saves nothing; queued rows first: ↑ takes
#                            them back (each DELETEd exactly once — request spy —, joined by a blank line, nothing typed into the
#                            pane) ONE per press, newest first, the next above with a blank line, "Took back N queued messages ·
#                            Re-queue" (Re-queue → one queued entry with the composer's text; an edit takes the line away), a
#                            DELETE with no answer stops with what was taken kept and "Stopped — the server did not answer; 1
#                            message taken back…" under the composer; draft convergence — one draft PATCH in flight at a time,
#                            a clear or a send while one is held on the wire (route delayed 1.5 s) is sent after it with the
#                            revision it returned: the record ends cleared, no "Draft changed on another device"; a 409 carrying
#                            this device's own deviceId is adopted (its revision) and resent only when the stored text is what THIS
#                            tab last sent (sessionStorage lineage) — another tab's text is "Draft changed in another tab" with Use
#                            this tab / Use other tab; two pages of one context typing in turn: a tab says "Draft synced" only for
#                            the text on the record, the other shows that text with the choice (storage event → GET /draft), nothing
#                            lost; a draft over 256 KB says "Draft too long to sync (kept on this device)" once, no PATCH, no retry;
#                            a large paste whose upload answers after a switch to another agent lands in that agent's draft; Quote — a selection in a reply or a prompt bubble
#                            (chatQuoteButton, a button on the .chat root outside the patched nodes, selectionchange) shows
#                            "❝ Quote" above it; a click or Enter on the focused button inserts "> " lines + a blank line at the
#                            caret, nothing sent, saved as the draft; `<img onerror>` in the selection stays inert text; a
#                            selection must lie wholly inside ONE reply text block or ONE prompt bubble (two messages, a tool or
#                            plan card → no button); capped at 4000 chars + "…"; collapsed, outside the conversation → gone; a scroll of
#                            the list or a resize hides it at once and places it again after 250 ms of quiet while the selection
#                            is still held (placement at most once per animation frame); large
#                            paste — over 8000 chars or 120 lines goes to POST …/upload as text/plain: the server takes images
#                            only (415) → the text is inserted at the recorded caret through the input path (saved as the draft),
#                            no error line, and the page stops intercepting large pastes; any other failure inserts it too with a
#                            wrapping line "Pasted N lines as text — could not attach it as a file (<why>)"; with the route stubbed to answer {path} the path is inserted at the caret and
#                            "Pasted N lines as <path> · Undo" puts the text back; a small paste is left to the browser; blocked
#                            with no dialog (sessions poll stubbed) the live line carries one way out (chatBlockAction): Context
#                            full → "Run /compact" (an idleOnly outbox entry like a typed slash command, sent only on the click,
#                            then disabled "on its way"), Login needed → Open Primary, Usage limit / Model unavailable → "Choose
#                            another model" opening the model picker; a codex agent: no /compact (Open Primary), the picker button
#                            disabled with barBlock's reason; Beta's permission card: rows stacked full width with the detail under
#                            the label (m45-card.png); claude gets NOTHING for a digit after clicking the reply text, a digit with a
#                            file-panel button focused, Esc with the agent context menu or the model picker open, Esc with a
#                            selection and Quote up, "2 files to check" typed into the empty composer (all text), a digit while
#                            the IME composes, a lone auto-repeat or modified keydown; a click on the card's header focuses it
#                            and shows the hint, "1" held down (three keydowns) → exactly one key and "Answered: Yes"; the
#                            dialog back → answered by "1" while the fixture shows it again at once (a new showing): focus is out of
#                            the card, the hint hidden, a further "2" reaches nothing; a 409 carrying a different dialog redraws
#                            without the focus (2 and Esc → no POST); a click on the command text or the question gives the card no
#                            focus (Esc / a digit → nothing), focus in it with a selection inside → Esc and digits do nothing;
#                            Shift+Tab from the composer reaches the card → Esc → "ESC" once and "Answered: Cancel")
#   + test/e2e/m40-usage-limit.js (a usage-limit block in the chat view, client half — the sessions poll rewritten in the page
#                            (page.route) to a claude-style block: state blocked "Usage limit", usageLimit, handoffTo, two queued entries → the
#                            head row reads "Send when the limit resets · HH:MM" (local time; "Fri 09:00" for a reset three days out) with Send now
#                            kept, the second "Follows the first queued message"; retry / gaveUp (with the server's stopReason) / holdReason rows; resetsAt null → "Waiting for
#                            the usage limit — reset time unknown"; the live line has one "Continue in …" button per handoffTo entry, a click POSTs
#                            /handoff {to}, every button disabled while it is in flight (stub answers after 1.5 s), a refusal shows "Handoff not
#                            done — …" and the buttons come back; the context menu offers exactly handoffTo; the server half is test-outbox.js 0 + 2g)
#   + test/e2e/m41-restart-reconnect.js (restart under an open page on a PRIVATE tmux (bootWorkspace privateTmux + env.restart({signal,
#                            downMs})): SIGTERM and SIGKILL with 10 s down — "Server unreachable" pill (#server-offline, from the
#                            /api/sessions poll, after TWO failed polls in a row: one failed poll raises nothing, while the M30
#                            Dock badge freezes on the first; a poll answered 5xx reads "Server error (HTTP 500)", 401/403
#                            "Server refused the dashboard (HTTP 401)") and a dimmed deck while down, the quota widget keeps its picture on a network
#                            failure, pill gone once it answers, the terminal keeps its content, one live primary + one shell-tab
#                            WebSocket, keystrokes reach the pane; a collapsed folder group and a toggled folder artifact survive a
#                            reload and a restart (ui state `artFolders`); tabs named by index (`artifact:<i>`) follow their
#                            artifact by value when the array changes under the page (remapArtifactTabs — an unpin from the CLI
#                            while a later artifact is open, live on the next poll and across a load whose array changed while the
#                            page was closed, ui state `artValues`); before, the tab showed the next file over; two dashboard tabs
#                            on one agent: a broadcast carries the value behind each index and the receiver translates it to its
#                            own array (artTabTranslator), so a remap is never applied twice; the folder toggles merge per key
#                            across dashboard tabs (noteArtFolderToggle); a remap that keeps the shown file only relabels the tabs
#                            and restarts the mtime watch — an editor or split pane with unsaved edits is not rebuilt; a tab
#                            another dashboard tab names for a value this page has not polled yet is pending and opens on it when
#                            a poll that STARTED after the message answers (resolvePendingArtTabs(pollSeq) — a poll in flight,
#                            answered before the sender's pin, neither drops nor opens it; proven with a held poll fulfilled with
#                            the server's earlier answer), never on the index it was sent with, and the work area re-renders only
#                            when a pending tab actually opened for the agent shown; in split layout a remap renames each pane's
#                            tab id in place (its × reads it at click time) and removes the pane of an unpinned file unless it
#                            holds unsaved edits (remapSplitPanes) — such a pane (dirty text editor, CSV in edit mode) is
#                            orphaned: data-tab-id "", kept as the same node in orphanSplitPanes and put back after the agent's
#                            split panes by every renderWorkContent, text and CSV edits intact after the next render and the
#                            next poll, gone only by its ×; after a remap an edit on disk still repaints the open file (the
#                            mtime watch and render callback read the tab's key when they run); the add/remove routes' answers go
#                            through the same remap (adoptArtifacts), a folder unpinned here or from outside drops its `dirart:`
#                            toggle live and from the saved ui state; a CSV split pane saves with the file's revision like the
#                            tab (a change on disk → the conflict dialog, nothing overwritten); a cross-tab message that arrives
#                            before the poll and no longer names a dirty pane's tab orphans it like the poll path
#                            (orphanDirtyPanesNotIn); an archived/deleted agent's orphaned panes are released on the next poll
#                            (releaseOrphanPanes) when their text is safe elsewhere — a text editor's unsaved text in its M16
#                            draft; text with nowhere else to go keeps its pane STRANDED (data-stranded, a note in the pane, one
#                            "Unsaved edits kept in a pane" message): a CSV whose text differs from what was last loaded or saved
#                            (container.__csvUnsaved — in edit mode or back in preview, an Edit → Preview → Edit round trip
#                            included) or a text pane whose OWN draft (textarea data-draft-path) persistDraftNow could not store
#                            (over DRAFT_MAX_BYTES, storage full) — an undurable draft of another file strands nothing; a stranded pane survives the polls, shows beside whichever agent is open in a split
#                            layout, and goes by its ×; with a
#                            config that does not parse (GET /api/workspace `configProblem`) the page makes no automatic group
#                            save and raises no dialog on load, shows one "config.json does not parse" banner (#config-problem,
#                            gone once the file parses), and a group the user creates is refused with one alert naming the file)
#   + test/e2e/m46-mobile.js (phone client /m — client/m/{index.html,m.js,m.css,marked.min.js}, standalone: marked served from /m
#                            (every outside request is aborted in the test and must not happen; markdown must really parse), its own
#                            sanitizer over an inert <template> (no script/iframe/style/form, no on*, no javascript:/data: URLs; past
#                            a node/depth budget plain text), no desktop JS/CSS. 412×915 dpr 3 touch: the list (vendor logo — Claude /
#                            OpenAI / a Cursor cube as inline SVG; π / $ as text for Pi and shell —, state, last reply, blocked → done-unread → working → idle, polled every 3 s; orange only for
#                            blocked, done-unread a neutral dot; agents linked by `handoff.peer` are one row: the only unparked
#                            member, else of several unparked the latest dir "in" handoff.at, else every member shows; a blocked or
#                            unread member always has its own row; the row carries that member's logo); the vendor logo also
#                            sits before the name in the top bar (#title) and before the model on the pill (#model); a tap opens /m#<id>: user bubbles, assistant markdown, thinking
#                            hidden, a run of tool calls ONE row "3 tool calls · 1 failed" → rows with the whole argument → a row's
#                            full result (14 px, scrolls; server-cut flagged); the header's sub line only for Working / Needs input /
#                            Done; the app height follows --app-h (visualViewport); follows the tail, "↓ New" pill (44 px) when
#                            scrolled up, Load earlier anchored on the first visible message and gone once a page (an empty one
#                            included) says earlier:false; scrolled up while 1500 items arrive the held window stays ≤ 450 nodes with
#                            the reader's item in place and the pill up; the cut window ends in "Newer messages not loaded · Jump to
#                            latest": reaching it asks for nothing and moves nothing, newer items are not appended while the window is
#                            cut, a tap (like the pill) loads the tail, a failed tail load leaves the window and the row tappable; an
#                            empty conversation, or a complete page of only meta / turn items, "No messages yet" (never acked), readable:false
#                            "Showing an older copy — transcript unreadable" over the held picture; composer (only ↑ sends; a Send
#                            tapped during IME composition is ignored: nothing goes when the IME commits, the text stays; local draft) → pending bubble
#                            kept in localStorage (rows merged by id, written on change) until recorded: a POST answered 502 with an
#                            unreadable body (or none) is "Not sure this was sent — HTTP 502 … Check the conversation", still there
#                            after a reload, never resent, and still "Not sure" whatever the outbox reports short of delivery (a
#                            failed entry included); an unsure row is never settled by the conversation alone, only by the server's
#                            outbox holding it as handed (typed once); a refused send (readable 409 + failed entry) → "Not delivered —
#                            <error>"; both offer only Edit (the text back into the composer, after its text with a blank line) and
#                            Discard (the composer untouched), each removing the row at once whatever its best-effort DELETE answers
#                            (404, aborted); no row action POSTs; a row another tab removed from storage is not written back by this
#                            tab's next save; a queued message whose text is already in the conversation is not taken as delivered (only
#                            handed rows, matched against items recorded after the send, each claimed once); the permission card
#                            (claude-m34.sh) answered by a tap, "Answered · waiting…" bound to the showing (key@at), the answer POST carries that `at`, a stale card's
#                            409 repaints, the folder-trust card shows the folder, its text and both choices; WebFetch (fixture W)
#                            option 3 opens a note field (maxlength 500, the composer hidden, the note kept across polls of the same
#                            showing; another option's field opens empty) and the pane switching to the Bash dialog (D) closes it with nothing posted; with the list
#                            frozen on WebFetch, Send re-checks and the server answers 409 (text on an option with no text field),
#                            nothing typed; a truncated dialog says "Shown incomplete — answer in the terminal" with every
#                            option disabled and only the Cancel (Esc) action enabled, a "Needs input" with no dialog "Answer this in the terminal"; with the box
#                            empty while working Send is ■ (aria-label Stop, no separate button) → /interrupt → one Escape, disabled while in
#                            flight, a 409 shows "Not stopped — <error>"; text in the box makes it Send again; offline banner; codex rollout paints (m38's); a hostile reply renders inert; Back frees
#                            the conversation DOM; "no transcript yet" → "Waiting for …'s first turn"; a new generation with the
#                            same item ids repaints; a conversation answering 500, empty, readable:false or complete:false is never acked (re-checked when the
#                            ack would go), once it shows (complete, readable, non-empty) a 1-s dwell acks that attentionRev; a hung GET /api/sessions times out (8 s, body read included) and
#                            polling goes on; 360×780 has no horizontal overflow; none of chat.js/markdown.js/tool-lines.js/
#                            chat.css/app.js/style.css/xterm requested; an expanded tool row is wider than 200 px and its group
#                            no flex row (the composer's button row is .cbar / .cbtn); a cursor agent's conversation area says
#                            "Cursor's conversation can't be shown here yet — use the terminal"; one bottom sheet (#sheet) for everything below, opened
#                            with a history entry: Back or a backdrop tap closes it and the next Back goes to the list; ⋮ =
#                            exactly Session details (state, folder, goal/next, group, and a line each for background
#                            shells, background agents and queued messages when there are any) / Pin|Unpin (one PATCH {pinned}; pinned
#                            agents sort first with 📌); Files = pinned file artifacts + files.changed as <a href=/api/file?path=…
#                            download>, "No files yet" when none (a shell agent); the context ring (#ctx, amber/red by the
#                            wire's level) opens Usage: the context line + every /api/quota window (claude, codex, sources
#                            with detail, sourceProblems as a line) with a thin bar and "resets HH:MM" / "resets Fri HH:MM",
#                            quota fetched once each time the sheet opens, never when a conversation opens, nothing periodic
#                            (stubbed in the test); a failed fetch shows "Couldn't load usage — <reason>" under the context line,
#                            which stays; the model pill shows
#                            the conversation's model · effort, a claude pick is ONE POST /message {text "/model <alias>" or
#                            "/effort <level>", when "idle", requestId, deviceId} to that agent (typed once into the m33
#                            fixture), "Switching…" until the wire shows it or 20 s; the model sheet is four collapsible vendor groups
#                            — Anthropic, OpenAI, Google, Pi — each header with its logo (claude, codex), one open at a time (tapping
#                            one closes the others, tapping the open one closes it), the agent's vendor open by default (claude →
#                            Anthropic, codex → OpenAI, pi → Pi); Google, and Pi on an agent that is not Pi, are dimmed placeholder
#                            headers (.sh-off) that open nothing; rows are single-line ≥ 44 px with ✓ on the current model and no
#                            description text; Anthropic shows "Fable 5.2", "Opus 5.6", "Sonnet 5.6" and a "More models" row holding
#                            "Haiku 5.5" (expands in place for that opening only; no 1M rows; the current row is named from the
#                            recorded id, and the pill carries no 1M suffix); OpenAI shows the server's order (GET /api/workspace
#                            codexModels: newest Astra, newest Sol, then the rest by priority) — its two first rows + "More models";
#                            the effort row is one segmented row (Low / Med / High / XHigh / Max / Ultra / Persist, 7 fit at 360 px)
#                            with the levels of the selected model only; claude rows only where the desktop barBlock allows, else the
#                            reason; a model of the agent's own vendor is applied at once (claude: ONE POST /message "/model <alias>");
#                            OpenAI on a claude agent (stubbed: gpt-9.9-astra 7 levels, gpt-9.8-sol 5 levels, gpt-9.7-luna "Luna" and
#                            gpt-0.1-testwide under More models; fetched when the sheet opens) — a tap highlights the model and shows
#                            its levels; preselected effort = a codex peer's stored effort for that model, else codexDefaults.effort
#                            when the model has it, else defaultEffort; the highlighted model on open = a stopped peer's model, else
#                            codexDefaults.model (when listed); re-tapping the selected model keeps the effort; the effort is checked
#                            against the model's levels on every draw and again at the button; an older /api/workspace answer never
#                            replaces a newer one (request sequence). Lazy handoff: a cross-vendor group starts with "Switches this
#                            agent to <Codex|Claude> with your next message. A handoff carries the context over and takes a while.";
#                            "Use <model> · <Effort>" (or the "Claude" row on a codex agent, the "Codex" row when the list is empty, ONE
#                            "Codex · <label> · <effort>" row for a running codex peer in handoffPeers) sends NOTHING: it sets the
#                            agent's pending target {to, model?, effort?, label?} in localStorage hadron-m-handoff-<id> and closes the
#                            sheet; while it is set a chip above the composer reads "Next message → Codex · Sol · High" with the
#                            target's logo and a ✕, the pill shows the target ("Sol · High", "Claude") with its logo, and the sheet
#                            opens on the target's group with its model checked and its effort selected; ✕, or a pick in the agent's own
#                            vendor, clears it with no request; it survives a reload with the typed text; dropped once the agent runs
#                            that backend, or the target is no longer in handoffTo / codex's list; Send with a target (or with a handoff
#                            already waiting) = ONE POST /handoff {to, model?, effort?, when "idle", message {text, requestId}} and no /message, no
#                            /interrupt; Send is never disabled because the agent works; a 202 (queued) puts the text in a pending row "Switches to
#                            Codex when Claude finishes this turn" with a ✕ (DELETE /handoff/queued → the texts back in the composer, the target on
#                            the chip) and #send-err reads "Waiting for Claude to finish…"; after 5 min (localStorage hadron-m-test-stop-prompt-ms in
#                            the test) it asks "Claude is still working. Stop it and switch now?" with Stop and switch (ONE POST /interrupt; a
#                            refusal "Not stopped — <error>") and Keep waiting (another wait); handoffQueued.started → "Handing off to Codex…";
#                            handoffQueued.error → the client takes the queue back (DELETE) and shows "Handoff not done — <error>" with the text in
#                            the composer; a 4xx refusal keeps the text and the chip ("Handoff not done — <error>", Send retries); no readable answer
#                            (aborted, 5xx) → up to 3 tries with the same requestId, then "Not sure this was sent" + Try again (same id); once
#                            the source's handoff names the peer the view moves to the peer (Back returns to the source, its chip gone) with the
#                            messages as its pending rows and "Starting Codex…" while its handoff.pending holds; the peer's handoff.error is
#                            #hand-err "Handoff not delivered — <error>" with no buttons; at rest the route answers 200 {peer} and the peer opens
#                            at once; a running
#                            peer's target POSTs {to: "codex"} only; on a codex agent OpenAI shows its current model and "Switch in its
#                            terminal", nothing pickable; Pi on a Pi agent with piControl.connected (stubbed on the wire) lists Pi's
#                            models and its levels, a tap → POST /pi/setting {model} or {thinking}; a Pi model name two providers
#                            share shows the provider (dim), the rest none; the current model behind "More models" (Haiku, a lower
#                            codex / Pi model) is drawn after the first rows, checked, on open; claude's effort marks nothing while the
#                            effort is unknown; the open sheet follows the sessions / conversation polls (modelSheetTick: redrawn only
#                            when backend, state, block, dialog, handoffTo, codex peers, piControl, the conversation's model / effort,
#                            the codex list or the pending target changed; open group, highlight, effort and scroll kept) — a turn
#                            starting disables the claude rows with the note, a codex peer starting to run collapses OpenAI to its one
#                            row; a 10-level model's effort row scrolls sideways at 360 px (.seg.sh-effort overflow-x auto) and every
#                            level can be tapped; Cursor is never offered; a member with handoff.dir "in" opens with "Continued from
#                            <Claude|Codex|Cursor>"
#                            (#from, the source's logo) above its conversation, a tap opens the source, Back returns; the member's handoff.error is a
#                            one-line notice directly above the composer "Handoff not delivered — <error>" (#hand-err in the
#                            dock, in the viewport over a long transcript, gone once the error is); "+" attaches files (input multiple): each uploads at once to /upload (png/jpeg/gif/webp
#                            with their type, else octet-stream + X-Upload-Ext), a greyed pulsing chip until done, Send disabled
#                            while any is in flight, chips belong to the agent they were picked for (in memory only; an upload
#                            finishing while another agent is open shows nothing there), Send appends the paths one per line;
#                            an image over 12 MB is "Too large (N MB, limit 12 MB)" and never uploaded, a refused type shows the
#                            server's 415 text; a failed chip keeps its reason and holds Send (text typed too) until × removes it,
#                            no retry; an upload with no answer for 60 s is failed "No answer from the server" with its request
#                            aborted, also when the headers came and the body stalled (the page's setTimeout(…, 60000) shortened in
#                            the test); m46-{list,conversation,permission,composer,sheets,360}.png, sheet-anthropic.png and sheet-openai.png at 360×780;
#                            with M46_SHEET3=<dir> also sheet3-{anthropic,openai,pending}.png at 412×915)
```

`npm run test:e2e` runs `test/e2e/run-all.js`, which executes every `m*.js`
module regardless of individual failures and exits non-zero only on an
*unexpected* failure (a module in its `XFAIL` set — empty today — still runs and
prints, but does not gate; a stale xfail hides regressions, so an entry goes the
moment its cause is fixed). The harness runs each module's Hadron on a private
tmux server (`<ws>/tmux.sock`); a module drives its panes through `env.tmux(args)`
(= `tmux -S <sock>`), and `stop()` kills the server, then that tmux server, then
removes the workspace (process exit and signals do the same). The server and CLI
env carry no inherited HADRON_*. Only M10 boots with `bootWorkspace({ tmuxClipboard:
true })`: its tmux server is started first with `exit-empty off` (so the server
option outlives the empty server until Hadron's first session) and `set-clipboard on`.
tmux forwards a pane's OSC 52 to the attached client only with `on`; at the default
`external` it is dropped inside tmux. M10 therefore proves the pane → browser
clipboard bridge only on a tmux server set to `on`. Prod's shared tmux server runs
`set-clipboard external`, so on prod as deployed a pane's OSC 52 does not reach the
browser (whether Hadron sets the option is an open choice in ROADMAP.md). The runner
uses the unit runner's run dir and both leak checks (shared-server sessions whose
path is under the run dir, tmux processes left on its sockets), XFAIL or not.

Kept out of `npm test` so the core suite stays fast and dependency-free
(Playwright pulls a ~300MB browser). Screenshots land in `test/e2e/screenshots/`
(gitignored). Each `test/e2e/m*.js` is a plain node script using `test/e2e/harness.js`
(`bootWorkspace()` → throwaway workspace + server on a free port).

**Testing convention — two axes:**
- **Modules** (a user-journey slice, one file each): M1 onboarding, M2 agent
  lifecycle, M3 agent management (CLI/skill mechanics), M4 artifacts (editor
  tmux lifecycle). Add modules as files; don't build a framework around them.
- **Technique** (chosen per check, cheapest that proves the truth): *script*
  (curl/CLI/API/state) for anything checkable without rendering; *browser*
  (Playwright + screenshot) for UI-only truths — terminal actually renders,
  menus open, artifacts paint.

Start each module light (golden path) and **grow coverage when a real bug
exposes a gap** — e.g. M2's terminal round-trip exists because a host-allowlist
bug shipped past every non-browser test. **Always run all modules** (they're
fast); the split is for authoring + locating failures, not selective runs.

**Before a major version release**, review which modules need new coverage for
what changed, and run `npm test` + `npm run test:e2e`.

## Development workflow

1. Read `ROADMAP.md` for the current roadmap
2. Implement and test (run the server, open in browser)
3. Update `ROADMAP.md` if completing roadmap items

## Deploying to prod (standard flow)

Risky changes (server-side, state detection, editor/save paths) go through
staging first:

1. Branch in the staging worktree (`/home/ubuntu/hadron-staging`, own systemd
   unit `hadron-staging` on :3001, workspace `/home/ubuntu/staging-ws` with
   canary agents) — `sudo systemctl restart hadron-staging` to pick up server
   changes.
2. `npm test` + `npm run test:e2e` in the worktree. A green run means every
   module passed. Any `FAIL` gates the branch.
3. `scripts/predeploy-check.sh` — live-fire proof on staging that a service
   restart does NOT interrupt running agents (claude PIDs survive, a
   mid-response canary keeps working, no auto-resume fires), plus prod-unit
   config sanity (KillMode=process, boot-enabled). Do not restart prod if it
   fails.
4. With predeploy-check passed: merge → main, `git push`, then
   `sudo systemctl restart hadron`. No waiting for prod agents to go idle — step 3
   is the proof that a restart leaves a working agent alone. A failed
   predeploy-check still means no restart. The restart is confirmed by Yuda each
   time; run it as a command of its own (not chained with others) so that is one
   confirmation.

### tmux safety (learned the hard way, 2026-09-05)

- **Never run `tmux kill-server` from inside a pane.** Hadron only ever issues
  targeted `kill-session`; `server/tmux.js` refuses `kill-server` outright.
- **`TMUX_TMPDIR` is not isolation.** When `$TMUX` is set (any Hadron agent,
  any tmux pane), tmux resolves the socket from `$TMUX` and ignores
  `TMUX_TMPDIR` — an "isolated" `new-session` / `kill-server` lands on the
  production server (this took out every agent once). A sandbox tmux is
  `tmux -S <socket>` (immune to inherited env); a test Hadron server gets
  `HADRON_TMUX_SOCKET=<socket>` and `TMUX` unset in its env — in the suites and
  the e2e harness that is `privateTmux()` (test/unit/private-tmux.js), checked
  statically by test-tmux-isolation.js and at run time by both runners.
- **Boot generation** (`server/resume.js` `readBootId`): auto-resume fires at
  most once per agent per *machine* boot (Linux `/proc/sys/kernel/random/boot_id`,
  macOS `kern.boottime`); `HADRON_BOOT_ID` overrides it for tests only.
