// Entry point for the VibeHub GitHub Action (runs.main in action.yml).
// Wires the real environment — event payload file, git in the checkout, the
// vendored SDK — into the injectable core in ./lib/capture.mjs.
import { execFile } from "node:child_process";
import { readFileSync, appendFileSync } from "node:fs";
import { createClient } from "./vendor/vibehub-sdk.mjs";
import { readInputs, runCapture } from "./lib/capture.mjs";
import { pickMode, readPrInputs, runPrContext } from "./lib/prContext.mjs";

const env = process.env;

function git(args) {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd: env.GITHUB_WORKSPACE || process.cwd(), maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err)
          reject(
            new Error(
              String(stderr || err.message)
                .trim()
                .split("\n")[0]
            )
          );
        else resolve(stdout);
      }
    );
  });
}

function setOutput(name, value) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

async function github(token, method, path, body) {
  const res = await fetch(`${env.GITHUB_API_URL || "https://api.github.com"}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "vibehub-github-action/0.2.0",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`GitHub ${method} ${path} → ${res.status}`);
  return res.status === 204 ? null : res.json();
}

async function main() {
  let event = {};
  if (env.GITHUB_EVENT_PATH) event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const mode = pickMode(env.INPUT_MODE, env.GITHUB_EVENT_NAME, event);

  if (mode === "pr-context") {
    const inputs = readPrInputs(env);
    const result = await runPrContext({
      event,
      inputs,
      git,
      github: (method, path, body) => github(inputs.githubToken, method, path, body),
      log: (line) => console.log(line),
      summary: (md) =>
        env.GITHUB_STEP_SUMMARY && appendFileSync(env.GITHUB_STEP_SUMMARY, md + "\n"),
    });
    setOutput("with-context", String(result.withContext));
    setOutput("missing", result.missing.join(","));
    if (result.failed) process.exitCode = 1;
    return;
  }

  const inputs = readInputs(env);
  if (!inputs.token) throw new Error("vibehub-token is required in capture mode");

  const client = createClient({
    apiUrl: inputs.apiUrl,
    token: inputs.token,
    userAgent: "vibehub-github-action/0.2.0",
  });

  const result = await runCapture({
    eventName: env.GITHUB_EVENT_NAME,
    event,
    env,
    git,
    client,
    log: (line) => console.log(line),
  });

  setOutput("project-id", result.projectId || "");
  setOutput("captured", String(result.captured.length));
  setOutput("shas", result.captured.map((c) => c.sha).join(","));
  if (result.failed.length) {
    throw new Error(`${result.failed.length} commit(s) failed to capture`);
  }
}

main().catch((e) => {
  console.log(`::error::${e.message}`);
  process.exitCode = 1;
});
