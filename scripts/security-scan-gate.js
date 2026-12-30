const fs = require("fs")
const path = require("path")

const MARKER = "<!-- artsy-security-scan -->"
const OSV_MIN_CVSS = 7.0
const MAX_COMMENT_FINDINGS = 50
const MAX_COMMENT_CHARS = 60000
const MAX_UNSCORED_IN_COMMENT = 10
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
  if (!report || !Array.isArray(report.results)) {
    throw new Error("Invalid Semgrep report: missing results array")
  }
  // Semgrep already dropped findings present at --baseline-commit.
  return report.results.map(r => ({
    tool: "Semgrep",
    where: `${r.path}:${r.start?.line ?? "?"}`,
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

function parseCvssScore(rawSeverity) {
  if (rawSeverity === null || rawSeverity === undefined) return null
  const text = String(rawSeverity).trim()
  if (!text) return null
  const parsed = Number.parseFloat(text)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Map (sourcePath, lowercase package name, first vuln id) -> { sourcePath,
 * packageName, vid, where, score }. Versions differ per lockfile, so version
 * is omitted from the key while sourcePath is kept so monorepos detect the
 * same vuln introduced in a second lockfile. `score` is `null` when
 * `max_severity` is missing, empty, or non-numeric. `malware` marks groups
 * with a MAL- id or alias.
 */
function osvGroups(report, rootPrefix = "/src/") {
  if (!report || !Array.isArray(report.results)) {
    throw new Error("Invalid OSV report: missing results array")
  }
  const out = new Map()
  for (const result of report.results) {
    const rawPath = (result.source && result.source.path) || ""
    const sourcePath = stripRootPrefix(rawPath, rootPrefix)
    for (const pkg of result.packages || []) {
      const name = pkg.package.name
      const version = pkg.package.version || ""
      for (const group of pkg.groups || []) {
        const ids = group.ids || []
        if (ids.length === 0) continue
        const score = parseCvssScore(group.max_severity)
        const packageName = name.toLowerCase()
        const vid = ids[0]
        const malware = [...ids, ...(group.aliases || [])].some(id =>
          id.startsWith("MAL-")
        )
        const key = JSON.stringify([sourcePath, packageName, vid])
        const where = sourcePath
          ? `${name}@${version} (${sourcePath})`
          : `${name}@${version}`
        const existing = out.get(key)
        if (
          !existing ||
          (score !== null &&
            (existing.score === null || score > existing.score))
        ) {
          out.set(key, { sourcePath, packageName, vid, where, score })
        }
        if (malware) out.get(key).malware = true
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

function analyzeOsv(head, base, rootPrefix = "/src/") {
  const baseGroups = osvGroups(base, rootPrefix)
  const headEntries = Array.from(osvGroups(head, rootPrefix).entries()).sort(
    ([, a], [, b]) =>
      compareLex(a.sourcePath, b.sourcePath) ||
      compareLex(a.packageName, b.packageName) ||
      compareLex(a.vid, b.vid)
  )

  const findings = []
  const unscored = []
  for (const [key, entry] of headEntries) {
    if (baseGroups.has(key)) continue
    if (entry.malware) {
      findings.push({
        tool: "OSV",
        where: entry.where,
        what: entry.vid,
        severity: "malware",
      })
    } else if (entry.score === null) {
      unscored.push({
        tool: "OSV",
        where: entry.where,
        what: entry.vid,
        severity: "unscored",
      })
    } else if (entry.score >= OSV_MIN_CVSS) {
      findings.push({
        tool: "OSV",
        where: entry.where,
        what: entry.vid,
        severity: `CVSS ${formatCvss(entry.score)}`,
      })
    }
  }
  return { findings, unscored }
}

function osvFindings(head, base, rootPrefix = "/src/") {
  return analyzeOsv(head, base, rootPrefix).findings
}

function betterleaksFindings(report) {
  if (!report || !Array.isArray(report.findings)) {
    throw new Error("Invalid Betterleaks report: missing findings array")
  }
  if (!report.scan || report.scan.state !== "complete") {
    const state = report.scan ? report.scan.state : "missing"
    throw new Error(
      `Incomplete Betterleaks scan (scan.state=${state}); failing closed`
    )
  }
  // Scanned range is merge-base..HEAD, so every hit is new. Values are redacted.
  return report.findings.map(f => {
    const commit = ((f.attributes && f.attributes["git.sha"]) || "").slice(0, 7)
    const item = {
      tool: "Betterleaks",
      where: `${f.location?.path ?? "?"}:${f.location?.start_line ?? "?"}`,
      what: f.rule_id,
      severity: "secret",
      fingerprint: f.match?.fingerprint || "",
    }
    if (commit) {
      item.commit = commit
    }
    return item
  })
}

/**
 * A merge commit is diffed against its first parent, so merging the base branch
 * "adds" the base branch's secrets. Drop merge-commit hits whose value is
 * already in the merge base tree. Both files exist only when the PR has merges.
 */
function dropInheritedSecrets(report, reportsDir) {
  const listPath = path.join(reportsDir, "merge-commits.txt")
  if (!fs.existsSync(listPath)) return report
  const merges = new Set(fs.readFileSync(listPath, "utf8").split(/\s+/))
  const base = loadReport(path.join(reportsDir, "betterleaks-base.json"))
  betterleaksFindings(base) // fail closed on an incomplete base scan
  const old = new Set(base.findings.map(f => f.match?.fingerprint))
  const findings = report.findings?.filter(
    f =>
      !(
        merges.has(f.attributes?.["git.sha"]) &&
        f.match?.fingerprint &&
        old.has(f.match.fingerprint)
      )
  )
  return { ...report, findings }
}

function mdCode(value) {
  return String(value)
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "'")
}

function shortSha(headSha) {
  return headSha ? String(headSha).trim().slice(0, 7) : ""
}

function truncateText(value, maxLen) {
  const s = String(value)
  if (s.length <= maxLen) return s
  return `${s.slice(0, Math.max(0, maxLen - 1))}…`
}

function formatUnscoredNote(unscoredOsv) {
  if (!unscoredOsv || unscoredOsv.length === 0) return ""
  const shown = unscoredOsv
    .slice(0, MAX_UNSCORED_IN_COMMENT)
    .map(
      u =>
        `\`${mdCode(truncateText(u.what, 80))}\` (\`${mdCode(truncateText(u.where, 120))}\`)`
    )
    .join(", ")
  const more =
    unscoredOsv.length > MAX_UNSCORED_IN_COMMENT
      ? ` (+${unscoredOsv.length - MAX_UNSCORED_IN_COMMENT} more in GitHub Actions logs)`
      : ""
  return `\n\n_Note: ${unscoredOsv.length} new unscored OSV advisory(ies) (no CVSS score, non-blocking): ${shown}${more}._`
}

function render(
  findings,
  { headSha = "", unscoredOsv = [], semgrepErrors = 0 } = {}
) {
  const sha = shortSha(headSha)
  const shaSuffix = sha ? ` (\`${mdCode(sha)}\`)` : ""
  const errorNote = semgrepErrors
    ? `\n\n_Note: Semgrep reported ${semgrepErrors} error(s) (parse errors or rule timeouts), so some code may not have been scanned. See the GitHub Actions logs._`
    : ""
  const notes = errorNote + formatUnscoredNote(unscoredOsv)

  if (findings.length === 0) {
    return `${MARKER}\n**Security scan:** no new findings${shaSuffix}.${notes}`
  }

  const header =
    `${MARKER}\n**Security scan:** ${findings.length} new finding(s) in this PR${shaSuffix}.\n\n` +
    "| Tool | Where | Rule / ID | Severity |\n|---|---|---|---|\n"
  const footer =
    "\n\nOverrides: `# nosemgrep: <rule> -- <reason>`, an `[[IgnoredVulns]]` entry with " +
    "`effectiveUntil` and `reason` in `osv-scanner.toml`, or the fingerprint in `.betterleaksignore`."

  const rows = []
  // Reserve space for overflow notice.
  let used = header.length + notes.length + footer.length + 120
  for (const f of findings.slice(0, MAX_COMMENT_FINDINGS)) {
    let where = `\`${mdCode(f.where)}\``
    if (f.commit) {
      where += ` (\`${mdCode(f.commit)}\`)`
    }
    let row = `| ${mdCode(f.tool)} | ${where} | \`${mdCode(f.what)}\` | ${mdCode(f.severity)} |`
    const maxRowLen = MAX_COMMENT_CHARS - used - 1
    if (row.length > maxRowLen) {
      if (rows.length > 0) {
        break
      }
      const commitPart = f.commit ? ` (\`${mdCode(f.commit)}\`)` : ""
      row = `| ${mdCode(f.tool)} | \`${truncateText(mdCode(f.where), 200)}\`${commitPart} | \`${truncateText(mdCode(f.what), 200)}\` | ${truncateText(mdCode(f.severity), 64)} |`
      if (row.length > maxRowLen && maxRowLen > 10) {
        row = truncateText(row, maxRowLen)
      }
    }
    rows.push(row)
    used += row.length + 1
  }

  const omitted = findings.length - rows.length
  const overflow = omitted
    ? `\n\n_…and ${omitted} more finding(s); see GitHub Actions logs for the full list._`
    : ""
  return `${header}${rows.join("\n")}${overflow}${notes}${footer}`
}

function isBotComment(comment) {
  return comment.user?.login === "github-actions[bot]"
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

  const latest = matchingBotComments[matchingBotComments.length - 1]
  if (latest) {
    if (latest.body === text) {
      return { action: "unchanged", commentId: latest.id }
    }
    try {
      await github.rest.issues.updateComment({
        owner,
        repo,
        comment_id: latest.id,
        body: text,
      })
      return { action: "updated", commentId: latest.id }
    } catch (error) {
      if (!error || (error.status !== 403 && error.status !== 404)) {
        throw error
      }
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

async function reportFailure({ github, context, core, headSha = "" }) {
  const sha = shortSha(headSha)
  const onSha = sha ? ` on \`${mdCode(sha)}\`` : ""
  const text = `${MARKER}\n**Security scan:** scan failed${onSha} — see GitHub Actions logs.`
  try {
    return await upsertComment({ github, context, text })
  } catch (error) {
    core.warning(`PR failure comment failed: ${error?.message ?? error}`)
    return { action: "failed" }
  }
}

async function runGate({
  github,
  context,
  core,
  reportsDir = DEFAULT_REPORTS_DIR,
  mode = "warn",
  headSha = "",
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

  const semgrepErrors = Array.isArray(semgrep.errors) ? semgrep.errors : []
  if (semgrepErrors.length > 0) {
    const paths = [...new Set(semgrepErrors.map(e => e.path).filter(Boolean))]
    core.warning(
      `Semgrep reported ${semgrepErrors.length} error(s) (parse errors or rule timeouts).${paths.length ? ` ${paths.slice(0, 20).join(", ")}` : ""}`
    )
  }

  const { findings: osvBlocking, unscored: unscoredOsv } = analyzeOsv(
    osvHead,
    osvBase
  )
  for (const u of unscoredOsv) {
    core.warning(
      `Unscored OSV advisory (non-blocking): ${u.what} in ${u.where}`
    )
  }

  const findings = [
    ...semgrepFindings(semgrep),
    ...osvBlocking,
    ...betterleaksFindings(dropInheritedSecrets(betterleaks, reportsDir)),
  ]

  if (findings.length > 0) {
    core.startGroup(`All security scan findings (${findings.length})`)
    for (const f of findings) {
      const parts = [`[${f.tool}]`, f.where, f.what, f.severity]
      if (f.commit) parts.push(`commit=${f.commit}`)
      if (f.fingerprint) parts.push(`fingerprint=${f.fingerprint}`)
      core.info(parts.join(" | "))
    }
    core.endGroup()
  }

  const text = render(findings, {
    headSha,
    unscoredOsv,
    semgrepErrors: semgrepErrors.length,
  })
  core.info(text)

  try {
    await upsertComment({ github, context, text })
    if (typeof core.setOutput === "function") {
      core.setOutput("commented", "true")
    }
  } catch (error) {
    core.warning(`PR comment failed: ${error?.message ?? error}`)
  }

  if (findings.length > 0 && mode === "block") {
    core.setFailed(`Security scan found ${findings.length} new finding(s).`)
  }

  return { findings, unscoredOsv, text }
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
  analyzeOsv,
  osvFindings,
  betterleaksFindings,
  mdCode,
  shortSha,
  render,
  isBotComment,
  upsertComment,
  reportFailure,
  runGate,
}
