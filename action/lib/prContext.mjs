// PR-context mode of the VibeHub action: read the AI context stored in git
// notes (refs/notes/vibehub) for every commit in a pull request and keep one
// summary comment on the PR up to date. Needs no VibeHub account.
//
// Injectable like ./capture.mjs: `git(args) → stdout`, `github(method, path,
// body) → json`, `log(line)`. index.mjs wires the real ones.
import { NOTES_REF, PR_COMMENT_MARKER, parseNote, renderPrComment } from "../vendor/vb-notes.mjs";

function getInput(env, name) {
  return String(env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] || "").trim();
}

// "auto": an open/updated pull request gets the AI-context comment; a push,
// a merged PR (closed) or anything else is a capture.
export function pickMode(input, eventName, event) {
  const m = String(input || "auto").toLowerCase();
  if (m === "pr-context" || m === "capture") return m;
  const isOpenPr =
    (eventName === "pull_request" || eventName === "pull_request_target") &&
    event?.action !== "closed";
  return isOpenPr ? "pr-context" : "capture";
}

export function readPrInputs(env) {
  const show = (getInput(env, "show-prompts") || "auto").toLowerCase();
  return {
    githubToken: getInput(env, "github-token") || env.GITHUB_TOKEN || "",
    requireContext: getInput(env, "require-context") === "true",
    showPrompts: show === "true" ? true : show === "false" ? false : "auto",
    comment: getInput(env, "comment") !== "false",
  };
}

// Public repos hide the prompts by default: a PR comment there is public.
export function shouldShowPrompts(setting, event) {
  if (setting === true || setting === false) return setting;
  return event?.repository?.private === true;
}

function stripPrompts(note) {
  if (!note) return note;
  return {
    ...note,
    summary: { ...(note.summary || {}), prompts: [], promptCount: note.summary?.promptCount || 0 },
  };
}

async function tryGit(git, args) {
  try {
    return await git(args);
  } catch {
    return null;
  }
}

// Returns { commits, withContext, missing, body, commented, failed }.
// `failed` is true only when requireContext is set and a commit lacks context.
export async function runPrContext({
  event,
  inputs,
  git,
  github,
  log = () => {},
  summary = () => {},
}) {
  const pr = event?.pull_request;
  if (!pr) throw new Error("pr-context mode needs a pull_request event");
  const base = pr.base?.sha;
  const head = pr.head?.sha;
  // Notes aren't fetched by actions/checkout. A fork's notes live in the
  // fork, so fetch from the head repo's clone URL as well.
  await tryGit(git, ["fetch", "-q", "origin", `+${NOTES_REF}:${NOTES_REF}`]);
  const headRepo = pr.head?.repo?.clone_url;
  if (headRepo && headRepo !== pr.base?.repo?.clone_url) {
    await tryGit(git, ["fetch", "-q", headRepo, `+${NOTES_REF}:refs/notes/vibehub-fork`]);
    // A notes merge that has to create a commit needs a committer identity,
    // which runners don't have; without one the merge failed silently.
    await tryGit(git, [
      "-c",
      "user.name=vibehub",
      "-c",
      "user.email=vibehub@users.noreply.github.com",
      "notes",
      `--ref=${NOTES_REF}`,
      "merge",
      "-q",
      "-s",
      "ours",
      "refs/notes/vibehub-fork",
    ]);
  }
  // Make sure both ends are present (shallow checkouts lack the base).
  await tryGit(git, ["fetch", "-q", "origin", base, head]);

  const out =
    (await git([
      "-c",
      "core.quotePath=false",
      "log",
      "--no-merges",
      "--reverse",
      "--format=%x1e%H%x1f%s",
      "--name-only",
      `${base}..${head}`,
    ])) || "";
  const showPrompts = shouldShowPrompts(inputs.showPrompts, event);
  const commits = [];
  for (const chunk of out.split("\x1e")) {
    const lines = chunk.split("\n").filter(Boolean);
    if (!lines.length) continue;
    const [sha, subject] = lines[0].split("\x1f");
    let note =
      parseNote(await tryGit(git, ["notes", `--ref=${NOTES_REF}`, "show", sha])) ||
      // Belt and braces for fork PRs if the notes merge above didn't happen.
      parseNote(await tryGit(git, ["notes", "--ref=refs/notes/vibehub-fork", "show", sha]));
    if (note && !showPrompts) note = stripPrompts(note);
    commits.push({ sha, subject: subject || "", files: lines.slice(1), note });
  }
  const withContext = commits.filter((c) => c.note).length;
  const missing = commits.filter((c) => !c.note).map((c) => c.sha);
  log(`${withContext} of ${commits.length} commit(s) have AI context`);
  let body = renderPrComment({ commits });
  if (!showPrompts && withContext) {
    body = body.replace(
      "\n\n<sub>",
      '\n\n_Prompts are hidden because this repository is public. Set `show-prompts: "true"` to include them._\n\n<sub>'
    );
  }
  summary(body);

  let commented = false;
  if (inputs.comment && commits.length) {
    if (!inputs.githubToken) {
      log("::warning::no github-token; skipping the PR comment (the job summary has it)");
    } else {
      try {
        const repo = event.repository.full_name;
        const existing = await findComment(github, repo, pr.number);
        if (existing)
          await github("PATCH", `/repos/${repo}/issues/comments/${existing.id}`, { body });
        else await github("POST", `/repos/${repo}/issues/${pr.number}/comments`, { body });
        commented = true;
      } catch (e) {
        // Fork PRs get a read-only token. The summary still has the output.
        log(`::warning::could not comment on the PR (${e.message}); see the job summary`);
      }
    }
  }
  const failed = inputs.requireContext && missing.length > 0;
  if (failed) {
    log(
      `::error::${missing.length} commit(s) have no AI context: ${missing.map((s) => s.slice(0, 7)).join(", ")}. ` +
        "Run `vb backfill` and `vb notes push`, or turn off require-context."
    );
  }
  return { commits, withContext, missing, body, commented, failed };
}

async function findComment(github, repo, number) {
  for (let page = 1; page <= 10; page++) {
    const list = await github(
      "GET",
      `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`
    );
    if (!Array.isArray(list) || !list.length) return null;
    // Only our own (bot-authored) comment: anyone can paste the marker, and
    // editing their comment would fail (403) or overwrite what they wrote.
    const hit = list.find(
      (c) =>
        c.user?.type === "Bot" && typeof c.body === "string" && c.body.includes(PR_COMMENT_MARKER)
    );
    if (hit) return hit;
    if (list.length < 100) return null;
  }
  return null;
}
