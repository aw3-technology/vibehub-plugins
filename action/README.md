# VibeHub GitHub Action

Two modes:

- **`pr-context`** (no VibeHub account needed): keeps one comment on each pull
  request summarizing the AI context behind its commits — what was asked,
  which model, and which changed files the agent touched. It reads git notes
  in `refs/notes/vibehub`, written locally by `vb backfill` and the `vb`
  commit hook. See https://www.vibehub.co/pr-context.
- **`capture`**: pushes commits (and transcripts committed to the repo) to
  VibeHub. Needs a VibeHub token.

`mode: auto` (the default) uses `pr-context` for an open or updated pull
request and `capture` for everything else.

## PR context

`vb pr-context install` writes this workflow for you:

```yaml
# .github/workflows/vibehub-pr-context.yml
name: VibeHub PR context
on:
  pull_request:
    types: [opened, synchronize, reopened]
permissions:
  contents: read
  pull-requests: write
jobs:
  ai-context:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: aw3-technology/vibehub-plugins/action@main
        with:
          mode: pr-context
          # require-context: "true"  # fail when a commit has no AI context
          # show-prompts: auto       # hidden on public repos unless "true"
          # comment: "false"         # job summary only
```

The notes have to reach GitHub: run `vb notes push`, or let the pre-push hook
push them (`vb pr-context install` turns that on). On a pull request from a
fork the token is read-only, so the summary goes to the job summary instead
of a comment. Outputs: `with-context` (count) and `missing` (SHAs).

## Capture mode


1. Create a token in VibeHub (**Settings → API tokens**) and save it as a
   repository secret named `VIBEHUB_TOKEN`.
2. Add a workflow:

```yaml
# .github/workflows/vibehub.yml
name: VibeHub
on:
  push:
    branches: [main]

jobs:
  capture:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # the action runs `git show` on every pushed commit
      - uses: ./action # from this repo; elsewhere: <owner>/<repo>/action@<ref>
        with:
          vibehub-token: ${{ secrets.VIBEHUB_TOKEN }}
          # project-name: my-app        # default: the repository name
          # transcripts: .vibehub/**    # default
```

To capture only merged pull requests instead of every push:

```yaml
on:
  pull_request:
    types: [closed]
```

The action captures `pull_request.merge_commit_sha` when the PR was merged and
does nothing otherwise. Any other event (e.g. `workflow_dispatch`) captures
`GITHUB_SHA`.

## Inputs

| Input           | Default                  | Purpose                                                                                                              |
| --------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `mode`            | `auto`                   | `pr-context`, `capture`, or `auto` (pr-context for open PRs, capture otherwise).                                     |
| `github-token`    | `${{ github.token }}`    | pr-context: token used to comment. Needs `pull-requests: write`.                                                     |
| `require-context` | `false`                  | pr-context: `true` fails the check when a PR commit has no AI context.                                               |
| `show-prompts`    | `auto`                   | pr-context: prompts are shown on private repos and hidden on public ones; `true`/`false` to force. This hides them in the comment only: on a public repo pushed notes are readable by anyone, so `vb pr-context install` won't auto-push them there without `--allow-public`. |
| `comment`         | `true`                   | pr-context: `false` writes only the job summary.                                                                     |
| `vibehub-token` | (capture mode)           | API token, e.g. `${{ secrets.VIBEHUB_TOKEN }}`.                                                                      |
| `api-url`       | `https://www.vibehub.co` | Change only for a self-hosted instance.                                                                              |
| `project-id`    |                          | Capture into this project id. Wins over `project-name`.                                                              |
| `project-name`  | repository name          | Project to create or reuse by name (idempotent server-side).                                                         |
| `transcripts`   | `.vibehub/**`            | Globs (comma/newline separated) for committed transcript files. `**` spans directories, `*`/`?` stay in one segment. |
| `source`        | `other`                  | Conversation `source` when a transcript doesn't set one.                                                             |
| `replace`       | `false`                  | `true` overwrites commits VibeHub already has, dropping their stored transcript.                                     |

Outputs: `project-id`, `captured` (count) and `shas` (comma-separated).

## Transcript files

For each captured commit, the action looks at the files that commit added or
modified (deletions are ignored), keeps the ones matching `transcripts`, and
reads them at that commit (`git show <sha>:<path>`). Two formats are read; any
other file is skipped with a log line:

- `*.json` — either a conversation object, the same shape
  `POST /api/cli/commits` takes as `conversation`
  (`{ "source": "claude-code", "model": "…", "messages": [ … ] }`), or a bare
  array of messages.
- `*.jsonl` — one message per line.

A message is `{ "role": "user" | "assistant" | "tool" | "system", "content": "…", "toolName"?, "timestamp"? }`.
Messages with other roles are dropped. When one commit touches several
transcript files their messages are concatenated, in the order git lists the
files, into one conversation. Files over 5 MB are skipped.

## Behaviour worth knowing

- **Idempotent.** VibeHub dedupes commits on `(project, sha)`. A commit that
  was already captured (by `vb`, the editor extension, or an earlier run) is
  left as it is and reported as "already captured"; its transcript is not
  replaced unless you set `replace: true`.
- **Shallow clones.** With the default `fetch-depth: 1`, older commits in a
  multi-commit push aren't on disk. The action then sends what the event
  payload has (message, author, timestamp) without a diff and logs a warning.
  Use `fetch-depth: 0`.
- **Merges** are diffed against their first parent, so a merge commit's diff
  is what it brought into the branch.
- Diffs over ~1.4 MB are truncated, matching the server's clamp.
- The run fails if any commit fails to capture; the others are still sent.

## Why there's a `vendor/` folder (no build step)

A JavaScript action runs straight from the checked-out files: GitHub doesn't
run `npm install` for it, and the repo-relative `sdk/` isn't reachable when
the action is used from another repository. So the action has no npm
dependencies at all:

- `action/vendor/vibehub-sdk.mjs` is a byte-for-byte copy of
  `sdk/src/index.js` (the SDK has no dependencies of its own).
- `index.mjs` and `lib/capture.mjs` import only Node built-ins and files
  inside `action/`.

After changing the SDK, re-sync the copy:

```bash
node action/scripts/sync-sdk.mjs          # copy sdk/src/index.js in
node action/scripts/sync-sdk.mjs --check  # exit 1 if stale
```

`tests/action/sdk-sync.test.mjs` fails in CI when the copy is stale.

`runs.using` is `node24`. GitHub-hosted runners support it; a self-hosted
runner needs a release recent enough to know `node24`.

## Layout

| Path                     | Role                                                          |
| ------------------------ | ------------------------------------------------------------- |
| `action.yml`             | Inputs, outputs, runtime.                                     |
| `index.mjs`              | Entry: reads the event file, runs git, builds the SDK client. |
| `lib/capture.mjs`        | The logic, with the event, git runner and client injected.    |
| `vendor/vibehub-sdk.mjs` | Vendored `vibehub-sdk`.                                      |
| `scripts/sync-sdk.mjs`   | Re-vendors the SDK.                                           |

Tests live in `tests/action/` and use a fake git runner and a fake client;
nothing touches the network.
