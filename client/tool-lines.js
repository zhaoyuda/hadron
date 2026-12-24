// Changed-line counts of one file-writing tool call — the one counter behind
// the chat's tool-run summary ("+3 −1"), its Edit card and the server's
// per-turn "files changed" list (server/conversation.js turnFiles).
// A classic script (the browser loads it before chat.js) that the server
// imports for its side effect: both read globalThis.hadronToolLines.
//
//   toolLineDelta(name, input) → { add, del } for Edit / MultiEdit / Write
//   (claude), Edit with a unified_diff (codex's FileChange), edit / write (Pi);
//   null for any other tool. A Write counts its content as added lines; an
//   Edit counts new_string / old_string lines; a diff counts its +/− lines.
(function () {
  function lineCount(t) { return typeof t === "string" && t ? t.split("\n").length : 0; }
  // codex's FileChange diff: hunks only (no ---/+++ file headers), so every
  // line starting + or − is a changed line.
  function diffCount(d) {
    let add = 0, del = 0;
    for (const l of String(d || "").split("\n")) { if (l[0] === "+") add++; else if (l[0] === "-") del++; }
    return { add, del };
  }
  // Pi's edit: edits[] of {oldText, newText}, or one such object, or the
  // legacy top-level oldText/newText.
  function piEdits(i) {
    const out = [];
    if (Array.isArray(i.edits)) for (const e of i.edits) { if (e && typeof e === "object") out.push(e); }
    else if (i.edits && typeof i.edits === "object") out.push(i.edits);
    if (typeof i.oldText === "string" || typeof i.newText === "string") out.push({ oldText: i.oldText, newText: i.newText });
    return out;
  }
  function toolLineDelta(name, input) {
    const i = input && typeof input === "object" ? input : {};
    let add = 0, del = 0;
    if (name === "Edit" && typeof i.unified_diff === "string") return diffCount(i.unified_diff);
    if (name === "Edit") return { add: lineCount(i.new_string), del: lineCount(i.old_string) };
    if (name === "Write" || name === "write") return { add: lineCount(i.content), del: 0 };
    if (name === "MultiEdit") {
      if (Array.isArray(i.edits)) for (const e of i.edits) { add += lineCount(e && e.new_string); del += lineCount(e && e.old_string); }
      return { add, del };
    }
    if (name === "edit") {
      for (const e of piEdits(i)) { add += lineCount(e.newText); del += lineCount(e.oldText); }
      return { add, del };
    }
    return null;
  }
  globalThis.hadronToolLines = { lineCount, diffCount, toolLineDelta };
})();
