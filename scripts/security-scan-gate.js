const fs = require("fs")
const path = require("path")

const MARKER = "<!-- artsy-security-scan -->"
const OSV_MIN_CVSS = 7.0
const MAX_COMMENT_FINDINGS = 50
const MAX_COMMENT_CHARS = 60000
const DEFAULT_REPORTS_DIR = "/tmp/security-scan-reports"
const VALID_MODES = new Set(["warn", "block"])

/**
 * Load and parse a JSON report file. Fails closed on missing, unreadable,
 * malformed, or non-object JSON so a broken scanner never passes silently.
 */
function loadReport(filePath) {
  const raw = fs.readFileSync(filePath, "utf8")
  const parsed = JSON.parse(raw)
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid report JSON in ${filePath}: expected an object`)
  }
  return parsed
}

function semgrepFindings(report) {
  // Semgrep already dropped findings present at --baseline-commit.
  return (report.results || []).map(r => ({
    tool: "Semgrep",
    where: `${r.path}:${r.start.line}`,
    what: r.check_id,
    severity: (r.extra && r.extra.severity) || "",
  }))
}

function stripRootPrefix(sourcePath, rootPrefix) {
  if (!sourcePath) return ""
  if (!rootPrefix) return sourcePath
  const trimmedRoot = rootPrefix.replace(/\/+$/, "")
  const prefixWithSlash = `${trimmedRoot}/`
  if (sourcePath.startsWith(prefixWithSlash)) {
    return sourcePath.slice(prefixWithSlash.length)
  }
  if (sourcePath === trimmedRoot) {
    return ""
  }
  return sourcePath
}

/**
 * Map (sourcePath, lowercase package name, first vuln id) -> { sourcePath,
 * packageName, vid, where, score }. Versions differ per lockfile, so version
 * is omitted from the key while sourcePath is kept so monorepos detect the
 * same vuln introduced in a second lockfile.
 */
function osvGroups(report, rootPrefix = "/src/") {
  const out = new Map()
  for (const result of report.results || []) {
    const rawPath = (result.source && result.source.path) || ""
    const sourcePath = stripRootPrefix(rawPath, rootPrefix)
    for (const pkg of result.packages || []) {
      const name = pkg.package.name
      const version = pkg.package.version || ""
      for (const group of pkg.groups || []) {
        const ids = group.ids || []
        if (ids.length === 0) continue
        const parsedScore = Number.parseFloat(group.max_severity ?? 0)
        const score = Number.isFinite(parsedScore) ? parsedScore : 0
        const packageName = name.toLowerCase()
        const vid = ids[0]
        const key = JSON.stringify([sourcePath, packageName, vid])
        const where = sourcePath
          ? `${name}@${version} (${sourcePath})`
          : `${name}@${version}`
        const existing = out.get(key)
        if (!existing || score > existing.score) {
          out.set(key, { sourcePath, packageName, vid, where, score })
        }
      }
    }
  }
  return out
}

function compareLex(a, b) {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function formatCvss(score) {
  return Number.isInteger(score) ? score.toFixed(1) : String(score)
}

function osvFindings(head, base, rootPrefix = "/src/") {
  const baseGroups = osvGroups(base, rootPrefix)
  const headEntries = Array.from(osvGroups(head, rootPrefix).entries()).sort(
    ([, a], [, b]) =>
      compareLex(a.sourcePath, b.sourcePath) ||
      compareLex(a.packageName, b.packageName) ||
      compareLex(a.vid, b.vid)
  )

  const findings = []
  for (const [key, entry] of headEntries) {
    if (entry.score >= OSV_MIN_CVSS && !baseGroups.has(key)) {
      findings.push({
        tool: "OSV",
        where: entry.where,
        what: entry.vid,
        severity: `CVSS ${formatCvss(entry.score)}`,
      })
    }
  }
  return findings
}

function betterleaksFindings(report) {
  // Scanned range is merge-base..HEAD, so every hit is new. Values are redacted.
  return (report.findings || []).map(f => {
    const commit = ((f.attributes && f.attributes["git.sha"]) || "").slice(0, 7)
    const item = {
      tool: "Betterleaks",
      where: `${f.location.path}:${f.location.start_line ?? "?"}`,
      what: f.rule_id,
      severity: "secret",
    }
    if (commit) {
      item.commit = commit
    }
    return item
  })
}

function mdCode(value) {
  return String(value)
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "'")
}

function render(findings) {
  if (findings.length === 0) {
    return `${MARKER}\n**Security scan:** no new findings.`
  }

  const header =
    `${MARKER}\n**Security scan:** ${findings.length} new finding(s) in this PR.\n\n` +
    "| Tool | Where | Rule / ID | Severity |\n|---|---|---|---|\n"
  const footer =
    "\n\nOverrides: `# nosemgrep: <rule> -- <reason>`, an `[[IgnoredVulns]]` entry with " +
    "`ignoreUntil` and `reason` in `osv-scanner.toml`, or the fingerprint in `.betterleaksignore`."

  const rows = []
  // Reserve space for overflow notice.
  let used = header.length + footer.length + 120
  for (const f of findings.slice(0, MAX_COMMENT_FINDINGS)) {
    let where = `\`${mdCode(f.where)}\``
    if (f.commit) {
      where += ` (\`${mdCode(f.commit)}\`)`
    }
    const row = `| ${mdCode(f.tool)} | ${where} | \`${mdCode(f.what)}\` | ${mdCode(f.severity)} |`
    if (rows.length > 0 && used + row.length + 1 > MAX_COMMENT_CHARS) {
      break
    }
    rows.push(row)
    used += row.length + 1
  }

  const omitted = findings.length - rows.length
  const overflow = omitted
    ? `\n\n_…and ${omitted} more finding(s); see GitHub Actions logs for the full list._`
    : ""
  return `${header}${rows.join("\n")}${overflow}${footer}`
}

function isBotComment(comment) {
  return (
    comment.user?.login === "github-actions[bot]" ||
    comment.user?.type === "Bot"
  )
}

async function upsertComment({ github, context, text }) {
  const { owner, repo } = context.repo
  const issueNumber =
    context.payload?.pull_request?.number ?? context.issue?.number
  if (!issueNumber) {
    return { action: "skipped" }
  }

  const comments = await github.paginate(github.rest.issues.listComments, {
    owner,
    repo,
    issue_number: issueNumber,
    per_page: 100,
  })

  const matchingBotComments = comments.filter(
    comment =>
      typeof comment.body === "string" &&
      comment.body.startsWith(MARKER) &&
      isBotComment(comment)
  )

  for (const existing of matchingBotComments) {
    if (existing.body === text) {
      return { action: "unchanged", commentId: existing.id }
    }
    try {
      await github.rest.issues.updateComment({
        owner,
        repo,
        comment_id: existing.id,
        body: text,
      })
      return { action: "updated", commentId: existing.id }
    } catch (error) {
      if (error && (error.status === 403 || error.status === 404)) {
        continue
      }
      throw error
    }
  }

  await github.rest.issues.createComment({
    owner,
    repo,
    issue_number: issueNumber,
    body: text,
  })
  return { action: "created" }
}

async function runGate({
  github,
  context,
  core,
  reportsDir = DEFAULT_REPORTS_DIR,
  mode = "warn",
}) {
  if (!VALID_MODES.has(mode)) {
    throw new Error(
      `Invalid security-scan mode "${mode}": expected "warn" or "block"`
    )
  }

  const semgrep = loadReport(path.join(reportsDir, "semgrep.json"))
  const osvHead = loadReport(path.join(reportsDir, "osv-head.json"))
  const osvBase = loadReport(path.join(reportsDir, "osv-base.json"))
  const betterleaks = loadReport(path.join(reportsDir, "betterleaks.json"))

  const findings = [
    ...semgrepFindings(semgrep),
    ...osvFindings(osvHead, osvBase),
    ...betterleaksFindings(betterleaks),
  ]

  const text = render(findings)
  core.info(text)

  try {
    await upsertComment({ github, context, text })
  } catch (error) {
    core.warning(`PR comment failed: ${error?.message ?? error}`)
  }

  if (findings.length > 0 && mode === "block") {
    core.setFailed(`Security scan found ${findings.length} new finding(s).`)
  }

  return { findings, text }
}

module.exports = {
  MARKER,
  OSV_MIN_CVSS,
  MAX_COMMENT_FINDINGS,
  MAX_COMMENT_CHARS,
  DEFAULT_REPORTS_DIR,
  loadReport,
  semgrepFindings,
  osvGroups,
  osvFindings,
  betterleaksFindings,
  mdCode,
  render,
  upsertComment,
  runGate,
}
