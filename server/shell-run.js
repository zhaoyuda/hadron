// ▷ Run from the chat view: a shell-language code block typed into a shell tab
// of the agent (POST /api/sessions/:id/shell-run). The text is typed, never
// exec'd by the server, and only text every character of which is visible
// is typed: printable ASCII, single spaces between words, and CJK letters /
// punctuation (Han, Hiragana, Katakana, Hangul without its blank fillers, CJK
// symbols U+3001-U+303E without the combining tone marks, fullwidth forms).
// No combining mark (\p{M}: U+302E/F, U+16FF0/1 are Hangul / Han script) and
// no conjoining vowel or trailing jamo (U+1160-U+11FF, U+D7B0-U+D7FF): each
// draws onto the character before it. No run of two spaces, no leading space
// (a tail pushed off-screen), no tab, no control character, no U+2028/9 or
// other invisible code point.
// Two shell-specific refusals on top: no `!` anywhere (history expansion —
// `echo X!!` re-runs the previous command; the ▾ "Run in claude's session"
// path is separate and keeps its one leading `!`), and no line starting "$ "
// (a console block's prompt left in: its other lines are output).
//
// RUN_CHAR is the client's CHAT_RUN_CHAR (client/chat.js) character for
// character — test-shell-run.js reads both and fails when they differ.
export const RUN_CHAR = "(?!\\p{M})(?![\\u115f\\u1160-\\u11ff\\u3164\\uffa0\\ud7b0-\\ud7ff])[\\x21-\\x7e\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\u3001-\\u3029\\u3030-\\u303e\\uff01-\\uff5e]";
const LINE_RE = new RegExp(`^(?:(?:${RUN_CHAR})+(?: (?:${RUN_CHAR})+)*)?$`, "u");
export const SHELL_RUN_MAX_CHARS = 2000;
export const SHELL_RUN_MAX_LINES = 20;
// The shell tabs Run may type into: sh<N> only (never an editor's vim-<ts>).
export const RUN_SHELL_NAME_RE = /^sh([1-9]\d{0,2})$/;

// null = typeable, else the reason it is not.
export function shellRunError(text) {
  if (typeof text !== "string" || !text.trim()) return "text (non-empty string) required";
  if (text.length > SHELL_RUN_MAX_CHARS) return `over ${SHELL_RUN_MAX_CHARS} characters`;
  const lines = text.split("\n");
  if (lines.length > SHELL_RUN_MAX_LINES) return `over ${SHELL_RUN_MAX_LINES} lines`;
  if (!lines.every((l) => LINE_RE.test(l))) return "only visible characters with single spaces between words can be run";
  if (text.includes("!")) return "a `!` is history expansion in a shell — not run";
  if (lines.some((l) => l.startsWith("$ "))) return "a line starts with \"$ \" (a console prompt): its other lines are output — not run";
  return null;
}

// ── is the tab's shell at its prompt, reading? ──────────────────────────────
// pane_current_command only names the pane's foreground process; `bash s.sh`
// with `read -p "Password: "`, `sh -c …`, `su`, a nested shell all show a
// shell name. The pane's own shell owns the terminal only when the tty's
// foreground process group is the shell itself: ps tpgid == pane_pid (ps on
// Linux and macOS both have tpgid). exec(cmd, args) → stdout, injectable.
export async function terminalOwner(pid, exec) {
  if (!/^\d+$/.test(String(pid))) return { owns: false, tpgid: null };
  let out;
  try { out = String(await exec("ps", ["-o", "tpgid=,pid=", "-p", String(pid)])); }
  catch { return { owns: false, tpgid: null }; }
  const m = out.trim().match(/^(-?\d+)\s+(\d+)$/);
  if (!m || m[2] !== String(pid)) return { owns: false, tpgid: null };
  return { owns: m[1] === String(pid), tpgid: Number(m[1]) };
}
export async function paneOwnsTerminal(pid, exec) {
  return (await terminalOwner(pid, exec)).owns;
}

// Terminal cells of a string (wide East Asian characters take two).
const WIDE_RE = /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{16fe0}-\u{16fff}\u{17000}-\u{18cff}\u{1b000}-\u{1b2ff}\u{20000}-\u{3fffd}]/u;
// The cursor row split at the cursor's cell: [before, after].
export function splitAtCell(row, x) {
  let cells = 0, i = 0;
  const chars = Array.from(row);
  for (; i < chars.length && cells < x; i++) cells += WIDE_RE.test(chars[i]) ? 2 : 1;
  return [chars.slice(0, i).join(""), chars.slice(i).join("")];
}
// A shell prompt with nothing typed after it: the row up to the cursor ends in
// a prompt character ($ # % ❯ ➜ » and optionally one space — capture-pane
// drops trailing blanks) or is a prompt this tab drew when Run opened it
// (`learned`), and nothing but blanks follows the cursor. "> " is left out on
// purpose: it is PS2, a command still open from the line before. Text the
// operator typed and did not send fails the rule, before or after the cursor.
const PROMPT_END_RE = /[$#%❯➜»] ?$/u;
export function promptRowOk(row, x, learned) {
  if (typeof row !== "string" || !Number.isInteger(x) || x < 0) return false;
  const [before, after] = splitAtCell(row, x);
  if (after.trim()) return false;
  const b = before.trimEnd();
  if (!b) return false;
  return PROMPT_END_RE.test(before) || !!(learned && learned.has(b));
}

// The shell's bracketed-paste switch as it last set it (\e[?2004h / l), read
// from the h/l log the tab's pipe-pane watcher (PASTE_WATCH_PERL) appends to.
// tmux 3.4 exposes no format for this mode. "on" = a line editor that takes a
// multi-line paste as one edit (bash 5.1+, zsh, fish); "off" = it was turned
// off and not on again (a command is running); "unknown" = never seen (dash,
// bash < 5.1: every pasted newline runs the line so far).
export function pasteModeOf(log) {
  const m = String(log || "").match(/([hl])[^hl]*$/);
  return !m ? "unknown" : m[1] === "h" ? "on" : "off";
}
// pipe-pane -O filter: appends h / l per \e[?2004h / \e[?2004l in the pane's
// output to the file named by its argument. The carry is 7 bytes, one short
// of the 8-byte sequence, so a sequence split across reads is seen once.
export const PASTE_WATCH_PERL = String.raw`open(F,">>",$ARGV[0]) or exit 1; select F; $|=1; my $b=""; while (sysread(STDIN, my $c, 4096)) { $b .= $c; while ($b =~ /\e\[\?2004([hl])/g) { print F $1 } $b = substr($b, -7) }`;
