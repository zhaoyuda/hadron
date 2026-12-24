// ▷ Run from the chat view: a shell-language code block typed into a shell tab
// of the agent (POST /api/sessions/:id/shell-run). The text is typed, never
// exec'd by the server, and only text every character of which is visible
// is typed: printable ASCII, single spaces between words, and CJK letters /
// punctuation (Han, Hiragana, Katakana, Hangul without its blank fillers, CJK
// symbols U+3001-U+303E without the combining tone marks, fullwidth forms).
// No run of two spaces, no leading space (a tail pushed off-screen), no tab,
// no control character, no U+2028/9 or other invisible code point.
//
// RUN_CHAR is the client's CHAT_RUN_CHAR (client/chat.js) character for
// character — test-shell-run.js reads both and fails when they differ.
export const RUN_CHAR = "(?![\\u115f\\u1160\\u3164\\uffa0])[\\x21-\\x7e\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\u3001-\\u3029\\u3030-\\u303e\\uff01-\\uff5e]";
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
  return null;
}
