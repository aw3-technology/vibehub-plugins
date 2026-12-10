// Local-first AI context for git commits.
//
// The vb CLI and the VibeHub GitHub Action share this module (the action
// vendors a copy: action/scripts/sync-sdk.mjs). It has no Node imports beyond
// the redaction rules, so it can be unit-tested with plain strings.
//
//   parseClaudeSession(text)     Claude Code JSONL → events + metadata
//   segmentSession(session)      split a session at the commits it made
//   matchSessionsToCommits(...)  link segments to commits (exact / inferred)
//   buildNote(...)               the JSON stored in refs/notes/vibehub
//   parseNote(text)              read one back (null if it isn't ours)
//   renderPrComment(...)         the markdown the action posts on a PR
//
// Notes live in refs/notes/vibehub, so nothing leaves the machine unless the
// user pushes that ref (`vb notes push`) or uploads to VibeHub.

import { redactText } from "./vb-redact.mjs";

export const NOTES_REF = "refs/notes/vibehub";
export const NOTE_VERSION = 1;
export const PR_COMMENT_MARKER = "<!-- vibehub-pr-context -->";

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const MAX_PROMPT_CHARS = 600;
const MAX_PROMPTS = 8;
const MAX_MESSAGE_CHARS = 4000;
const MAX_NOTE_BYTES = 256 * 1024;
// A commit made by hand this long after the agent's last edit can still be
// "inferred" to that session if it touches the files the agent edited.
const INFER_WINDOW_MS = 3 * 60 * 60 * 1000;

// `git commit` prints "[main 1a2b3c4] subject" (or "[main (root-commit) …]"),
// but agents often commit with -q and print the sha via `git log` instead, so
// any 7–40 char hex token in the output is kept as a candidate.
const COMMIT_OUTPUT_RE = /^\[([^\]\s]+)(?: \([^)]+\))? ([0-9a-f]{7,40})\] /m;
const HEX_RE = /\b[0-9a-f]{7,40}\b/g;
const COMMIT_CMD_RE = /\bgit\b[^\n]*\bcommit\b/;
const FAILED_COMMIT_RE =
  /nothing to commit|no changes added to commit|^fatal:|^error:|hook[^\n]*failed|Aborting commit/im;
// Commit timestamps have 1 s resolution; allow a little clock slop around the
// tool call that ran `git commit`.
const CALL_SLOP_MS = 3000;

/* ----------------------------- parsing -------------------------------- */

function blockText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b?.type === "text" ? b.text : typeof b === "string" ? b : ""))
    .filter(Boolean)
    .join("\n");
}

// User records that aren't something a person typed: slash-command plumbing,
// compaction summaries, background-task notices, the IDE "caveat" preamble.
export function isMachinePrompt(text, obj = {}) {
  if (obj.isMeta || obj.isCompactSummary) return true;
  const t = String(text || "").trimStart();
  if (!t) return true;
  return (
    t.startsWith("<command-") ||
    t.startsWith("<local-command-") ||
    t.startsWith("<task-notification>") ||
    t.startsWith("<system-reminder>") ||
    t.startsWith("<bash-stdout>") ||
    t.startsWith("<bash-stderr>") ||
    t.startsWith("Caveat: The messages below") ||
    t.startsWith("[Request interrupted")
  );
}

// Parse a Claude Code session file. Unknown or malformed lines are skipped.
// Returns { sessionId, cwd, branch, models, startedAt, endedAt, events } where
// each event is one of:
//   { kind: "prompt", ts, text }                    a person's message
//   { kind: "text", ts, text, model }               assistant prose
//   { kind: "tool", ts, id, name, input, model }    assistant tool call
//   { kind: "result", ts, toolUseId, text }         tool output
export function parseClaudeSession(text) {
  const events = [];
  const models = new Set();
  let sessionId = null;
  let cwd = null;
  let branch = null;
  for (const line of String(text || "").split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj?.type !== "user" && obj?.type !== "assistant") continue;
    sessionId = sessionId || obj.sessionId || null;
    cwd = cwd || obj.cwd || null;
    if (obj.gitBranch) branch = obj.gitBranch;
    const ts = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
    if (!Number.isFinite(ts)) continue;
    const content = obj.message?.content;
    if (obj.type === "user") {
      if (typeof content === "string") {
        if (!isMachinePrompt(content, obj)) events.push({ kind: "prompt", ts, text: content });
        continue;
      }
      if (!Array.isArray(content)) continue;
      const typed = [];
      for (const b of content) {
        if (b?.type === "tool_result") {
          events.push({
            kind: "result",
            ts,
            toolUseId: b.tool_use_id || null,
            text: blockText(b.content),
          });
        } else if (b?.type === "text" && b.text) typed.push(b.text);
      }
      const joined = typed.join("\n");
      if (joined && !isMachinePrompt(joined, obj))
        events.push({ kind: "prompt", ts, text: joined });
      continue;
    }
    const model =
      obj.message?.model && obj.message.model !== "<synthetic>" ? obj.message.model : null;
    if (model) models.add(model);
    if (obj.isApiErrorMessage) continue;
    if (!Array.isArray(content)) {
      if (typeof content === "string" && content)
        events.push({ kind: "text", ts, text: content, model });
      continue;
    }
    for (const b of content) {
      if (b?.type === "text" && b.text) events.push({ kind: "text", ts, text: b.text, model });
      else if (b?.type === "tool_use")
        events.push({
          kind: "tool",
          ts,
          id: b.id || null,
          name: b.name || "tool",
          input: b.input || {},
          model,
        });
    }
  }
  events.sort((a, b) => a.ts - b.ts);
  return {
    sessionId,
    cwd,
    branch,
    models: [...models],
    startedAt: events.length ? events[0].ts : null,
    endedAt: events.length ? events[events.length - 1].ts : null,
    events,
  };
}

/* ---------------------------- segmenting ------------------------------ */

// Absolute path the agent edited → repo-relative path, when it is inside one
// of `roots` (the repo root and its worktrees). Otherwise returns the path.
export function relativeTo(roots, path) {
  const p = String(path || "").replace(/\\/g, "/");
  for (const r of roots || []) {
    const root = String(r).replace(/\\/g, "/").replace(/\/+$/, "");
    if (root && p.startsWith(root + "/")) return p.slice(root.length + 1);
  }
  return p;
}

function editedPath(ev) {
  if (ev.kind !== "tool" || !EDIT_TOOLS.has(ev.name)) return null;
  return ev.input?.file_path || ev.input?.notebook_path || ev.input?.path || null;
}

// Split a session at every successful-looking `git commit` the agent ran. Each
// segment holds the events since the previous commit, plus `commitCall`
// ({ callTs, resultTs, sha, candidates }) describing the call that closed it;
// the tail after the last commit (or a session that never commits) has
// commitCall null.
export function segmentSession(session) {
  const segments = [];
  const pendingCommits = new Map(); // tool_use id → call timestamp
  let cur = [];
  for (const ev of session.events) {
    cur.push(ev);
    if (ev.kind === "tool" && ev.name === "Bash" && COMMIT_CMD_RE.test(ev.input?.command || "")) {
      pendingCommits.set(ev.id, ev.ts);
    }
    if (ev.kind === "result" && pendingCommits.has(ev.toolUseId)) {
      const callTs = pendingCommits.get(ev.toolUseId);
      pendingCommits.delete(ev.toolUseId);
      const text = ev.text || "";
      const m = COMMIT_OUTPUT_RE.exec(text);
      if (!m && FAILED_COMMIT_RE.test(text)) continue;
      segments.push({
        events: cur,
        commitCall: {
          callTs,
          resultTs: ev.ts,
          sha: m ? m[2] : null,
          candidates: [...new Set(text.match(HEX_RE) || [])],
        },
      });
      cur = [];
    }
  }
  if (cur.some((e) => e.kind !== "result")) segments.push({ events: cur, commitCall: null });
  return segments.map((s) => ({
    ...s,
    startedAt: s.events[0]?.ts ?? null,
    endedAt: s.events[s.events.length - 1]?.ts ?? null,
    lastEditAt: [...s.events].reverse().find((e) => editedPath(e))?.ts ?? null,
    edited: [...new Set(s.events.map(editedPath).filter(Boolean))],
  }));
}

// The whole session (or transcript slice) as one segment — used by the
// post-commit hook, where the slice since the last capture IS the commit's work.
export function wholeSegment(session) {
  const events = session.events || [];
  return {
    events,
    commitCall: null,
    startedAt: events[0]?.ts ?? null,
    endedAt: events[events.length - 1]?.ts ?? null,
    lastEditAt: [...events].reverse().find((e) => editedPath(e))?.ts ?? null,
    edited: [...new Set(events.map(editedPath).filter(Boolean))],
  };
}

/* ----------------------------- matching ------------------------------- */

// Does an edited path (repo-relative, or absolute in a worktree that may no
// longer exist) refer to the repo-relative file `f`?
export function samePathTail(edited, f) {
  const e = String(edited).replace(/\\/g, "/");
  return e === f || e.endsWith("/" + f);
}

function overlap(edited, files) {
  return (files || []).filter((f) => edited.some((p) => samePathTail(p, f))).length;
}

// Link session segments to commits.
//   sessions: [{ session, segments }]  (segments from segmentSession)
//   commits:  [{ sha, committedAt (ms), files: [repo-relative] }]
//   roots:    absolute repo root(s) for turning edited paths repo-relative
// Returns Map(sha → { session, segment, confidence: "exact"|"inferred",
// score }).
//   exact     the segment ended in an agent `git commit` call, and the commit
//             was created during that call (or git printed its sha and it was
//             created during the segment)
//   inferred  no exact link; the commit came within INFER_WINDOW_MS after the
//             segment's last edit and shares the most files with it
// Exact links win; a commit gets at most one segment.
export function matchSessionsToCommits(sessions, commits, roots = []) {
  const byPrefix = (tok) => commits.filter((c) => c.sha.startsWith(tok));
  const links = new Map();
  const inferable = [];
  const ordered = sessions
    .flatMap(({ session, segments }) => segments.map((seg) => ({ session, seg })))
    .sort((a, b) => (a.seg.startedAt ?? 0) - (b.seg.startedAt ?? 0));
  for (const { session, seg } of ordered) {
    const call = seg.commitCall;
    let hit = [];
    if (call) {
      const lo = call.callTs - CALL_SLOP_MS;
      const hi = call.resultTs + CALL_SLOP_MS;
      const segLo = (seg.startedAt ?? call.callTs) - 60_000;
      if (call.sha) {
        // git printed the sha: that is the commit, even if another session's
        // commit landed inside this call's window (parallel sessions).
        hit = byPrefix(call.sha).filter(
          (c) => c.committedAt >= segLo && c.committedAt <= hi + 60_000
        );
      } else {
        hit = commits.filter((c) => c.committedAt >= lo && c.committedAt <= hi);
        // Several commits in one window (another session committed while this
        // call ran): keep the ones touching files this segment edited, if any.
        if (hit.length > 1 && seg.edited.length) {
          const rel = seg.edited.map((p) => relativeTo([...roots, session.cwd].filter(Boolean), p));
          const own = hit.filter((c) => overlap(rel, c.files) > 0);
          if (own.length) hit = own;
        }
      }
      if (!hit.length && !call.sha) {
        for (const tok of call.candidates) {
          for (const c of byPrefix(tok)) {
            if (c.committedAt >= segLo && c.committedAt <= hi + 60_000) hit.push(c);
          }
        }
      }
      hit = hit.filter((c) => !links.has(c.sha));
    }
    if (hit.length) {
      for (const c of hit)
        links.set(c.sha, { session, segment: seg, confidence: "exact", score: Infinity });
    } else if (seg.edited.length && seg.lastEditAt) {
      inferable.push({ session, seg });
    }
  }
  for (const { session, seg } of inferable) {
    const rel = seg.edited.map((p) => relativeTo([...roots, session.cwd].filter(Boolean), p));
    let best = null;
    for (const c of commits) {
      if (links.get(c.sha)?.confidence === "exact") continue;
      if (c.mine === false) continue;
      const dt = c.committedAt - seg.lastEditAt;
      if (dt < -CALL_SLOP_MS || dt > INFER_WINDOW_MS) continue;
      const shared = overlap(rel, c.files);
      if (!shared) continue;
      // More shared files wins; ties go to the commit closest in time.
      const score = shared * 1e9 - Math.abs(dt) / 1000;
      if (!best || score > best.score) best = { c, score };
    }
    if (!best) continue;
    const prev = links.get(best.c.sha);
    if (!prev || prev.score < best.score) {
      links.set(best.c.sha, { session, segment: seg, confidence: "inferred", score: best.score });
    }
  }
  return links;
}

/* ------------------------------- notes -------------------------------- */

function clip(s, n) {
  const t = String(s ?? "");
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

function scrub(text, report) {
  const { text: out, findings } = redactText(String(text ?? ""));
  for (const f of findings) {
    report.total++;
    report.counts[f.type] = (report.counts[f.type] || 0) + 1;
  }
  return out;
}

// Unwrap pasted-text tags Claude Code puts around pastes; keep the text.
export function cleanPrompt(text) {
  return String(text || "")
    .replace(/<\/?pasted_content[^>]*>/g, "")
    .trim();
}

// Scrub first, then clip: clipping first can cut a private key's END line or a
// long token below its pattern's minimum, and then nothing matches. The
// generous pre-cap only bounds the regex work on huge tool output.
const SCRUB_INPUT_CAP = 256 * 1024;
function scrubThenClip(text, max, report) {
  return clip(scrub(String(text ?? "").slice(0, SCRUB_INPUT_CAP), report), max);
}

function toolLabel(ev) {
  const i = ev.input || {};
  if (ev.name === "Bash") return `$ ${clip(i.command || "", 300)}`;
  const target = i.file_path || i.notebook_path || i.path || i.pattern || i.url || i.query || "";
  return target ? `${ev.name} ${clip(target, 300)}` : ev.name;
}

// Build the note for one commit from a matched segment. Every string that
// could hold a secret is scrubbed with the same rules the server uses.
// Returns { note, json } — `json` is what goes into git notes (≤ 256 KB;
// oldest messages are dropped first, prompts and the summary are kept).
export function buildNote({
  session,
  segment,
  confidence,
  roots = [],
  source = "claude-code",
  files = [],
}) {
  const report = { total: 0, counts: {} };
  const prompts = segment.events
    .filter((e) => e.kind === "prompt")
    .map((e) => scrubThenClip(cleanPrompt(e.text), MAX_PROMPT_CHARS, report))
    .filter(Boolean);
  const tools = {};
  for (const e of segment.events) if (e.kind === "tool") tools[e.name] = (tools[e.name] || 0) + 1;
  // Paths outside the repo (memory files, ~/.ssh/…) keep their home folder
  // otherwise, so they go through the same scrubber as everything else.
  const edited = [
    ...new Set(
      segment.edited.map((p) =>
        scrub(relativeTo([...roots, session.cwd].filter(Boolean), p), report)
      )
    ),
  ];
  const models = [...new Set(segment.events.map((e) => e.model).filter(Boolean))];
  const messages = [];
  for (const e of segment.events) {
    if (e.kind === "prompt") messages.push({ role: "user", content: e.text });
    else if (e.kind === "text") messages.push({ role: "assistant", content: e.text });
    else if (e.kind === "tool")
      messages.push({ role: "assistant", content: `[tool: ${toolLabel(e)}]`, toolName: e.name });
    else if (e.kind === "result" && e.text)
      messages.push({ role: "tool", content: `[tool result] ${e.text}` });
    else continue;
    const m = messages[messages.length - 1];
    m.content = scrubThenClip(m.content, MAX_MESSAGE_CHARS, report);
    m.timestamp = new Date(e.ts).toISOString();
  }
  const note = {
    v: NOTE_VERSION,
    tool: "vibehub",
    source,
    sessionId: session.sessionId,
    confidence,
    model: models[models.length - 1] || session.models[session.models.length - 1] || null,
    startedAt: segment.startedAt ? new Date(segment.startedAt).toISOString() : null,
    endedAt: segment.endedAt ? new Date(segment.endedAt).toISOString() : null,
    summary: {
      prompts: prompts.slice(0, MAX_PROMPTS),
      promptCount: prompts.length,
      tools,
      filesEdited: edited,
      // Of the files this commit changed, the ones the agent touched: all of
      // them when the agent made the commit itself (agents edit through the
      // shell too, which edit tracking can't see), else the ones it edited.
      aiFiles: !files.length
        ? edited
        : confidence === "exact"
          ? [...files]
          : files.filter((f) => edited.some((p) => samePathTail(p, f))),
      messageCount: messages.length,
    },
    redactions: report,
    truncated: false,
    messages,
  };
  let json = JSON.stringify(note);
  while (Buffer.byteLength(json) > MAX_NOTE_BYTES && note.messages.length > 1) {
    note.messages.splice(0, Math.ceil(note.messages.length / 4));
    note.truncated = true;
    json = JSON.stringify(note);
  }
  return { note, json };
}

export function parseNote(text) {
  if (!text) return null;
  try {
    const n = JSON.parse(String(text).trim());
    return n && n.tool === "vibehub" && n.v >= 1 ? n : null;
  } catch {
    return null;
  }
}

// Turn a normalized conversation ({ messages: [{ role, content, toolName,
// timestamp }] }, as the transcript adapters produce) into a segment-like
// object, for hook captures where only the normalized slice is at hand.
export function segmentFromMessages(messages) {
  const events = [];
  for (const m of messages || []) {
    const ts = m.timestamp ? Date.parse(m.timestamp) : Date.now();
    const content = String(m.content || "");
    if (m.role === "user") {
      if (content.startsWith("[tool result]"))
        events.push({ kind: "result", ts, text: content.slice(14) });
      else if (!isMachinePrompt(content)) events.push({ kind: "prompt", ts, text: content });
    } else if (m.role === "assistant") {
      if (m.toolName) events.push({ kind: "tool", ts, name: m.toolName, input: {} });
      const prose = content.replace(/\[tool: [^\]]*\]/g, "").trim();
      if (prose) events.push({ kind: "text", ts, text: prose });
    }
  }
  return {
    events,
    edited: [],
    startedAt: events[0]?.ts ?? null,
    endedAt: events[events.length - 1]?.ts ?? null,
  };
}

/* ---------------------------- PR comment ------------------------------ */

// Prompt text must not ping people or link issues from the PR comment: a
// zero-width joiner after @ and # stops GitHub's @mention and #123 parsing.
function defuse(s) {
  return String(s ?? "")
    .replace(/</g, "&lt;")
    .replace(/([@#])(?=[A-Za-z0-9_-])/g, "$1\u200d");
}

function mdCell(s) {
  return defuse(String(s ?? "").replace(/\r?\n+/g, " "))
    .replace(/\|/g, "\\|")
    .trim();
}

function quoteBlock(s) {
  return defuse(s)
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
}

function shortModel(m) {
  return m ? String(m).replace(/-\d{8}$/, "") : null;
}

function toolSummary(tools) {
  const entries = Object.entries(tools || {}).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return "no tool calls";
  return entries
    .slice(0, 4)
    .map(([k, v]) => `${k} ×${v}`)
    .join(", ");
}

// commits: [{ sha, subject, files: [...], note: parsedNote|null, url?: string }]
// Returns markdown (≤ 60 000 chars, GitHub's limit is 65 536).
export function renderPrComment({ commits, learnMoreUrl = "https://www.vibehub.co/pr-context" }) {
  const withNote = commits.filter((c) => c.note);
  const allFiles = new Set(commits.flatMap((c) => c.files || []));
  const aiFiles = new Set(
    withNote.flatMap((c) => c.note.summary?.aiFiles || []).filter((f) => allFiles.has(f))
  );
  const models = [...new Set(withNote.map((c) => shortModel(c.note.model)).filter(Boolean))];
  const lines = [PR_COMMENT_MARKER, "### AI context for this PR", ""];
  if (!withNote.length) {
    lines.push(
      `None of the ${commits.length} commit${commits.length === 1 ? "" : "s"} in this PR has an AI session attached.`,
      "",
      "Run `vb backfill` and `vb notes push` locally to attach Claude Code sessions to past commits, then re-run this check."
    );
  } else {
    const bits = [
      `**${withNote.length} of ${commits.length}** commits have an AI session attached`,
    ];
    if (allFiles.size)
      bits.push(`AI touched **${aiFiles.size} of ${allFiles.size}** changed files`);
    if (models.length) bits.push(`model: ${models.map((m) => `\`${m}\``).join(", ")}`);
    lines.push(bits.join(" · "), "", "| Commit | Asked | Agent did |", "|---|---|---|");
    for (const c of withNote) {
      const s = c.note.summary || {};
      const asked = s.prompts?.[0] ? clip(s.prompts[0], 160) : "_(no typed prompt)_";
      const did = `${toolSummary(s.tools)} · ${(s.aiFiles || []).length} file${(s.aiFiles || []).length === 1 ? "" : "s"}`;
      const sha = c.url ? `[\`${c.sha.slice(0, 7)}\`](${c.url})` : `\`${c.sha.slice(0, 7)}\``;
      const tag = c.note.confidence === "inferred" ? " _(inferred)_" : "";
      lines.push(
        `| ${sha} ${mdCell(clip(c.subject, 60))}${tag} | ${mdCell(asked)} | ${mdCell(did)} |`
      );
    }
    lines.push("");
    for (const c of withNote) {
      const s = c.note.summary || {};
      if (!s.prompts?.length) continue;
      const more =
        s.promptCount > s.prompts.length ? ` (first ${s.prompts.length} of ${s.promptCount})` : "";
      lines.push(
        `<details><summary><code>${c.sha.slice(0, 7)}</code> — every prompt${more}</summary>`,
        "",
        s.prompts.map(quoteBlock).join("\n\n"),
        ""
      );
      if (s.aiFiles?.length)
        lines.push(
          `Files the agent edited: ${s.aiFiles.map((f) => `\`${mdCell(f)}\``).join(", ")}`,
          ""
        );
      lines.push("</details>", "");
    }
    const without = commits.filter((c) => !c.note);
    if (without.length) {
      lines.push(
        `No AI session found for: ${without.map((c) => `\`${c.sha.slice(0, 7)}\``).join(", ")}`,
        ""
      );
    }
  }
  lines.push(
    "",
    `<sub>Read from git notes (<code>${NOTES_REF}</code>); secrets are redacted before they are stored. Posted by the VibeHub action · [What is this?](${learnMoreUrl})</sub>`
  );
  let out = lines.join("\n");
  if (out.length > 60000)
    out = out.slice(0, 59900) + "\n\n…(truncated)\n\n" + lines[lines.length - 1];
  return out;
}

// Short human summary for the terminal: "Asked: … · Edit ×3, Bash ×2 · 4 files".
export function noteOneLiner(note) {
  const s = note?.summary || {};
  const asked = s.prompts?.[0] ? clip(s.prompts[0].replace(/\s+/g, " "), 90) : "(no typed prompt)";
  return `${asked} · ${toolSummary(s.tools)} · ${(s.aiFiles || s.filesEdited || []).length} files`;
}
