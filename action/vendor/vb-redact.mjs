// Scrub secrets and personal data out of transcript text before it is
// published. Pure and isomorphic (no Node APIs), so one set of rules runs on
// the server at ingest (src/lib/commits/redaction.js, marketplace listings)
// and in the browser for /tools/claude-code-transcript-redactor, which uses
// the per-type toggles, redactJsonl() and findSecrets() at the bottom.
//
// Each match is replaced with `[REDACTED:<type>]`; the placeholder contains no
// characters any rule matches, so redacting twice is a no-op. Every finding is
// reported with a short, non-reversible preview (first 4 characters + length)
// so the owner can see what was removed without the report itself leaking the
// value.
//
// Rules aim for high precision: provider keys are matched on their documented
// prefixes, generic `SECRET=…` assignments only for UPPER_SNAKE names, and
// obvious placeholders (`your-key-here`, `${TOKEN}`, `password`, `xxxx`, AWS's
// documented EXAMPLE keys) are left alone. Code identifiers that merely look
// key-ish (`sk-learn`, `icon@2x.png`, `git@github.com:org/repo`) don't match.
// See tests/lib/redact.test.js for the false-positive cases this guards.

export const PLACEHOLDER = (type) => `[REDACTED:${type}]`;

export const LABELS = {
  private_key: "Private key",
  aws_access_key: "AWS access key ID",
  aws_secret_key: "AWS secret access key",
  anthropic_key: "Anthropic API key",
  openai_key: "OpenAI API key",
  github_token: "GitHub token",
  gitlab_token: "GitLab token",
  bitbucket_token: "Bitbucket token",
  slack_token: "Slack token",
  slack_webhook: "Slack webhook URL",
  stripe_key: "Stripe secret key",
  google_api_key: "Google API key",
  npm_token: "npm token",
  huggingface_token: "Hugging Face token",
  sendgrid_key: "SendGrid API key",
  vibehub_token: "VibeHub API token",
  jwt: "JSON Web Token",
  bearer_token: "Bearer token in an Authorization header",
  connection_string: "Password in a connection string",
  secret_assignment: "Secret assigned to a variable",
  email: "Email address",
  home_path: "Home-directory username (paths and Claude Code project folders)",
};

// Values that are clearly not real secrets.
const PLACEHOLDER_VALUE =
  /^(?:\$|<|\[|\{|%|process\.env|os\.environ|env\.|getenv|secrets\.|your[-_]|my[-_]|example|changeme|change[-_]me|placeholder|redacted|dummy|sample|test|xxx|\*\*\*|\.\.\.|…|password|passw(?:or)?d|pass|secret|token|null|none|undefined|true|false)/i;

const isPlaceholderValue = (v) =>
  PLACEHOLDER_VALUE.test(v) || /^(.)\1+$/.test(v) || /EXAMPLE/i.test(v);

// A random-looking credential has mixed character classes; kebab-case words
// don't. Used where a prefix alone (`sk-`) is too common in ordinary text.
const looksRandom = (s) => /[0-9]/.test(s) && /[A-Z]/.test(s) && /[a-z]/.test(s);

// File extensions that `name@2x.png`-style asset names put where a TLD would be.
const FILE_EXT_TLD =
  /^(?:png|jpe?g|gif|svg|webp|avif|ico|bmp|tiff?|js|mjs|cjs|jsx|ts|tsx|css|scss|less|json|md|mdx|html?|xml|ya?ml|toml|lock|txt|log|py|rb|go|rs|java|kt|swift|sh|zip|gz|tgz|pdf|mp[34]|mov|wav|woff2?|ttf|otf|map)$/i;

// Documentation / reserved domains (RFC 2606) and SSH-remote users.
const EMAIL_ALLOW_DOMAIN = /(?:^|\.)(?:example\.(?:com|org|net)|example|test|invalid|localhost)$/i;
const EMAIL_ALLOW_LOCAL = /^(?:git|hg|ssh|ubuntu|ec2-user)$/i;

// Directory names under /Users or /home that aren't a person's name.
const NON_PERSONAL_HOME = new Set([
  "shared",
  "runner", // GitHub Actions
  "ubuntu",
  "ec2-user",
  "node",
  "vscode",
  "codespace",
  "user",
  "username",
  "you",
  "me",
  "name",
  "yourname",
  "your-name",
  "your_username",
  "default",
  "public",
  "guest",
  "all users",
  "default user",
]);

// Order matters: specific credentials before the generic rules, so a key
// inside `API_KEY=sk-…` is reported as the provider key, and secrets before
// emails/paths so a connection string isn't half-eaten by the email rule.
const RULES = [
  {
    type: "private_key",
    re: /-----BEGIN ((?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?-----END \1-----/g,
  },
  {
    // https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_identifiers.html#identifiers-unique-ids
    type: "aws_access_key",
    re: /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}\b/g,
    skip: (m) => /EXAMPLE/.test(m),
  },
  {
    type: "aws_secret_key",
    re: /(aws_?secret(?:_?access)?_?key["']?\s*[:=]\s*["']?)([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])/gi,
    group: 2,
    skip: (m) => /EXAMPLE/.test(m),
  },
  { type: "anthropic_key", re: /\bsk-ant-(?:api|admin|oat|ort)\d{2}-[A-Za-z0-9_-]{20,}/g },
  {
    type: "openai_key",
    re: /\bsk-(?:proj-|svcacct-|admin-|None-)?[A-Za-z0-9_-]{20,}/g,
    skip: (m) => !looksRandom(m.slice(3)),
  },
  {
    // https://github.blog/engineering/platform-security/behind-githubs-new-authentication-token-formats/
    type: "github_token",
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,251}|github_pat_[A-Za-z0-9_]{22,255})\b/g,
  },
  { type: "gitlab_token", re: /\bgl(?:pat|dt|rt|ptt|ft|cbt|oas)-[A-Za-z0-9_-]{20,}\b/g },
  { type: "bitbucket_token", re: /\bATBB[A-Za-z0-9_=.-]{28,}\b/g },
  { type: "slack_token", re: /\bxox[abposre]-[A-Za-z0-9-]{10,}\b/g },
  {
    type: "slack_webhook",
    re: /https:\/\/hooks\.slack\.com\/(?:services|workflows)\/[A-Za-z0-9/_-]{20,}/g,
  },
  { type: "stripe_key", re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { type: "google_api_key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { type: "npm_token", re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { type: "huggingface_token", re: /\bhf_[A-Za-z0-9]{34,}\b/g },
  { type: "sendgrid_key", re: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g },
  { type: "vibehub_token", re: /\bvbh_[A-Za-z0-9_-]{24,}/g },
  {
    type: "jwt",
    re: /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{10,}/g,
  },
  {
    // `Authorization: Bearer <token>` with an opaque token (a JWT is caught,
    // and labelled, by the rule above).
    type: "bearer_token",
    re: /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{16,})/g,
    group: 2,
    skip: isPlaceholderValue,
  },
  {
    // scheme://user:password@host — only the password is replaced, so the
    // reader still sees which database or service it was.
    type: "connection_string",
    re: /\b([a-z][a-z0-9+.-]{1,30}:\/\/[^\s:@/?#'"`]+:)([^\s@/?#'"`]+)(@)/gi,
    group: 2,
    skip: (pw) => isPlaceholderValue(pw) || pw.startsWith("[REDACTED"),
  },
  {
    // UPPER_SNAKE env-style assignment at line start: `export API_TOKEN=abc…`.
    // The key runs are bounded ({0,64}): unbounded ones backtrack
    // quadratically on long runs like TOKENTOKEN… with no `=` (ReDoS).
    type: "secret_assignment",
    // Optional prefix for tool output: `grep -rn` (`.env.local:3:`), `grep -r`
    // (`.env:`), and line-numbered reads (`  12\t`, `  12→`).
    re: /^(\s*(?:[^\s:=]+:(?:\d+[:-])?|\d+(?:\t|→|:)\s*)?(?:export\s+)?[A-Z0-9_]{0,64}(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CLIENT_?SECRET)[A-Z0-9_]{0,64}\s*=\s*["']?)([^\s"'`$(){}]{8,})/gm,
    group: 2,
    skip: isPlaceholderValue,
  },
  {
    // Quoted value on an UPPER_SNAKE key anywhere: `"API_KEY": "abc…"`, `TOKEN = 'abc…'`
    type: "secret_assignment",
    re: /(\b[A-Z0-9_]{0,64}(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY)[A-Z0-9_]{0,64}["']?\s*[:=]\s*["'])([^\s"'`]{8,})(?=["'])/g,
    group: 2,
    skip: isPlaceholderValue,
  },
  {
    type: "email",
    re: /(^|[^A-Za-z0-9._%+\-/])([A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+([A-Za-z]{2,24})))\b/g,
    group: 2,
    skip: (_m, groups) => {
      const [, , addr, domain, tld] = groups;
      const local = addr.slice(0, addr.indexOf("@"));
      return (
        FILE_EXT_TLD.test(tld) || EMAIL_ALLOW_DOMAIN.test(domain) || EMAIL_ALLOW_LOCAL.test(local)
      );
    },
  },
  {
    // /Users/<name>/…, /home/<name>/…, C:\Users\<name>\… (also JSON-escaped
    // `C:\\Users\\<name>` and forward-slash `C:/Users/<name>`).
    type: "home_path",
    re: /((?:^|[^A-Za-z0-9_.-])(?:\/Users\/|\/home\/|[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)))([^\s/\\:"'`<>|*?]+)/g,
    group: 2,
    skip: (name) =>
      NON_PERSONAL_HOME.has(name.toLowerCase()) ||
      /^[$%<{[~]/.test(name) ||
      name.startsWith("[REDACTED"),
  },
  {
    // Claude Code names project folders after the path with "/" turned into
    // "-": ~/.claude/projects/-Users-ada-code-app.
    type: "home_path",
    re: /((?:^|[/\\"'\s])-(?:Users|home)-)([A-Za-z0-9_]+)(?=-)/g,
    group: 2,
    skip: (name) => NON_PERSONAL_HOME.has(name.toLowerCase()),
  },
];

const preview = (s) => `${s.slice(0, 4)}… (${s.length} chars)`;

// Rules whose type is in `enabled` (an array of types; null/undefined = all).
const activeRules = (enabled) => (enabled ? RULES.filter((r) => enabled.includes(r.type)) : RULES);

// The value a match would redact and where it starts within the match, or
// null when the rule's skip() keeps it.
function matchedValue(rule, args) {
  const match = args[0];
  // replace()/matchAll pass (match, g1..gN, offset, …); keep the groups only.
  const end = args.findIndex((a) => typeof a === "number");
  const groups = end === -1 ? Array.from(args) : args.slice(0, end);
  if (!rule.group) return rule.skip?.(match, groups) ? null : { value: match, at: 0 };
  const value = groups[rule.group];
  if (!value || rule.skip?.(value, groups)) return null;
  // Every rule's leading groups are contiguous from the start of the match,
  // so the target group begins after their combined length.
  let at = 0;
  for (let g = 1; g < rule.group; g++) at += (groups[g] ?? "").length;
  return { value, at };
}

function applyRule(rule, text, findings) {
  rule.re.lastIndex = 0;
  return text.replace(rule.re, (...args) => {
    const match = args[0];
    const hit = matchedValue(rule, args);
    if (!hit) return match;
    findings?.push({ type: rule.type, preview: preview(hit.value) });
    return match.slice(0, hit.at) + PLACEHOLDER(rule.type) + match.slice(hit.at + hit.value.length);
  });
}

// Redact one string. Returns { text, findings: [{ type, preview }] }.
// `enabled` limits it to some types (the client tool's toggles).
export function redactText(input, enabled) {
  if (typeof input !== "string" || !input) return { text: input ?? "", findings: [] };
  let text = input;
  const findings = [];
  for (const rule of activeRules(enabled)) text = applyRule(rule, text, findings);
  return { text, findings };
}

const MAX_REPORTED_FINDINGS = 200;

// Redact a message list ({ role, content, … }). Returns the scrubbed copies
// plus a report: { total, counts: { type: n }, findings: [{ type, sequence,
// preview }] } where `sequence` is the message index plus `startSequence`.
// `types` limits it to some rule types (null = all), e.g. SECRET_TYPES.
export function redactMessages(messages, { startSequence = 0, types = null } = {}) {
  const report = emptyReport();
  const out = (messages || []).map((m, i) => {
    if (!m || m.content == null) return m;
    // Non-string content (outside the documented contract) is stored via
    // String() later; scrub the same text it will become.
    const content =
      typeof m.content === "string"
        ? m.content
        : typeof m.content === "object"
          ? JSON.stringify(m.content)
          : String(m.content);
    const { text, findings } = redactText(content, types);
    if (!findings.length) return content === m.content ? m : { ...m, content };
    addFindings(report, findings, startSequence + i);
    return { ...m, content: text };
  });
  return { messages: out, report };
}

export function emptyReport() {
  return { total: 0, counts: {}, findings: [] };
}

export function addFindings(report, findings, sequence = null) {
  for (const f of findings) {
    report.total++;
    report.counts[f.type] = (report.counts[f.type] || 0) + 1;
    if (report.findings.length < MAX_REPORTED_FINDINGS) {
      report.findings.push({ type: f.type, sequence, preview: f.preview });
    }
  }
  return report;
}

export function mergeReports(a, b) {
  const out = {
    total: (a?.total || 0) + (b?.total || 0),
    counts: { ...(a?.counts || {}) },
    findings: [...(a?.findings || []), ...(b?.findings || [])].slice(0, MAX_REPORTED_FINDINGS),
  };
  for (const [k, v] of Object.entries(b?.counts || {})) out.counts[k] = (out.counts[k] || 0) + v;
  return out;
}

// "OpenAI API key (2), Email address (1)" — for CLI output and banners.
export function describeReport(report) {
  if (!report?.total) return "";
  return Object.entries(report.counts)
    .sort((x, y) => y[1] - x[1])
    .map(([type, n]) => `${LABELS[type] || type} (${n})`)
    .join(", ");
}

// Personal data (who you are, where your files live) as opposed to
// credentials. Captures headed for a private project keep it — only the owner
// reads them — while credentials are removed from every capture.
export const PERSONAL_TYPES = ["email", "home_path"];

// Every credential rule: what the server strips from all captured
// transcripts before storage, public or not.
export const SECRET_TYPES = [...new Set(RULES.map((r) => r.type))].filter(
  (t) => !PERSONAL_TYPES.includes(t)
);

// ---- client tool (/tools/claude-code-transcript-redactor) ----

// One toggle per type, in rule order.
export const REDACTION_RULES = [...new Set(RULES.map((r) => r.type))].map((id) => ({
  id,
  label: LABELS[id] || id,
}));

export const DEFAULT_RULE_IDS = REDACTION_RULES.map((r) => r.id);

const FINDINGS_LIMIT = 200;

function redactValue(value, enabled, counts, findings) {
  if (typeof value === "string") {
    if (findings.length < FINDINGS_LIMIT)
      findings.push(...findSecrets(value, enabled, { limit: FINDINGS_LIMIT - findings.length }));
    const r = redactText(value, enabled);
    for (const f of r.findings) counts[f.type] = (counts[f.type] || 0) + 1;
    return r.text;
  }
  if (Array.isArray(value)) return value.map((v) => redactValue(v, enabled, counts, findings));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, enabled, counts, findings);
    return out;
  }
  return value;
}

// Redact a Claude Code .jsonl file record by record, so the output is still a
// valid session file the transcript viewer (or Claude Code) can open. Lines
// that are not JSON are redacted as plain text. Returns { text, counts: { type:
// n }, findings (first 200, for the preview), total }.
export function redactJsonl(raw, enabled = DEFAULT_RULE_IDS) {
  const counts = {};
  const findings = [];
  const out = String(raw)
    .split(/\r?\n/)
    .map((line) => {
      if (!line.trim()) return line;
      try {
        return JSON.stringify(redactValue(JSON.parse(line), enabled, counts, findings));
      } catch {
        return redactValue(line, enabled, counts, findings);
      }
    });
  return {
    text: out.join("\n"),
    counts,
    findings,
    total: Object.values(counts).reduce((a, b) => a + b, 0),
  };
}

// Findings for the preview: each match with a little surrounding context and
// a masked form of the value, so the page never re-displays a full secret.
// Rules run in order on the progressively redacted text, exactly as in
// redactText(), so a value is reported once, under the same type.
export function findSecrets(text, enabled = DEFAULT_RULE_IDS, { limit = 200, context = 30 } = {}) {
  const found = [];
  if (typeof text !== "string") return found;
  let cur = text;
  for (const rule of activeRules(enabled)) {
    for (const m of cur.matchAll(new RegExp(rule.re.source, rule.re.flags))) {
      const hit = matchedValue(rule, m);
      if (!hit) continue;
      if (found.length >= limit) return found;
      const at = m.index + hit.at;
      const end = at + hit.value.length;
      found.push({
        rule: rule.type,
        label: LABELS[rule.type] || rule.type,
        masked: maskSecret(hit.value),
        // Context is redacted too, so a neighbouring secret isn't shown.
        before: redactText(cur.slice(Math.max(0, at - context), at), enabled).text,
        after: redactText(cur.slice(end, Math.min(cur.length, end + context)), enabled).text,
      });
    }
    cur = applyRule(rule, cur, null);
  }
  return found;
}

export function maskSecret(s) {
  const str = String(s);
  if (str.length <= 8) return "•".repeat(str.length);
  return `${str.slice(0, 4)}${"•".repeat(Math.min(12, str.length - 6))}${str.slice(-2)}`;
}
