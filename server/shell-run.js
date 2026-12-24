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

// A single line is one command LINE (`;`, `&&`, `$(…)` included), and it must
// be complete: a trailing backslash or a heredoc start (`<<`, `<<-`; the
// `<<<` here-string is complete) leaves the shell waiting for more input,
// and whatever is typed next would join it. Such a line is refused; as part
// of several lines it goes through the confirmed multi-line path. A `<<`
// shift inside `$(( … ))` / `(( … ))` with no parentheses inside is
// arithmetic; nested parentheses are beyond this scan and stay refused.
export function incompleteLine(line) {
  if (/\\$/.test(line)) return true;
  return /(^|[^<])<<(?!<)/.test(line.replace(/\$?\(\([^()]*\)\)/g, "0"));
}

// null = typeable, else the reason it is not.
export function shellRunError(text) {
  if (typeof text !== "string" || !text.trim()) return "text (non-empty string) required";
  if (text.length > SHELL_RUN_MAX_CHARS) return `over ${SHELL_RUN_MAX_CHARS} characters`;
  const lines = text.split("\n");
  if (lines.length > SHELL_RUN_MAX_LINES) return `over ${SHELL_RUN_MAX_LINES} lines`;
  if (!lines.every((l) => LINE_RE.test(l))) return "only visible characters with single spaces between words can be run";
  if (text.includes("!")) return "a `!` is history expansion in a shell — not run";
  if (lines.some((l) => l.startsWith("^"))) return "a line starting with `^` is history expansion (quick substitution) in a shell — not run";
  if (lines.some((l) => l.startsWith("$ "))) return "a line starts with \"$ \" (a console prompt): its other lines are output — not run";
  if (lines.length === 1 && incompleteLine(text)) return "not a complete command line: it contains << (heredoc) or ends in \\ — run it as a block in an integrated tab or type it in the terminal";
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

// The tab's watcher state (PASTE_WATCH_PERL keeps it as two characters):
//   paste — the shell's bracketed-paste switch as it last set it (\e[?2004h /
//     l; tmux 3.4 has no format for this mode). "on" = a line editor that takes
//     a multi-line paste as one edit (bash 5.1+); "off" = switched off and not
//     on again (a command is running); "unknown" = never seen (dash, bash < 5.1).
//   mark — the last shell-integration marker of a run tab's bash (bashRunRc):
//     "prompt" = OSC 133;A carrying the tab's nonce (PROMPT_COMMAND, the prompt
//     is being drawn); "command" = OSC 133;C carrying the nonce (PS0: a
//     command started); "none" = never seen. Markers without the nonce (a
//     terminal's own shell integration in ~/.bashrc: VS Code, WezTerm,
//     iTerm2, kitty) move nothing.
export function watchStateOf(state) {
  const [p, m] = String(state || "");
  return {
    paste: p === "h" ? "on" : p === "l" ? "off" : "unknown",
    mark: m === "A" ? "prompt" : m === "C" ? "command" : "none",
  };
}
// pipe-pane -O filter: `perl -e … <statefile> <noncefile>`. Reads the nonce
// file and deletes it, then rewrites the 2-byte state file (seek 0) whenever
// the state changes: paste h/l/-, marker A/C/-. Only the current state is
// kept, so the file never grows. 80 bytes are carried between reads so a
// sequence split across two reads is seen; matching the carry again is
// harmless, the last sequence wins.
export const PASTE_WATCH_PERL = String.raw`my ($sf, $nf) = @ARGV; my $n = ""; if (defined $nf && open(my $N, "<", $nf)) { local $/; $n = <$N> // ""; close $N; unlink $nf } $n =~ s/\s+//g; open(F, "+<", $sf) or exit 1; select F; $| = 1; my ($p, $m, $cur, $b) = ("-", "-", "", ""); sub put { my $s = "$p$m"; return if $s eq $cur; seek(F, 0, 0); print F $s; truncate(F, 2); $cur = $s } put(); while (sysread(STDIN, my $c, 4096)) { $b .= $c; while ($b =~ /\e\[\?2004([hl])|\e\]133;([A-Z])(?:;([^\a\e]*))?(?:\a|\e\\)/g) { if (defined $1) { $p = $1 } elsif (length($n) && defined $3 && $3 eq $n && ($2 eq "A" || $2 eq "C")) { $m = $2 } } put(); $b = substr($b, -80) }`;

// The --rcfile of a run tab's bash. tmux starts its default-shell as a login
// shell (no default-command set — the only case a run tab gets this rcfile),
// so the rcfile does what a login bash does: /etc/profile, then the first of
// ~/.bash_profile, ~/.bash_login, ~/.profile (Ubuntu's ~/.profile sources
// ~/.bashrc itself, exactly as in the operator's own tabs). History
// expansion is turned off (`set +H`: `!` and `^old^new` run text that was not
// shown). Then, on bash 4.4 and later only (PS0 is 4.4's), it marks the prompt
// (OSC 133;A;<nonce>, from PROMPT_COMMAND and from PS1 both, so a block that
// replaces one of them keeps the tab integrated) and the start of every
// command (PS0 → OSC 133;C;<nonce>); an older bash gets no markers and its tab
// never integrates. A builtin reader (`read -e -p "$ "`, `select`) draws
// neither PS1 nor PROMPT_COMMAND: the last marker stays C and the tab reads
// busy. All three are unexported, so a child bash draws none. The nonce is readable to the
// tab's own shell (`declare -f`, `echo "$PS0"`): a block already run in the
// tab can forge the prompt marker — the server's terminal and child checks
// catch a forged prompt over a running program, not one over a builtin
// `read`. The rcfile deletes itself first.
export const BASH_OK_FN = "__hadron_bash_ok() { local a=${1:-${BASH_VERSINFO[0]}} b=${2:-${BASH_VERSINFO[1]}}; (( a > 4 || (a == 4 && b >= 4) )); }";
export function bashRunRc(nonce, rcPath) {
  if (!/^[0-9a-f]{32}$/.test(nonce)) throw new Error("bad nonce");
  const q = `'${String(rcPath).replace(/'/g, "'\\''")}'`;
  return [
    `command rm -f -- ${q}`,
    `[ -r /etc/profile ] && . /etc/profile`,
    `if [ -r ~/.bash_profile ]; then . ~/.bash_profile; elif [ -r ~/.bash_login ]; then . ~/.bash_login; elif [ -r ~/.profile ]; then . ~/.profile; fi`,
    `set +H`,
    BASH_OK_FN,
    `if __hadron_bash_ok; then`,
    `__hadron_prompt() { local s=$?; printf '\\033]133;A;${nonce}\\007'; [[ $PS0 == *'133;C;${nonce}'* ]] || PS0+='\\e]133;C;${nonce}\\a'; return $s; }`,
    `PS0+='\\e]133;C;${nonce}\\a'`,
    `PS1+='\\[\\e]133;A;${nonce}\\a\\]'`,
    `if [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" == "declare -a"* ]]; then PROMPT_COMMAND+=(__hadron_prompt); else PROMPT_COMMAND="\${PROMPT_COMMAND:+$PROMPT_COMMAND$'\\n'}__hadron_prompt"; fi`,
    `export -n PS0 PS1 PROMPT_COMMAND`,
    `fi`,
    `unset -f __hadron_bash_ok`,
    "",
  ].join("\n");
}
