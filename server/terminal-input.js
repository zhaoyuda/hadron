// What arrives on an agent terminal's input channel, classified.
//
// xterm answers the pane's terminal queries on the SAME input channel — device
// attributes (ESC[?..c / ESC[>..c), cursor position (ESC[r;cR), focus in/out
// (ESC[I / ESC[O), DSR-OK (ESC[0n), DECXCPR (ESC[?r;cR), DECRPM (ESC[..$y),
// OSC and DCS replies — and tmux asks on every attach. Those are the terminal
// talking, not the operator. Arrow keys (ESC[A..D), Alt+key (ESC x) and
// bracketed paste are keystrokes.
export const TERMINAL_REPLY_RE = /^\x1b(\[[?>][\d;]*c|\[\??[\d;]*(R|n|\$y)|\[[IO]|\]|P)/;
// Mouse reports xterm sends while the pane (tmux `mouse on`, or a program)
// asked for mouse tracking: SGR (ESC[<b;x;yM / m — press, release, motion,
// wheel), X10 (ESC[M + 3 bytes) and urxvt (ESC[b;x;yM); one message may carry
// several. Without mouse tracking xterm scrolls its own buffer and sends
// nothing (on the alternate screen it sends arrow keys, which cannot be told
// from the operator's own and stay keystrokes).
export const MOUSE_REPORT_RE = /^(?:\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[M[\s\S]{3}|\x1b\[\d+;\d+;\d+M)+$/;

// Anything but a terminal reply: acks the agent's attention (a click or a
// wheel turn in the terminal is the operator looking at it).
export function isKeystroke(data) {
  return typeof data === "string" && data.length > 0 && !TERMINAL_REPLY_RE.test(data);
}
// Typing: a keystroke that is not a mouse report. Only this drops a held
// resume — scrolling or clicking leaves the shell's prompt as it was.
export function isOperatorTyping(data) {
  return isKeystroke(data) && !MOUSE_REPORT_RE.test(data);
}
