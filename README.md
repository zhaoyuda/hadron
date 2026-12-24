<p align="center">
  <img src="assets/logo.svg" width="88" height="88" alt="Hadron logo" />
</p>
<h1 align="center">Hadron</h1>
<p align="center"><em>Parallel Claude Code agents, one dashboard.</em></p>

<p align="center">
  <img src="assets/screenshot.png" width="820" alt="Hadron dashboard" />
</p>

A web-based workspace for managing multiple AI coding agents in parallel. If you run several Claude Code (or similar) agents at once, Hadron gives you a single dashboard to see what they're all doing — each with its own terminal, file artifacts, notes, and automatic state tracking.

## Why Hadron?

Running multiple AI agents across different projects gets chaotic fast. You end up with a dozen terminal tabs, no idea which agent is thinking vs. blocked vs. done, and no way to see their output files side by side.

Hadron solves this by giving each agent a card on a shared deck. At a glance you can see: who's working, who's stuck waiting for input, who just finished, and what files they've produced. Click any card to jump into its full terminal — it's a real tmux session, not a sandbox.

## Key Features

- **Multi-agent dashboard** — See all agents at a glance, organized into groups. Automatic state detection shows who's working, idle, blocked, or done.
- **Triage ("needs me")** — State and attention are separate bits, like a mailbox: every time an agent enters *done* or *blocked* its card lights up and stays lit until you have actually looked at it (its terminal on screen in a focused window for a second, or a keystroke into its pane). Looking never edits the state — a done agent still reads "done", just quietly. Answering counts as looking too: the moment an agent starts a new turn, whatever it was waiting on is acked, whether you replied from the dashboard, the pane, or somewhere Hadron cannot see (claude's remote / phone app). The topbar counts how many need you, Alt+N jumps to the next one, and View → "Only Agents That Need Me" folds the rest away. An agent that finishes another round while you are elsewhere lights up again. A raise you never answered ages out after the View → Fold Stale After window (3 days by default, Never = never): the card stops counting, folds like any quiet card, and its tooltip reads "last needed you Nd" — looking at it still acks it.
- **Stale fold** — With dozens of agents most cards are history. Each card carries three timestamps (last transcript activity, waiting for you since, you last looked or answered — hover for all three; the line shows the one that matters now). An agent untouched for longer than View → "Fold Stale After" (default 3 days) folds into its group's **stale row** — a "▸ N stale" line at the bottom of the group that opens in place (dimmed cards under the live ones, remembered per group; View → "Show Stale Agents" opens every row); a working, pinned, needs-me or active agent never folds, and an agent with no timestamps at all (a plain shell agent has none) stays visible rather than guessed stale. Park one by hand (card context menu, or `hadron park <name>`) to fold it regardless of age. Folding moves the card and nothing else: tmux and claude keep running, nothing is archived, and the moment a folded agent needs you it comes back out lit.
- **Pinned / Changed / Core** — A claude agent's file panel has three sections: what you chose on top, what the transcript says below it, collapsed until opened. **Changed** (`CHANGED · 3`): the files the session wrote — every Edit/Write in claude's own transcript, subagents included, newest write first, path relative to the agent's cwd, write count and age on the right; attribution is per session, so two agents working in one directory each see their own edits, and a file both of them wrote says `also <agent>`. **Core**: the files the session keeps returning to, ranked by heat (a write counts as three reads), reads included, ten rows, inside the workspace only (a scratch script under /tmp is listed in Changed, never Core); hover a row to 📌 pin it (it becomes a file artifact under Pinned and leaves Core) or × hide it (persisted). **Pinned**: the artifacts — files, folders and URLs pinned by you (`+ pin a file`) or by the agent (`hadron artifacts pin`, `add` is an alias). A pinned folder is one group: a file pinned inside it is drawn there (open: a 📌 row; collapsed: a `2📌` badge on the header), never as a second folder; two folders with one name are told apart by their parents (`retro — A`, `retro — B`, a colliding label by its basename, the full path in the tooltip). `hadron artifacts pin` notes the overlap (`already inside pinned folder retros/`, `2 pinned files are inside retros/ and will show in it`); the response carries `coveredBy` / `covers`. Records from before canonical storage are rewritten and de-duplicated once at boot (one log line per changed agent). Rows in Changed and Core open the file as a tab without pinning; each header toggles, and the toggle survives the refresh. Long transcripts are read in the background after a restart (the count shows `…` until done, `+` when a record was too large to read or the 500-file cap evicted entries). The lists ride `/api/sessions` for token holders only; `GET /api/sessions/:id/files` has every touched file. Only the dismiss list and pins reach the agent's record.
- **Changes view** — `⎇ Changes` in the file panel opens a tab with git's picture of the agent's working directory: the branch, one row per changed file (status letter, repo-relative path, `+added −deleted` against HEAD, a ● for files this session's transcript wrote), and a click shows the file's unified diff under the list. It polls every few seconds while open, so an agent's edits show up as it makes them; the selected file survives the refresh. Git is enrichment and the transcript is attribution: two agents in one repository see the same rows, but only their own ● dots. Read-only by design — no staging, no commit, no branch switching; the terminal is for that. `GET /api/sessions/:id/changes` and `…/changes/diff?path=` (token required; a diff is served only for a path in the current change set).
- **Context badge** — A card whose agent has a known context level shows how full its window is (`64%` next to the name; amber within 40k tokens of auto-compact, red within 10k — 70% / 85% on a 200k window, 94% / 97% on 1M). The number is claude's own: the footer line it prints near the limit ("N% context used") while the pane shows it, otherwise the last usage in its transcript against the window claude assumes for the model (1M for `[1m]` models, 200k otherwise — if you have set `CLAUDE_CODE_DISABLE_1M_CONTEXT`, that agent reads low until claude's own footer appears). Hover for tokens, window and which source. Nothing is persisted; a shell agent, or a claude that has not written its first turn yet, has no badge.
- **Quota widget** — The top bar shows how much of each subscription window is used, behind the vendor's logo (the Claude sparkle, the OpenAI knot): `5h 68% · 7d 40%` (amber from 50%, red from 80%). A window's number appears once 30% of it is used — a fresh week is not information; a vendor whose windows are all quieter than that keeps a dimmed logo, and hovering always lists every window with reset countdowns and receipt age. View → Show Quota switches to Always or 50%. Both numbers are the vendors' own, read without any API call: Codex from the `rate_limits` block its newest rollout logs under `~/.codex/sessions/`; Claude from the JSON it pipes into its statusline on every turn — that one needs `hadron quota --install`, which puts `hadron quota-sink` in front of your existing statusLine in `~/.claude/settings.json` (explicit, idempotent, backed up, `--uninstall` reverts; the sink passes claude's JSON through unchanged and keeps only the five_hour/seven_day percentages in `~/.claude/hadron-quota.json` — never the session id). API-key sessions carry no rate limits, so the Claude half stays hidden for them. Run the install from the checkout that runs your server (the path goes into settings.json machine-wide; a sink pointing at a removed worktree breaks the statusline — `hadron doctor` turns yellow and `hadron quota --install` from the right checkout repoints it). `hadron quota` prints the same picture in the terminal; `hadron doctor` says whether the sink is installed and how old the last receipt is.
- **Quota sources** — Anything else that meters you (an API-key proxy, LiteLLM, a team budget) can join the widget: any script writes `~/.claude/hadron-quota.d/<name>.json` (next to `hadron-quota.json`; `CLAUDE_CONFIG_DIR` relocates both) and it shows beside Claude and Codex under its own label behind a neutral gauge mark, with the same thresholds, colours, 30% rule and reset countdowns. The contract: `{ "at": "2026-10-06T08:00:00Z", "label": "LiteLLM", "windows": [{ "label": "1mo", "usedPct": 9, "resetsAt": 1762387200 }] }` — `at` is when the receipt was written (any timestamp `Date.parse` accepts — write ISO-8601 with a zone; it is the age in the tooltip), `label` 1-32 printable characters, 1-8 windows each with a distinct `label` (1-16 characters), `usedPct` 0-100, and `resetsAt` as epoch seconds or null (a window whose reset has passed is dropped; a receipt with none left is simply not shown). Two optional fields per window: `detail` (1-80 printable characters — what the number means, say `"$6.10 of $50"`; shown in the tooltip and by `hadron quota`, never in the bar) and `level` (`"ok"`, `"warn"` or `"bad"`, lower-case — the writer's own verdict: it replaces the 50/80 colours for that window, and `warn`/`bad` draw the number even under the Show Quota threshold, so an exhausted daily budget at 12% is red in the bar). An out-of-contract `detail` or `level` is ignored for that field only (an empty `detail` is simply absent) — the window and the file stay, `hadron doctor`'s green row and `hadron quota` name the window and the field (even after that window has reset), the server log warns once. Unknown keys at either level are ignored silently, so a writer may keep its own (a `budget` block) in the same file. A file is otherwise read whole or not at all: any required field out of contract, invalid JSON, a name that is not letters/digits/`_.-`, more than 64 KB, or an `at` older than 24 hours (the writer stopped — the number is not current) skips the file, and `hadron doctor` has a yellow row naming the file and the reason; `hadron quota` lists each source and each skipped file. A skipped file never leaves the bar: a stale receipt stays under its label as `LiteLLM ⚠ stale 21d` in its last receipt's worst colour (red if a window was `bad` or over 80%, else amber), its last windows in the tooltip and in `hadron quota`; any other skipped file shows as `<name> ⚠` with the reason in the tooltip. Hadron never writes these files; delete the file to drop the source. Write the file atomically (temp + rename) — a half-written file is a yellow row until the next write. The widget reads the server's `CLAUDE_CONFIG_DIR`; `hadron quota` and `hadron doctor` read the shell's — point both at the same directory.
- **Real terminals** — Each agent runs in its own tmux session, rendered via xterm.js. Full terminal emulation, not a log viewer.
- **Artifact panel** — Attach files to any agent: Markdown (rendered), Python (syntax-highlighted, editable via vim), CSV (table view), SQL, Jupyter notebooks, and Marimo notebooks.
- **Live artifacts** — File artifacts auto-reload when changed on disk. Marimo notebooks support `--watch`, and notebook state survives agent switches.
- **Kernel config** — Configure which Python environment runs marimo/Jupyter per workspace, via the `/hadron-notebook-kernel` skill.
- **Notifications** — Sound + banner alerts when agents change state. Configurable: sound+banner, banner only, or off (View > Notifications). **System Notifications** (same submenu) adds OS-level notifications while the tab is hidden or the window unfocused — click one to jump to the agent. Needs HTTPS or localhost (see [HTTPS on a tailnet](#https-on-a-tailnet-system-notifications)).
- **Agent lifecycle** — Create, archive, restore, and permanently delete agents from the menu. Agents persist as JSON files — no database needed.
- **Groups & organization** — Organize agents into named groups (e.g., "DevOps", "Workers"). Drag to reorder. Lock groups to prevent ad-hoc additions.
- **Shell tabs** — Each agent can have multiple shell tabs (Alt+T) for parallel terminal work within one agent.
- **Keyboard-driven** — Switch agents (Alt+1-9), navigate (Alt+H/L), manage tabs (Alt+J/K), reload artifacts (Ctrl+Shift+R).
- **Remote-friendly** — Works great over SSH tunnels. Run on a cloud server, tunnel port 3000, use from anywhere.
- **Theme system** — Default dark theme + Age of Exploration (大航海時代) theme with pixel art crew sprites and RPG-style status dialogs.

## Quick Start

Hadron is AI-native: the only thing you install by hand is [Claude Code](https://claude.com/claude-code). It sets up the rest.

```bash
git clone https://github.com/zhaoyuda/hadron.git && cd hadron
claude            # then type:  /hadron-setup
```

The `/hadron-setup` skill checks your prerequisites, installs anything missing for your OS, scaffolds a workspace, starts the server, and opens the dashboard with a sample agent card ready to start.

**Mental model:** one server process watches one *workspace* directory (where `.hadron/` config lives). Each *agent* is a named tmux session with its own terminal, attached files (*artifacts*), and notes. The browser dashboard and the `hadron` CLI both talk to the server's HTTP API — the CLI is just a thin, authenticated client you (or an agent) can script.

**Manual install** (if you'd rather not let the agent run package managers):

```bash
# macOS:        brew install node tmux
# Debian/Ubuntu: sudo apt-get install -y nodejs npm tmux
npm install
npm link                                 # put the `hadron` CLI on PATH
hadron skills sync                       # symlink operation skills into ~/.claude/skills/ so agents in any repo can use them
npm run setup:check                      # verify node>=18, tmux>=3, port free
node scripts/setup-workspace.js ~/work   # scaffold workspace config + sample agent
node server/index.js ~/work              # start server, then open http://localhost:3000
```

## Requirements

- **Node.js** >= 18
- **tmux** >= 3.0
- macOS or Linux (uses `node-pty` for terminal emulation)
- **Claude Code** (recommended for setup and as the AI agent running inside Hadron)

### Optional

- **vim** for text file editing (Ctrl+Shift+V / Cmd+Shift+V)
- **Python 3** + **Jupyter** for live notebook editing
- **Marimo** for reactive notebook rendering
- **uv** for fast Python environment creation (used by `/hadron-notebook-kernel` skill)

## How It Works

### Workspace

The server takes a workspace directory as its argument (defaults to `process.cwd()`). All configuration lives in `<workspace>/.hadron/`:

```
~/work/.hadron/
  config.json       # Workspace name, group order, group attributes, kernel config
  agents/
    agent-name.json  # Per-agent config: group, artifacts, state, notes
  server.log        # the server's console, mirrored (0600, 2 MB, one rotation to server.log.1)
```

Records are written atomically (temp file + rename), so a crash mid-write never
leaves a half-written or empty file. If a record is unreadable at boot anyway,
the server moves it aside as `agents/<id>.json.corrupt-<stamp>`, writes a
placeholder (name = id, nothing else known) and keeps the agent — and its tmux
session — listed, marked ⚠ on the card, in `hadron ls` and in `hadron doctor`.
The name/task/artifacts/notes are lost; copy them back from the quarantined
file and delete it when you are done.

Each agent gets a tmux session named `hadron-<workspace>-<agent-id>`. Shell tabs are sub-sessions named `hadron-<workspace>-<agent-id>-sh<N>`.

You can also set the workspace via environment variable:

```bash
HADRON_WORKSPACE=~/work node server/index.js
```

Priority: CLI argument > `HADRON_WORKSPACE` > `process.cwd()`

### The `hadron` CLI

Agents (and humans) script the server through the `hadron` CLI (`npm link` puts it on PATH). It reads the token + port from the nearest `.hadron/` walking up from cwd:

```bash
hadron ls                                # list all agents
hadron ls --all                          # every running Hadron server of this user, across workspaces
hadron whoami                            # show the current agent (resolved by the server)
hadron spawn <name> --task "..." --start # create + launch an agent
hadron message <id> "text"               # deliver a prompt to a running agent — reliable for
                                         #   multiline/special chars (tmux buffer paste);
                                         #   pipe stdin with `-`; --no-enter to skip submit
hadron send <id> "keys"                  # low-level: type raw keys into a pane
hadron park [name|id] | unpark           # fold an agent into its group's stale row (it keeps
                                         #   running; never archives) / bring it back
hadron artifacts pin <path...>           # pin files to the current agent's panel (alias: add)
hadron artifacts unpin <path...>         # remove them by the path that pinned them, or the
                                         #   absolute path `ls` prints (alias: rm; a deleted file
                                         #   still unpins; a relative path naming two pins → 409)
hadron artifacts ls|pin|unpin --agent <name|id>
                                         # another agent's panel from outside its pane
hadron notes [show|set|append]           # per-agent durable notes
hadron checkpoint [show|clear]           # the agent's own handoff: --goal / --next / --blocked
                                         #   [-- output files…]; shown on the card while idle/done
                                         #   (--install-hook wires claude's SessionStart hook, see below)
hadron version                           # is the server running the code in this tree?
                                         #   commit/dirty/managedBy for both; exit 1 if the
                                         #   server is stale or a tree is dirty (scriptable)
hadron doctor                            # "if this machine reboots now, what comes back?" —
                                         #   server provenance + managedBy, and per-agent resume
                                         #   health (pane state, checkpoint durability, session id,
                                         #   PATH resolves claude); exit 1 on any red (scriptable)
hadron quota [--json|--install|--uninstall]
                                         # Claude 5h/7d + Codex usage windows; --install wires
                                         #   `hadron quota-sink` into claude's statusLine so the
                                         #   dashboard widget gets claude's numbers (reversible)
hadron orphans [ls --json]               # tmux sessions named like this workspace's agents that no
                                         #   record claims (found at boot; also appended to `hadron ls`)
hadron orphans adopt|kill <tmux|id>      # bring one back as an agent / kill it; --all for every one.
                                         #   The list is re-checked first: a session a live agent now
                                         #   owns is refused (409), a vanished one drops out
hadron adopt <name|id> --session-id <uuid> [--force]
                                         # hand Hadron a claude session id it could not learn itself
                                         #   (hand-attached agent, shared cwd where scraping is refused);
                                         #   verified against ~/.claude/projects unless --force; the
                                         #   agent then resumes as "manual" and is never re-scraped
```

`GET /api/health` reports the same provenance (`version`, `commit`, `dirty`,
`repoRoot`, `startedAt`, `pid`, `node`, `platform`, `managedBy`) alongside the
live pty/session counts — captured once at boot, so it describes the tree the
process was started from. `bootIdSource` says where the auto-resume boot
generation came from (`linux-boot_id`, `darwin-kern.boottime`, `env`, or
`process-random` — the last means "one resume attempt per machine boot" has
degraded to per-server-start, and the server log says so).

Server env knobs (tests and unusual hosts only): `HADRON_TMUX_SOCKET` runs every
tmux call against an explicit socket (`tmux -S`), `HADRON_BOOT_ID` overrides the
boot generation, `HADRON_RESUME_READY_POLLS` bounds the 2 s polls spent waiting
for a resumed TUI (default 30).

### State Detection

Hadron automatically detects what each agent is doing by polling its tmux pane:

| State | How it's detected |
|---|---|
| **idle** | Shell prompt (`❯`) visible, no activity |
| **working** | Claude process running + thinking/streaming indicators, tool execution, background agents |
| **blocked** | Permission dialog waiting for input (`Needs input`), or an API error named by what you have to do: `Login needed` (credentials — /login, expired token, bad key, 401/403), `Usage limit` (credits, spend caps, rate limit 429), `Model unavailable` (the configured model), `Context full` (the window is full — claude refused the turn itself, `/compact` or `/clear`), plain `API error` (overloaded, 5xx, timeouts). Claude retries the transient ones and 429s on its own; the reason tells you whether waiting can help |
| **done** | Claude process exited after a working session |

State detection targets each agent's tmux *session name* (never a cached pane id, so a recycled `%N` can't alias another agent; `base-index` doesn't matter), filters autocomplete suggestions, and ignores non-blocking surveys. Process-level signals are used as a fallback when terminal output formats change.

Cost: one `tmux list-panes -a` per second reads the foreground command, alt-screen flag and cwd of **every** agent at once (two processes per tick, not per agent), then each pane is `capture-pane`d. A quiet pane (content unchanged for 3 captures, state not `working`) is captured only every 5th tick, and snaps back to full rate the moment its command changes, its content changes, or input arrives (`hadron message`/`send`, terminal keystrokes, a manual state change). With mostly idle agents the steady state is about 2 + N/5 tmux processes per second instead of 3N — this matters on macOS, where every spawn is an endpoint-security policy evaluation.

### Live Artifacts

File-based artifacts (`.py`, `.sql`, `.md`, `.csv`, etc.) are monitored for changes via mtime polling. When a file is modified on disk — by another agent, vim, or any editor — the artifact view auto-reloads within 3 seconds, keeping your scroll position (at the bottom of a file the agent is still writing, it follows the tail).

Marimo notebooks run with `--watch`, so cell edits on disk are picked up by the running marimo server automatically.

Iframe-based artifacts (live marimo/Jupyter) persist their state when you switch between agents — they're moved to an offscreen pool instead of being destroyed.

### Kernel Config

Notebook artifacts (marimo, Jupyter) run against a per-workspace Python environment, configured in `.hadron/config.json`. Use the `/hadron-notebook-kernel` skill to detect, create (via `uv` or `python3 -m venv`), and switch environments — the **Kernel** menu in the menubar shows the current one.

### Supported Artifacts

Artifacts are files linked to an agent, rendered in the right-side panel based on extension:

| Extension | Renderer |
|---|---|
| `.md`, `.markdown` | Markdown preview (toggle raw/preview with Cmd+Shift+V) |
| `.py` | Syntax-highlighted Python; editable via vim |
| `.py` (marimo) | Marimo reactive notebook (live editor with `--watch`) |
| `.csv` | Table view with headers |
| `.sql` | Syntax-highlighted SQL |
| `.ipynb` | Jupyter notebook viewer (cells + outputs, live editor) |
| `.html` | Rendered in sandboxed iframe |
| `.png`, `.jpg`, `.gif`, `.webp`, `.bmp`, `.avif`, `.ico` | Picture, fit to the pane (click for full size), read-only; repaints when the file changes (tab and split pane). `.svg` stays in the editor |
| Other | Vim editor with syntax highlighting |

> Full configuration reference (config.json fields, agent JSON schema, path resolution, multi-project setup) → [docs/CONFIGURATION.md](docs/CONFIGURATION.md)

## Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| Alt+1-9 (Option+1-9) | Switch to agent by position |
| Alt+H / Alt+L | Previous / next agent |
| Alt+N | Next agent that needs me (unseen done / blocked) |
| Alt+T | New shell tab |
| Alt+J / Alt+K | Previous / next shell tab |
| Cmd+Shift+V | Toggle markdown preview |
| Ctrl+Shift+R | Reload current artifact |

## Claude Code Skills

Hadron includes Claude Code skills that agents can invoke:

| Skill | Description |
|---|---|
| `/hadron-setup` | First-run setup — verify prerequisites, scaffold a workspace, start the server |
| `/hadron-whoami` | Detect agent identity, load config, understand role in the workspace |
| `/hadron-spawn` | Turn intent into a briefed, auto-started agent |
| `/hadron-artifacts` | Attach output files to this agent so they show in the dashboard |
| `/hadron-notebook-kernel` | Configure Python environment for marimo/Jupyter (detect, create, switch envs) |
| `/hadron-checkpoint` | Write a handoff (goal / next step / blocker / outputs) so the card says where you stopped |

Skills live in this repo, but Claude Code only discovers skills user-globally or up to the current repo's root — so agents in *other* repos can't see them until they're linked into `~/.claude/skills/`. `hadron skills sync` does that (the server also self-heals on startup, additively linking any missing skills — it never touches your own skills). Links are **symlinks, not copies**, so skill updates flow through automatically on `git pull`. `/hadron-setup` is the exception: it's the bootstrap, run from the repo and never linked. If you have multiple Hadron checkouts, the first one to create a link wins; others leave it alone and `hadron skills status` reports it as a conflict.

```bash
hadron skills install     # symlink operation skills into ~/.claude/skills/ (additive)
hadron skills sync        # like install, but also prune our own dead links
hadron skills status      # show link state per skill (linked / not installed / conflict)
hadron skills uninstall   # remove our links
```

## Deploying Remotely

The server binds `127.0.0.1` by default, so the simplest remote setup is an SSH tunnel — no need to expose the port:

```bash
# On the remote server
cd /path/to/hadron
npm install
node server/index.js ~/work &

# From your local machine — forwards your localhost:3000 to the server's
ssh -L 3000:localhost:3000 user@server
open http://localhost:3000
```

To reach it directly over Tailscale/LAN instead of a tunnel, bind to all interfaces with `HADRON_HOST`:

```bash
HADRON_HOST=0.0.0.0 node server/index.js ~/work &
open http://<tailscale-ip>:3000
```

The auto-generated token (`.hadron/token`) still gates the API, but only expose the port on a trusted network (e.g. Tailscale), never the public internet.

**Auth model.** Every request, static files included, must carry a `Host` on the allowlist (loopback names, the machine's own addresses when bound to all interfaces, and `HADRON_ALLOWED_HOSTS`); any other host gets 403 "host not allowed". Every `/api` route needs the token except `GET /api/health` and `GET /api/sessions`, whose token-less form lists only id, name, group, state, tmuxSession, pinned, parked and the context badge {pct, source, level} — task, notes, checkpoint, cwd, artifacts and everything else need the token. The page gets the token injected into `index.html` for its own fetches. `GET /` also sets an HttpOnly, SameSite=Strict cookie `hadron_token_<port>` (Max-Age 7 days, Secure behind an https proxy) that authenticates the reads a page cannot add a header to — `<img>`, iframes, file links opened in a new tab, the notebook proxies. The cookie holds a value derived from the token (HMAC-SHA256 over a nonce drawn at server start), never the token: it changes on every restart, it is refused wherever the token is asked for (header, Bearer, `?token=`, the terminal WebSocket), and any request carrying the real token gets the current cookie back when its own is missing or stale. The cookie counts for GET/HEAD only, and only when `Sec-Fetch-Site` is absent, `same-origin` or `none`; anything that changes state needs the `x-hadron-token` header, `Authorization: Bearer <token>` or `?token=`. The one exception is the notebook proxies, whose frontends POST and open WebSockets from inside their iframe with only the cookie: there a non-GET with the cookie passes when its `Origin` names this very host and `Sec-Fetch-Site` is absent or `same-origin`. From a shell: `curl -H "x-hadron-token: $(cat .hadron/token)" localhost:3000/api/file?path=…` (the `hadron` CLI does this for you). Agent-written HTML and SVG served by `/api/file` carry `Content-Security-Policy: sandbox …` without `allow-same-origin`, so their scripts run in an opaque origin and cannot reach Hadron's API; the HTML artifact iframe has the same sandbox. The notebook proxies forward only to ports of marimo/jupyter servers Hadron started (a port is refused once its process exits), and strip the token cookie and headers before the request leaves. Hadron's pages and the HTML it serves carry `Content-Security-Policy: frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`, so no other site can frame them. A URL artifact must be an absolute http(s) URL that is not Hadron's own address (pin the file instead); the panel frames a same-origin URL without `allow-same-origin`. `POST /api/file` refuses a file with more than one hard link (409 — its other names may be anywhere; edit it in the terminal), and answers 409 when the file's folder resolves somewhere else after the write.

**File jail.** `/api/file` (GET, HEAD, POST), annotations and the notebook launchers act on a path only by its real path (symlinks and `..` resolved). **Writes** happen inside the workspace and inside the *recorded* folder of an agent on record (`spawnCwd` on its record: the folder it was spawned in, written only where an operator-chosen folder is validated — at spawn and for a handoff's peer — and never by the state detector, so a pane that `cd`s elsewhere and a restart change nothing; the pane's live folder is not it) when that folder is outside the workspace and is not `/`, your home folder or one of its ancestors, or a system folder (`/proc`, `/sys`, `/dev`, `/etc`, `/run`, `/boot`, `/root`); `hadron doctor` names an agent whose recorded folder grants nothing as information. A record from before `spawnCwd` existed takes its saved folder as its recorded folder once, at the first boot (or restore, or orphan adopt) under this version, when that folder exists and could grant (the rules just named); the server logs one line per agent, "[file] <id>: <folder> taken as its recorded folder", and saves the field. A record whose saved folder fails those rules gets the workspace. An orphan tmux session adopted with no record grants nothing outside the workspace. A `spawnCwd` that is not an absolute path without control characters grants nothing. Never written, wherever it is: a path with a `.git` component (any depth, any case — git runs commands its config names), agent and tool configuration that runs commands — `.claude/settings.json`, `.claude/settings.local.json`, anything under `.claude/hooks/`, `.claude.json` and `.mcp.json` at any level, `.cursor/mcp.json`, `.codex/config.toml`, and in your home folder `~/.gitconfig` and anything under `~/.config/git/` (they run in every agent or every git call), the shell startup files directly in your home folder (`.bashrc`, `.bash_profile`, `.profile`, `.zshrc`, `.zshenv`, `.zprofile`, `.config/fish/config.fish`), anything under a `.hadron` folder, and a file with more than one hard link. Files that also run code later stay writable, and that is the documented line — editing the workspace is the product: source files, `.env`, `.envrc`, `package.json`, `Makefile`, `.vscode/tasks.json`, `.claude/commands/`, skills, `.husky/`, `.gitattributes` and `.gitmodules` (Hadron's own git calls ignore the last two's drivers and submodules). Any other file outside those folders opens read-only in the panel with a line saying why ("… is outside the workspace — read-only here; edit it in the terminal"). **Reads** are allowed (a) inside the workspace and inside an agent's recorded folder as above; and outside them, only when the real path is in an *allowed outside root*, for (b) the live folder of an agent on record (active or parked; `/`, your home folder or one of its ancestors grants nothing), (c) a file pinned to an agent on record, or (d) a file an agent's transcript shows it wrote, matched on its canonical path (the panel's Changed rows). The allowed outside roots are the temp folder (`/tmp` and `os.tmpdir()`, real paths); your home folder, where no component below it starts with a dot (`~/work/other/x.md` and `~/Desktop/shot.png` qualify; `~/.config/…`, `~/.claude/…`, `~/.bashrc` and `~/x/.env` do not) — the *home rule*, off with `HADRON_PIN_HOME=0` and off when `HOME` is empty, relative or `/`; and every folder listed in `HADRON_PIN_ROOTS` (colon-separated absolute paths, real-pathed at boot). An entry that is relative, missing, `/`, your home folder or above it, or in a system folder is ignored with one warning in the log and a yellow `hadron doctor` row; `hadron doctor` shows the home rule in force as information. On a machine that keeps secrets in odd places, the durable setup is `HADRON_PIN_HOME=0` with `HADRON_PIN_ROOTS` naming the folders the panel may open, and nothing else from home. `/proc`, `/sys`, `/dev`, `/etc`, `/run`, `/var/run`, `/boot` and `/root` are never served. Inside the workspace, dot-folders are readable, except `.hadron/` (agent records, logs, tokens): the file API serves only the pasted images under `.hadron/uploads/`, and a hard link elsewhere to a file in `.hadron/` or `.hadron/<folder>/` (uploads aside) is refused like the file itself. A pin that this rule would not let be read is refused with 400 and the reason, on every write path (POST, PATCH, the seed at session create), and so is a name with a control character (C0, DEL, C1). A pin stored before the rule stays on the record but grants nothing; its tab shows the 403 reason. Any other refusal answers 403 with the reason, which the panel shows in place of the file: "… is outside the workspace and no agent's folder — pin it to open it". A path the jail refuses answers 403 whether it exists or not, and `resolve-path` (terminal path clicks) answers 404 for a path that could be neither read nor pinned. Never served, written or pinned, whatever the rules above say, in the workspace too: `<workspace>/.hadron/token`, the token of every other Hadron instance listed under `~/.hadron/servers`; the credential stores `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.codex/auth.json`, `~/.claude/.credentials.json`, `~/.config/homelab`, `~/.config/gh`, `~/.docker/config.json`, `~/.kube`, `~/.npmrc`, `~/.pypirc` (plus `$CLAUDE_CONFIG_DIR/.credentials.json` and `$CODEX_HOME/auth.json` when set), any file named `.netrc` or `.git-credentials`; and the browser profiles and keychains (`SECRET_STORES` in `server/file-jail.js`, a deny list on top of the allow rules): `~/snap`, `~/Library` on macOS, any folder named `chrome-profile`, `chromium`, `User Data`, `Google/Chrome` or `firefox/Profiles`, files named `Cookies`, `Login Data`, `Web Data`, `Local State`, `key4.db`, `logins.json`, `cookies.sqlite`, and anything ending in `.keychain` or `.keychain-db`, always compared case-folded. The credential stores are refused by any name: their spelling is compared case-folded on macOS and Windows; the target and each parent folder are compared by device and inode with the token files, the stores and the workspace's `.hadron` folder on every request; and a file with more than one link is compared by device and inode with every file in the stores. Each store directory is walked with its own budget, and a linked file that a walk cannot finish checking is refused ("could not be checked against the credential stores"). A read opens only a regular file: a folder, FIFO, socket or device answers 400 before anything is opened, the open is non-blocking without following a final symlink, and a file over 20 MB answers 413 with its size. A GET reads from the descriptor it checked (same device and inode as the judged file; on Linux the descriptor's own path is the judged path), so the file cannot be swapped between the check and the read. The vim editor pane starts vim on the file from an argv (`vim -n -- <absolute path>` in a fixed loop), nothing typed into a shell; the editor refuses a name with a control character. The Changes view lists no token, credential, secret-store or `.hadron` file, and diffs a file only when the jail lets it be read. Every git call Hadron makes (Changes, provenance) runs with the repo's executing config switched off: `core.fsmonitor=false`, `core.hooksPath=/dev/null`, `core.pager=cat`, an empty `diff.external` and `core.attributesFile`, every `filter.<name>` the config names blanked, `--no-ext-diff --no-textconv` on diffs, submodules ignored (their changes are not listed), `GIT_LITERAL_PATHSPECS=1`, `GIT_CONFIG_NOSYSTEM=1`, no inherited `GIT_*` variables, and on git 2.40 or later the repo's `.gitattributes` replaced by an empty tree (`server/safe-git.js`). Each refusal is logged once per kind (read or write), reason and agent with the kind of folder it was in, never the path. There is no switch to turn the jail off. Out of scope (a local actor running as you, not a token holder): swapping a parent folder between the jail's check and a POST's write, and a record planted under `~/.hadron/servers`. Open today and scheduled as its own change: the marimo and jupyter servers Hadron starts on 127.0.0.1 run without a token and with open CORS/XSRF settings, so any web page open in the user's browser can reach them, not only a local actor.

**What the token is.** The token can type into the agents' terminals, so whoever holds it has full control of your account on this machine. The jail does not change that. It bounds what the file routes do: requests that carry only the cookie, and mistakes (a path an agent wrote, a pin or a click that points somewhere it shouldn't).

**Known limits.** The live marimo and jupyter iframes are served from Hadron's own origin through the proxies and run with `allow-same-origin`: code in a notebook you open can call Hadron's API as you. Open only notebooks you trust. A URL artifact naming a DNS name that resolves to this machine (other than the loopback names and `HADRON_ALLOWED_HOSTS`) is not recognised as Hadron's own address. `window.HADRON_TOKEN` is in the served page, so any script running in Hadron's origin holds the full token.

### HTTPS on a tailnet (system notifications)

Browsers hand out the Notification API (and every other secure-context API) only over HTTPS or `localhost`. An SSH tunnel (`http://localhost:3000`) qualifies as-is. Over Tailscale, put Hadron behind `tailscale serve` — a Let's Encrypt cert, tailnet-only, auto-renewed, survives reboots:

```bash
# On the Hadron host (MagicDNS + HTTPS certs enabled in the tailnet admin console)
sudo tailscale serve --bg --https=8444 http://127.0.0.1:3000
# → https://<host>.<tailnet>.ts.net:8444/   (use --https=443 for a bare hostname)
```

The proxy keeps the browser's `Host` header, so the server must be told to accept it — the host name **with the port** as the browser sees it (no port when serving on 443):

```bash
HADRON_HOST=0.0.0.0 HADRON_ALLOWED_HOSTS=<host>.<tailnet>.ts.net:8444 node server/index.js ~/work &
# under systemd: a drop-in — sudo systemctl edit hadron → [Service] Environment=HADRON_ALLOWED_HOSTS=<host>.<tailnet>.ts.net:8444
```

Every request through the proxy answers 403 "host not allowed" until it is set — the page, static files and `/api/health` included.

Then View → Notifications → System Notifications, allow the browser prompt once. Never `tailscale funnel` a Hadron server: the token gates the API, but the terminals are yours. Verify from another tailnet node (`curl -sI https://<host>.<tailnet>.ts.net:8444/api/health`) rather than from the host itself if something else holds `*:443` there.

### Install as a Mac app

Hadron is an installable web app: each instance becomes its own Dock app named after its workspace, with its own window, a Dock badge showing how many agents need you, and system notifications. Nothing to build — the app is the same page.

- **Safari 17+** (macOS Sonoma or later): open the instance, then **File → Add to Dock**. Launch it from the Dock or Spotlight.
- **Chrome / Edge**: the install icon in the address bar, or the browser menu → *Install Hadron…* (the address-bar icon appears only after some use of the page; the menu entry is always there).
- **Remote instance**: the same, on the HTTPS URL from the section above (`https://<host>.<tailnet>.ts.net:8444`). One app per URL — keep a port on the same workspace, since the installed app follows its URL.

After installing, turn on **View → Notifications → System Notifications** inside the app once more: the installed app has its own storage, and on Safari the Dock badge shows only once the app is allowed to notify. The badge and the notifications come from the running page — keep the app open (in the background is fine) to hear from agents; a closed app is silent.

Two Safari-specific notes: a pane's `/copy` (OSC 52) needs a click to reach the clipboard in Safari, so the app offers a **Copy** button when the terminal copies something; and links in rendered markdown open in your default browser.

### Run at login (so auto-resume gets its chance)

Auto-resume (v0.9) fires from the server's boot path: on startup every agent whose tmux session is gone gets a fresh one, and a fresh checkpoint resumes its Claude session. That only helps after a reboot if the server itself comes back — a server started by hand in a tmux window does not. Run it as a service:

**Linux (systemd)** — `/etc/systemd/system/hadron.service`:

```ini
[Unit]
Description=Hadron dashboard
After=network.target

[Service]
User=you
WorkingDirectory=/path/to/hadron
Environment=PORT=3000
ExecStart=/usr/bin/node server/index.js /home/you/work
KillMode=process
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

`KillMode=process` matters: a restart of the unit must stop only the server, never the agents' tmux sessions it spawned. `sudo systemctl enable --now hadron`.

**macOS (launchd)** — `~/Library/LaunchAgents/com.hadron.server.plist` (one per workspace; change the label, port and paths):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.hadron.server</string>
  <key>ProgramArguments</key><array>
    <string>/opt/homebrew/bin/node</string>
    <string>/path/to/hadron/server/index.js</string>
    <string>/Users/you/work</string>
  </array>
  <key>WorkingDirectory</key><string>/path/to/hadron</string>
  <key>EnvironmentVariables</key><dict>
    <key>PORT</key><string>3000</string>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>/tmp/hadron.log</string>
  <key>StandardErrorPath</key><string>/tmp/hadron.log</string>
</dict></plist>
```

`AbandonProcessGroup` is the launchd counterpart of `KillMode=process`; `PATH` must include wherever `node`, `tmux` and `claude` live because launchd does not read your shell profile. `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.hadron.server.plist` to load it now.

**tmux that stops answering** — every `tmux` call Hadron makes is bounded (5 s, then the client is killed) and clocked. A terminal connect that hits the bound is refused with WebSocket code 4503 and a yellow "tmux is busy" line; the dashboard keeps retrying with its usual backoff and the tab attaches the moment tmux answers again. The server never exits on it: an error nothing caught is logged with its stack to `.hadron/server.log`, counted on `/api/health` (`guard`), and shown as a yellow row by `hadron doctor`, alongside the tmux call statistics (`tmux: N calls timed out … the tmux server is overloaded or paging`). A tmux server that answers slowly is almost always one that is paging — check its memory with `tmux display -p '#{pid}'` and `/proc/<pid>/status` (VmRSS, VmSwap); 170k lines of scrollback over 76 panes was 5.6 GB on the 2026-10-05 incident.

**tmux health probe** — Hadron now watches the tmux server itself, without an extra `tmux` spawn per probe: the state detector already runs one `list-panes -a` per second for every agent, and its wall time is the latency sample (the server's pid is asked for once, `display-message -p '#{pid}'`, retried every 5 s until tmux has a session); the server's RSS and swap come from `/proc/<pid>/status` every 30 s on Linux; on macOS, which has no `/proc`, RSS comes from one `ps -o rss=,comm= -p <pid>` per sample (`comm` is the check that the pid is still tmux) and swap stays unknown (not a per-process figure there), so RSS is judged and swap is not. Three probes in a row that fail mean *down* — the reason says whether they timed out (tmux not answering) or were refused at once (no tmux server); three probes over 500 ms within a minute, RSS over 2 GB (`HADRON_TMUX_WARN_RSS_MB`), or swap that *grew* by 512 MB within the last hour (`HADRON_TMUX_WARN_SWAP_MB`) mean *degraded*. Swap is judged by growth, not by the figure: pages tmux pushed out during an old peak stay out for weeks and cost nothing unless touched again, while swap that is rising is tmux being paged out right now; a tmux that pages out slowly for days never trips the growth rule, so 4 GB out at once (`HADRON_TMUX_SWAP_CEILING_MB`, 0 = off) is *degraded* too. A hand restart of the tmux server starts the growth window over. The verdict is on `/api/health` (`tmux.level`, `reasons`, `rssMb`, `swapMb`, `swapGrowthMb`, `latencyP95Ms`, and `history` — the scrollback inventory below), a yellow row in `hadron doctor`, and a ⚠ pill in the top bar that exists only while something is wrong ("⚠ tmux 5.6 GB + 1.2 GB swap", "⚠ tmux swapping +0.6 GB", "⚠ tmux not answering"; hover for the reasons). Hadron never kills or restarts tmux — the operator decides. For a phone push, View → Notifications → **tmux Alerts via ntfy** (a per-workspace setting, default off) sends one [ntfy](https://ntfy.sh) message per state change (at most one per half hour per level, plus a recovery message) to the topic in `~/.ntfy_topic_log`; the topic is read at send time and never appears in a log or an API payload — `hadron doctor` only says whether the file was readable.

**Perf log** — `.hadron/logs/perf.jsonl` records, one JSON line each, every API request (route template, status, milliseconds — never a query string or token), every tmux call slower than 500 ms (the subcommand and whether it was killed at the timeout), and each terminal connect's time to its first byte. Daily files (`perf-YYYY-MM-DD.jsonl`), seven kept. `hadron perf` (default `--since 1h`; `30m`, `2d`, `all`; `--json`) prints p50 / p95 / max per route, the slow tmux calls per command, and the terminal connect latency — so "was it slow before it died?" has an answer from the files alone, server up or not.

**Scrollback cap** — tmux keeps every pane's history in the one server process's memory (the 5.6 GB above was 171k lines over 76 panes), and the browser side never shows more than xterm.js' 5000 rows anyway; what came before is in claude's transcript, which Hadron reads for the card. So every tmux session Hadron creates (agents, shell tabs, editor panes) gets `history-limit` 5000 at creation — set on that session only (`tmux show-options -t <session> history-limit`), never the global option, so other sessions on a shared tmux server keep their own setting, like VS Code capping its terminal scrollback instead of growing without bound. `HADRON_TMUX_HISTORY_LINES` changes the cap (`0` leaves tmux's default/global value alone); it is the value the session gets, not a ceiling — on a stock tmux (global 2000) Hadron's sessions hold 5000 rows, what the browser can scroll. A session whose cap could not be set keeps the global limit, warns once in the log and shows as a yellow doctor row. Hadron reports the largest pane's session name only for its own sessions. The cap applies to sessions created from then on: a pane that existed before keeps the limit it was allocated with until its session is recreated (`tmux clear-history` empties it but leaves the limit), and `hadron doctor` has a yellow row only for Hadron's panes that hold MORE than the cap — the ones clearing would shrink ("tmux scrollback: 3 Hadron panes hold more than the 5000-line cap (102000 lines) — `tmux clear-history -t <session>` on the idle ones frees the lines"); panes that merely keep an old limit are a count on the tmux row, green or degraded ("2 Hadron panes have a limit above the 5000-line cap … kept until the session is recreated"); a busy pane fills up again after a clear, so the durable remedy is recreating its session (`hadron close` + respawn). `/api/health` carries the same inventory (`tmux.history`: panes, lines, overCap, overCapLines, uncapped, largest). Hadron never clears a pane itself.

**Wedge watchdog (both platforms)** — a supervisor only restarts a process that *dies*. A server whose event loop is stuck (the failure the Mac hit: a sync `tmux` spawn that never returned) keeps its pid and its port, so `Restart=always` / `KeepAlive` never fire and every HTTP probe hangs. The server touches `<workspace>/.hadron/heartbeat` every 2s from its event loop; `hadron watchdog` reads that mtime from a separate process (no HTTP, so it works precisely when the server does not) and exits 0 alive / 1 not running / 2 wedged / 3 cannot judge. With `--restart` it SIGKILLs a wedged server (SIGTERM would be delivered through the stuck loop) and the supervisor relaunches it. It only ever kills the pid named in `.hadron/runtime.json`, and only if that pid is a hadron server by argv, it has beaten before (the beat starts after the boot-time tmux loop, so a slow boot reads as "booting", exit 3, never a kill — until `--boot-grace`, default 300s, at which point a server that also does not answer HTTP is treated as wedged in boot), its heartbeat is stale on two samples 3s apart, and `/api/health` on that pid's own port does not answer. `hadron doctor` shows the heartbeat age. Run it every 30s:

Linux — `/etc/systemd/system/hadron-watchdog.service` + `.timer`:

```ini
# hadron-watchdog.service
[Unit]
Description=Hadron event-loop watchdog

[Service]
Type=oneshot
User=you
WorkingDirectory=/home/you/work
ExecStart=/usr/bin/node /path/to/hadron/bin/hadron.js watchdog --restart
SuccessExitStatus=0 1 2 3

# hadron-watchdog.timer
[Unit]
Description=Run the Hadron watchdog every 30s

[Timer]
OnBootSec=60
OnUnitActiveSec=30
AccuracySec=5

[Install]
WantedBy=timers.target
```

`WorkingDirectory` is the workspace (the CLI walks up from cwd to find `.hadron/`), and `User` must be the one that runs the server so the SIGKILL is permitted. `sudo systemctl enable --now hadron-watchdog.timer`; `journalctl -u hadron-watchdog` shows each verdict.

macOS — `~/Library/LaunchAgents/com.hadron.watchdog.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.hadron.watchdog</string>
  <key>ProgramArguments</key><array>
    <string>/opt/homebrew/bin/node</string>
    <string>/path/to/hadron/bin/hadron.js</string>
    <string>watchdog</string>
    <string>--restart</string>
  </array>
  <key>WorkingDirectory</key><string>/Users/you/work</string>
  <key>StartInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>/tmp/hadron-watchdog.log</string>
  <key>StandardErrorPath</key><string>/tmp/hadron-watchdog.log</string>
</dict></plist>
```

`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.hadron.watchdog.plist`. Manual recovery without the timer: `hadron watchdog --restart` run from inside the workspace (or `launchctl kickstart -k gui/$(id -u)/com.hadron.server`, using that workspace's server label).

Several workspaces on one machine need one watchdog per workspace, exactly like the server units: the CLI judges the server whose `.hadron/` it finds walking up from its working directory, so each timer/agent gets its own `WorkingDirectory` — on Linux a `hadron-watchdog-<workspace>.service` + `.timer` pair per workspace, on macOS a `com.hadron.watchdog.<workspace>.plist` per workspace with its own `Label`, `WorkingDirectory` and log path (`/tmp/hadron-watchdog-<workspace>.log`). Note that launchd has no `SuccessExitStatus`: a `not running` (1), `wedged` (2) or `cannot judge` (3) verdict is logged by launchd as a failed run of the agent (`last exit code = N` in `launchctl print`, "Service exited with abnormal code: N" in the system log). That is log noise, not a fault — the verdict itself is in the agent's log file — and launchd runs the agent again on the next `StartInterval` regardless.

**Resume constraints worth knowing**

- Agents that were spawned by Hadron carry an authoritative session id (`--session-id` is injected at launch) and resume cleanly.
- Agents whose Claude session started some other way get their session id from Claude Code's own session registry (`~/.claude/sessions/`, Claude ≥ 2.1.26x: it records which tmux pane each live claude runs in, so the match is exact — a shell-tab claude in the same directory is never confused with the agent's). On older Claude versions Hadron falls back to scraping the newest transcript under `~/.claude/projects/` — except when **several agents share one `cwd`**: the transcripts there are indistinguishable per agent, so Hadron refuses to guess and those agents do not auto-resume (`hadron adopt` fixes that by hand; `hadron doctor` shows what the registry knew — including when the pane's claude is simply too old to write the pane field, in which case it names the version and says to upgrade).

**Checkpoints and the SessionStart hook**

- `hadron checkpoint --goal "…" --next "…" [--blocked "…"] [-- files…]` is the agent's own handoff. While the agent is idle or done its card shows the next step (or the blocker) instead of a bare age, and the tooltip lists the whole record; `hadron whoami` prints it, so a resumed session reads where it stopped. Text is capped at 500 characters per field; `hadron checkpoint clear` removes it.
- `hadron checkpoint --install-hook` adds a `SessionStart` hook to `~/.claude/settings.json` that runs `hadron checkpoint --hook` every time claude starts, resumes or clears a conversation in one of your panes. The hook posts claude's own session id together with the pane it runs in, its pid and the transcript path claude reported; the server accepts the claim only when the pane is that agent's conversation pane on this tmux server, the pid reaches that pane through exactly one claude process, and the transcript path names that id under the agent's directory — a forged request, a shell-tab claude, a split, or a nested `claude -p` launched by the conversation itself changes nothing. The checkpoint, like task and notes, rides `GET /api/sessions` for token holders only. Accepted claims give the agent confidence `hook` (`hadron doctor`: "resumes as hook"), which covers claude versions and setups where the session registry never names the pane. Claude's own registry still wins when it names a different id. Explicit, idempotent, backed up (`.hadron-bak`), `--uninstall-hook` reverts; run it from the checkout that runs your server.

## Roadmap

See [ROADMAP.md](ROADMAP.md) for the full roadmap. Current version: **v0.7**.

## Architecture

```
server/
  index.js          # Express + WebSocket server, tmux management, marimo/jupyter proxy
  state-detector.js # Automatic agent state detection from tmux pane content
  agent-store.js    # Agent persistence (JSON files)
client/
  index.html        # Single page app shell
  app.js            # All frontend logic (vanilla JS, no framework)
  style.css         # Dark theme styles
scripts/
  setup-workspace.js # Interactive workspace initializer
```

### Design Decisions

- **Vanilla JS** — no React/Vue/build step. Single `app.js` file.
- **tmux backend** — agents run in tmux sessions, terminals rendered via xterm.js over WebSocket.
- **File-based persistence** — agent state is JSON files, no database needed.
- **Dark theme** — GitHub-dark palette (`#0d1117` background).
- **Skills over UI** — complex config (kernels, onboarding) is handled by Claude Code skills, keeping the UI simple.

## License

[MIT](LICENSE) © Yuda Zhao
