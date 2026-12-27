#!/usr/bin/env bash
# A process NAMED claude that shows claude's dialogs and logs every key it
# gets, one %q-quoted token per line (test-dialog.js + M34). On start it shows
# the Bash permission dialog; a digit, Escape or Enter answers it (back to the
# ❯ prompt); D shows it again, T shows the folder-trust list (unnumbered:
# ↓/↑ move the ❯ — redrawn, like claude — Enter confirms); Tab opens the amend
# line (text, then Enter). A arms "show the same dialog again right after the
# next answer" (a retried tool: the result line above, the dialog below, no
# idle screen in between); I arms "swallow the next answer" (the keystroke is
# logged, the screen does not change); M shows a "Needs input" screen that is
# no dialog (a y/n question with no option list); R shows claude's API retry
# banner over its empty input box (a block that is no dialog); P arms "show the dialog on
# the next printable key" (a dialog that comes up while a paste lands: the rest
# of the paste is logged, not drawn). An optional second argument picks the
# first screen: idle (the ❯ prompt) or trust (the folder-trust list); default
# the Bash dialog. W shows a WebFetch dialog whose option 3 opens a text field
# ("No, and tell Claude what to do differently"; the digit takes it, then text
# and Enter). "composer" is claude's input box instead: a rule, the ❯ row
# with what was typed (wrapped at 60 columns, continuation rows indented two
# spaces, a pasted newline starts a new indented row), a rule, and the bypass-
# permissions footer ("shift+tab to cycle"); bracketed paste is on, Enter
# outside a paste logs SUBMIT=<the box's text, base64> and empties the box.
# "named" is that box as claude draws it for a NAMED session: the top border
# ends " refactor-auth ─" and, while the box holds more than one line, the
# statusline row ends "ctrl+g to edit in Vim". "flash" is the box, but the end
# of a paste draws the Bash dialog's screen for FLASH_S (1.2) seconds first —
# a frame that reads as a dialog and is gone on a later read.
if [ -z "$HADRON_FIX_REEXEC" ]; then HADRON_FIX_REEXEC=1 exec -a claude bash "$0" "$@"; fi
LOG="$1"
log() { printf '%q\n' "$1" >> "$LOG"; }
# claude pins its dialog at the bottom of the screen; the detector reads the
# last 15 rows, so each screen is scrolled down past a tall pane first.
fresh() { printf '\e[2J\e[H'; yes '' | head -n 120; }
MODE=idle; SEL=0; REPEAT=0; IGNORE=0; POP=0; QUIET=0
idle() { MODE=idle; fresh; printf '\n\xe2\x9d\xaf \n'; }
dialog_bash() { MODE=bash; fresh; [ -n "$1" ] && printf '%s\n' "$1"; cat <<'EOT'
──────────────────────────────────────────────────────────────────────────────────────────────────────────────
 Bash command
 Tip: auto mode handles these prompts for you — choose "switch to auto mode" below
 Remove zz.txt
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 rm -f zz.txt
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and always allow access to
      /home/user/proj
      from this project
   3. Yes, and switch to auto mode · auto mode handles these prompts for you
   4. No

 Esc to cancel · Tab to amend
EOT
}
dialog_fetch() { MODE=fetch; fresh; cat <<'EOT'
──────────────────────────────────────────────────────────────────────────────────────────────────────────────
 Fetch
 Claude wants to fetch content from example.com
 Do you want to allow Claude to fetch this content?
 ❯ 1. Yes
   2. Yes, and don't ask again for example.com
   3. No, and tell Claude what to do differently (esc)

 Esc to cancel
EOT
}
dialog_trust() { MODE=trust; fresh; cat <<'EOT'
──────────────────────────────────────────────────────────────────────────────────────────────────────────────
 Accessing workspace:

 /home/user/proj

 Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open
 source project, or work from your team). If not, take a moment to review what's in this folder first.

 Claude Code'll be able to read, edit, and execute files here.

 Security guide

EOT
  if [ "$SEL" = 0 ]; then printf ' \xe2\x9d\xaf No, exit\n   Yes, I trust this folder\n'; else printf '   No, exit\n \xe2\x9d\xaf Yes, I trust this folder\n'; fi
  printf '\n Enter to confirm · Esc to cancel\n'
}
answered() { # a digit, Enter or Escape took the dialog
  if [ "$IGNORE" = 1 ]; then IGNORE=0; return; fi
  if [ "$REPEAT" = 1 ]; then REPEAT=0; dialog_bash ' ⎿  Removed zz.txt'; return; fi
  if [ "$MODE" = miss ]; then idle; return; fi
  QUIET=0; idle
}
RULE='──────────────────────────────────────────────────────────────────────'
BUF=""; INPASTE=0
composer() { MODE=composer; fresh
  if [ "$NAMED" = 1 ]; then printf '%s refactor-auth \xe2\x94\x80\n' '────────────────────────────────────────────────────────────'
  else
  printf '%s\n' '──────────────────────────────────────────────────────────────────────'
  fi
  local first=1 line rest
  while IFS= read -r line; do
    rest="$line"
    while :; do
      if [ "$first" = 1 ]; then printf '\xe2\x9d\xaf %s\n' "${rest:0:60}"; first=0; else printf '  %s\n' "${rest:0:60}"; fi
      rest="${rest:60}"; [ -z "$rest" ] && break
    done
  done <<< "$BUF"
  printf '%s\n' '──────────────────────────────────────────────────────────────────────'
  if [ "$NAMED" = 1 ]; then
    case "$BUF" in *$'\n'*) printf '  \xe2\x97\x8f Opus \xc2\xb7 main \xc2\xb7 58%%                              ctrl+g to edit in Vim\n';; *) printf '  \xe2\x97\x8f Opus \xc2\xb7 main \xc2\xb7 58%%\n';; esac
  fi
  printf '  \xe2\x8f\xb5\xe2\x8f\xb5 bypass permissions on (shift+tab to cycle)\n'
  printf '\e[?2004h'
}
NAMED=0; FLASH=0
case "$2" in idle) idle;; trust) dialog_trust;; composer) composer;; named) NAMED=1; composer;; flash) FLASH=1; composer;; *) dialog_bash;; esac
while [ "$MODE" = composer ] && IFS= read -rsN1 ch; do
  case "$ch" in
    $'\e')
      rest=""; IFS= read -rsN5 -t 0.2 rest
      case "$rest" in
        "[200~") INPASTE=1;;
        "[201~") INPASTE=0
          if [ "$FLASH" = 1 ]; then dialog_bash; MODE=composer; sleep "${FLASH_S:-1.2}"; fi
          composer;;
        *) log "ESC$rest";;
      esac;;
    $'\r'|$'\n')
      if [ "$INPASTE" = 1 ]; then BUF+=$'\n'; else log "SUBMIT=$(printf %s "$BUF" | base64 -w0)"; BUF=""; composer; fi;;
    *) BUF+="$ch"; [ "$INPASTE" = 0 ] && composer;;
  esac
done
while IFS= read -rsN1 ch; do
  case "$ch" in
    $'\e')
      rest=""; IFS= read -rsN2 -t 0.2 rest
      case "$rest" in
        "[B"|"OB") log DOWN; if [ "$MODE" = trust ]; then SEL=1; dialog_trust; else printf '\n'; fi;;
        "[A"|"OA") log UP; if [ "$MODE" = trust ]; then SEL=0; dialog_trust; else printf '\n'; fi;;
        "") log ESC; answered;;
        *) log "ESC$rest";;
      esac;;
    $'\t') log TAB; printf '\n Yes, and tell Claude what to do next: ';;
    $'\r'|$'\n') log ENTER; answered;;
    [0-9]) log "$ch"; answered;;
    D) log D; dialog_bash;;
    T) log T; SEL=0; dialog_trust;;
    W) log W; dialog_fetch;;
    A) log A; REPEAT=1;;
    I) log I; IGNORE=1;;
    M) log M; MODE=miss; fresh; printf '\n Do you want to proceed? (y/n) \n';;
    P) log P; POP=1;;
    R) log R; MODE=retry; fresh; printf '\xe2\x9c\xbb 529 Overloaded \xc2\xb7 Retrying in 8s \xc2\xb7 attempt 3/10\n%s\n\xe2\x9d\xaf \n%s\n  \xe2\x8f\xb5\xe2\x8f\xb5 auto mode on (shift+tab to cycle)\n' "$RULE" "$RULE";;
    *) log "$ch"
       if [ "$POP" = 1 ]; then POP=0; QUIET=1; dialog_bash; elif [ "$QUIET" = 0 ]; then printf '%s' "$ch"; fi;;
  esac
done
