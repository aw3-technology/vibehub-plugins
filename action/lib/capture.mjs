// Core logic for the VibeHub GitHub Action. Everything here is pure or takes
// its side effects as arguments (event payload, git runner, SDK client), so
// tests can drive it with fakes and no network. `../index.mjs` wires in the
// real runner environment.

// Stay under the server's 1.5MB diff clamp.
export const MAX_DIFF = 1_400_000;
// One transcript file larger than this is skipped rather than uploaded.
export const MAX_TRANSCRIPT_BYTES = 5_000_000;
// Server rejects anything outside this.
const SHA_RE = /^[0-9a-f]{7,64}$/i;

/* ------------------------------- inputs -------------------------------- */

// GitHub exposes `with:` inputs to node actions as INPUT_<NAME>, upper-cased,
// spaces replaced by underscores; hyphens are kept.
export function getInput(env, name) {
  const key = `INPUT_${name.replace(/ /g, "_").toUpperCase()}`;
  return String(env[key] ?? "").trim();
}

export function readInputs(env) {
  const list = (v) =>
    v
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
  return {
    token: getInput(env, "vibehub-token"),
    apiUrl: getInput(env, "api-url") || "https://www.vibehub.co",
    projectId: getInput(env, "project-id"),
    projectName:
      getInput(env, "project-name") || String(env.GITHUB_REPOSITORY || "").split("/")[1] || "",
    transcripts: list(getInput(env, "transcripts")),
    source: getInput(env, "source") || "other",
    replace: getInput(env, "replace") === "true",
  };
}

/* -------------------------------- event -------------------------------- */

function branchFromRef(ref) {
  const m = /^refs\/heads\/(.+)$/.exec(String(ref || ""));
  return m ? m[1] : undefined;
}

// Decide which commits to capture from the workflow event.
//   push                 → every commit in payload.commits (oldest first), or
//                          head_commit when the list is empty/missing
//   pull_request closed  → the merge commit, only when the PR was merged
//   anything else        → GITHUB_SHA (e.g. workflow_dispatch)
// Returns { shas, branch, payloadBySha, skipReason? }.
export function commitsFromEvent({ eventName, event, env = {} }) {
  const payloadBySha = new Map();
  const add = (c) => {
    if (c && c.id) payloadBySha.set(c.id, c);
  };

  if (eventName === "push") {
    if (event?.deleted) return { shas: [], payloadBySha, skipReason: "branch deleted" };
    const list = Array.isArray(event?.commits) ? event.commits : [];
    list.forEach(add);
    if (!list.length && event?.head_commit) add(event.head_commit);
    return {
      shas: [...payloadBySha.keys()],
      branch: branchFromRef(event?.ref || env.GITHUB_REF),
      payloadBySha,
    };
  }

  if (eventName === "pull_request" || eventName === "pull_request_target") {
    const pr = event?.pull_request;
    if (!pr?.merged || !pr.merge_commit_sha) {
      return { shas: [], payloadBySha, skipReason: "pull request was not merged" };
    }
    return { shas: [pr.merge_commit_sha], branch: pr.base?.ref, payloadBySha };
  }

  const sha = env.GITHUB_SHA;
  return {
    shas: sha ? [sha] : [],
    branch: branchFromRef(env.GITHUB_REF),
    payloadBySha,
    skipReason: sha ? undefined : "no commit sha in the event",
  };
}

/* ------------------------------ git output ----------------------------- */

// --numstat rather than --shortstat: shortstat's wording follows git's locale.
export function parseNumstat(text) {
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(line);
    if (!m) continue;
    filesChanged++;
    if (m[1] !== "-") insertions += Number(m[1]);
    if (m[2] !== "-") deletions += Number(m[2]);
  }
  return { filesChanged, insertions, deletions };
}

// `git show --name-status` → paths that exist after the commit (adds,
// modifications, renames/copies' new path). Deleted files are dropped.
export function parseNameStatus(text) {
  const paths = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const status = parts[0];
    if (!status || status.startsWith("D")) continue;
    const p = parts[parts.length - 1];
    if (p && !paths.includes(p)) paths.push(p);
  }
  return paths;
}

const META_FORMAT = "%H%x00%P%x00%an%x00%ae%x00%cI%x00%B";

export function parseMeta(text) {
  const [sha, parents, authorName, authorEmail, committedAt, ...rest] = String(text).split("\0");
  return {
    sha: sha.trim(),
    parentSha: (parents || "").trim().split(/\s+/)[0] || undefined,
    authorName: authorName || undefined,
    authorEmail: authorEmail || undefined,
    committedAt: (committedAt || "").trim(),
    message: rest.join("\0").trim(),
  };
}

/* ------------------------------ transcripts ---------------------------- */

// Minimal glob → RegExp: `**` spans directories, `*` and `?` stay within one
// path segment. No braces or character classes; list several globs instead.
export function globToRegExp(glob) {
  let re = "";
  const g = String(glob).replace(/^\.\//, "");
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        i++;
        if (g[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

export function matchesAny(path, globs) {
  return globs.some((g) => globToRegExp(g).test(path));
}

const ROLES = new Set(["user", "assistant", "tool", "system"]);

function normalizeMessage(m) {
  if (!m || typeof m !== "object") return null;
  const role = String(m.role || "").toLowerCase();
  if (!ROLES.has(role)) return null;
  const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
  if (!content) return null;
  const out = { role, content };
  if (m.toolName) out.toolName = String(m.toolName);
  if (m.timestamp) out.timestamp = m.timestamp;
  return out;
}

// Accepted transcript formats (everything else is ignored):
//   *.json   — a conversation object `{ messages: [...], source?, model?, … }`
//              (the shape POST /api/cli/commits takes) or a bare messages array
//   *.jsonl  — one message object `{ role, content, … }` per line
// Returns { messages, meta } or null when the file has no usable messages.
export function parseTranscript(path, text) {
  let raw;
  let meta = {};
  if (/\.jsonl$/i.test(path)) {
    raw = [];
    for (const line of String(text).split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        raw.push(JSON.parse(line));
      } catch {
        /* skip malformed lines */
      }
    }
  } else if (/\.json$/i.test(path)) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (Array.isArray(parsed)) raw = parsed;
    else if (parsed && Array.isArray(parsed.messages)) {
      raw = parsed.messages;
      const { messages: _omit, ...rest } = parsed;
      meta = rest;
    } else return null;
  } else {
    return null;
  }
  const messages = raw.map(normalizeMessage).filter(Boolean);
  return messages.length ? { messages, meta } : null;
}

// Merge every transcript file a commit added or changed into one conversation
// (the API attaches one conversation per capture). Metadata comes from the
// first file that sets it.
export function buildConversation(transcripts, { source }) {
  if (!transcripts.length) return undefined;
  const first = (k) => transcripts.map((t) => t.meta[k]).find((v) => v != null && v !== "");
  return {
    source: String(first("source") || source),
    client: "vibehub-github-action",
    model: first("model"),
    summary: first("summary"),
    startedAt: first("startedAt"),
    endedAt: first("endedAt"),
    messages: transcripts.flatMap((t) => t.messages),
  };
}

/* -------------------------------- capture ------------------------------- */

async function resolveProjectId(client, inputs) {
  if (inputs.projectId) return inputs.projectId;
  if (!inputs.projectName) throw new Error("set project-id or project-name");
  const r = await client.createProject({ name: inputs.projectName });
  const id = r?.project?.id || r?.id;
  if (!id) throw new Error(`could not resolve a VibeHub project for "${inputs.projectName}"`);
  return id;
}

async function describeCommit(git, sha, payloadCommit, log) {
  try {
    const meta = parseMeta(await git(["show", "-s", `--format=${META_FORMAT}`, sha]));
    let diff = "";
    try {
      diff = await git(["show", "--format=", "--patch", "-m", "--first-parent", sha]);
      if (diff.length > MAX_DIFF) {
        diff = diff.slice(0, MAX_DIFF) + "\n… (truncated by vibehub-github-action)";
      }
    } catch (e) {
      diff = `… (diff omitted: ${e.message})`;
    }
    const stats = parseNumstat(
      await git(["show", "--format=", "--numstat", "-m", "--first-parent", sha])
    );
    const changed = parseNameStatus(
      await git(["show", "--format=", "--name-status", "-m", "--first-parent", sha])
    );
    return { ...meta, sha: meta.sha || sha, diff, ...stats, changed, fromGit: true };
  } catch (e) {
    // Usually a shallow clone: the commit is in the payload but not on disk.
    if (!payloadCommit) throw e;
    log(
      `::warning::${sha.slice(0, 7)} not in the local clone (use fetch-depth: 0); capturing without a diff`
    );
    return {
      sha,
      message: String(payloadCommit.message || "").trim(),
      committedAt: payloadCommit.timestamp,
      authorName: payloadCommit.author?.name,
      authorEmail: payloadCommit.author?.email,
      diff: "",
      filesChanged: 0,
      insertions: 0,
      deletions: 0,
      changed: [],
      fromGit: false,
    };
  }
}

async function readTranscripts(git, sha, changed, globs, log) {
  const out = [];
  for (const path of changed) {
    if (!globs.length || !matchesAny(path, globs)) continue;
    let text;
    try {
      text = await git(["show", `${sha}:${path}`]);
    } catch (e) {
      log(`::warning::could not read ${path} at ${sha.slice(0, 7)}: ${e.message}`);
      continue;
    }
    if (text.length > MAX_TRANSCRIPT_BYTES) {
      log(`::warning::skipping ${path}: larger than ${MAX_TRANSCRIPT_BYTES} bytes`);
      continue;
    }
    const parsed = parseTranscript(path, text);
    if (parsed) out.push({ path, ...parsed });
    else log(`skipping ${path}: not a JSON/JSONL transcript with messages`);
  }
  return out;
}

/**
 * Capture the commits named by a workflow event into VibeHub.
 *
 * @param {object} deps
 * @param {string} deps.eventName   GITHUB_EVENT_NAME
 * @param {object} deps.event       parsed GITHUB_EVENT_PATH payload
 * @param {object} deps.env         process.env (INPUT_*, GITHUB_*)
 * @param {(args: string[]) => Promise<string>} deps.git  runs git in the checkout
 * @param {{ createProject: Function, captureCommit: Function }} deps.client
 * @param {(line: string) => void} [deps.log]
 * @returns {Promise<{ projectId?: string, captured: object[], failed: object[], skipped?: string }>}
 */
export async function runCapture({ eventName, event, env, git, client, log = () => {} }) {
  const inputs = readInputs(env);
  const { shas, branch, payloadBySha, skipReason } = commitsFromEvent({ eventName, event, env });
  if (!shas.length) {
    log(`nothing to capture: ${skipReason || "no commits in the event"}`);
    return { captured: [], failed: [], skipped: skipReason || "no commits" };
  }

  const projectId = await resolveProjectId(client, inputs);
  const captured = [];
  const failed = [];

  for (const sha of shas) {
    if (!SHA_RE.test(sha)) {
      failed.push({ sha, error: "not a valid sha" });
      continue;
    }
    try {
      const c = await describeCommit(git, sha, payloadBySha.get(sha), log);
      const transcripts = c.fromGit
        ? await readTranscripts(git, c.sha, c.changed, inputs.transcripts, log)
        : [];
      const conversation = buildConversation(transcripts, inputs);
      const r = await client.captureCommit({
        projectId,
        sha: c.sha,
        parentSha: c.parentSha,
        message: c.message || "(no message)",
        authorName: c.authorName,
        authorEmail: c.authorEmail,
        branch,
        committedAt: c.committedAt,
        diff: c.diff,
        filesChanged: c.filesChanged,
        insertions: c.insertions,
        deletions: c.deletions,
        conversation,
        replace: inputs.replace || undefined,
      });
      const entry = {
        sha: c.sha,
        reused: !!r?.reused,
        transcripts: transcripts.map((t) => t.path),
        messages: conversation ? conversation.messages.length : 0,
      };
      captured.push(entry);
      log(
        `captured ${c.sha.slice(0, 7)}${entry.reused ? " (already captured)" : ""}` +
          (entry.messages ? ` with ${entry.messages} transcript messages` : "")
      );
    } catch (e) {
      failed.push({ sha, error: e.message });
      log(`::error::capturing ${sha.slice(0, 7)} failed: ${e.message}`);
    }
  }

  return { projectId, captured, failed };
}
