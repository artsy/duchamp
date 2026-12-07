import { execFileSync } from "child_process"
import * as fs from "fs"
import { FOOTER_SENTINEL, isReviewSummary } from "./post-review-summary"
import {
  CLAUDE_REVIEW_END,
  CLAUDE_REVIEW_START,
  claudeColumn,
  GEMINI_REVIEW_END,
  GEMINI_REVIEW_START,
  geminiReviewMarker,
  SIDE_BY_SIDE_MARKER,
  sideBySideTable,
  stripReviewFooter,
} from "./review-mode"

/**
 * For Gemini experiment PRs: posts Gemini's inline comments, then shows Claude's review
 * and Gemini's side by side. The table goes into Claude's summary comment, above its
 * footer, so the PR shows one review comment. The footer keeps Claude's stats and
 * marker, and the table keeps Claude's summary between its own markers, so re-reviews
 * still read it. When the workflow can't edit that comment (Claude posted it itself, as
 * claude[bot]) or there is none for this commit, the table posts as a comment of its own.
 */

export { SIDE_BY_SIDE_MARKER }

/**
 * Reviewers' text goes into a comment from the bot whose comments carry the review
 * markers, so it must not carry HTML comments of its own: one could pose as a marker.
 */
export const stripHtmlComments = (text: string): string =>
  text.replace(/<!--[\s\S]*?-->/g, "").replace(/<!--/g, "&lt;!--")

/** GitHub rejects comments over 65,536 characters; this leaves room for the table. */
export const MAX_COMMENT_CHARS = 60_000

/** One column's share when Claude and one other reviewer show. */
export const MAX_COLUMN_CHARS = MAX_COMMENT_CHARS / 2

const MAX_INLINE_LINE_CHARS = 200

/** Starts each inline comment Gemini posts, so cleanup-ai-reviews.js can find them. */
export const GEMINI_COMMENT_PREFIX = "**Gemini:**"

export interface ExtraReviewer {
  name: "Gemini"
  prefix: string
  /** The review JSON the reviewer's step wrote. */
  file: string
}

export interface Finding {
  path: string
  line: number
  body: string
}

interface IssueComment {
  id: number
  user: { login: string; type: string } | null
  body: string | null
}

export interface ReviewComment {
  user: { login: string } | null
  body: string | null
  path: string
  line: number | null
  original_line: number | null
  original_commit_id: string
  in_reply_to_id?: number
}

export interface ClaudeSummary {
  /** Claude's summary, without the workflow's footer or the table around it. */
  text: string
  /** The comment it's in, when the workflow can edit it: posted by github-actions[bot] with the footer. */
  editable: { id: number; body: string } | null
}

/**
 * The newest review summary. Null when its marker names another commit: the run
 * returned no summary and an earlier one is still up. Comments arrive oldest first.
 * When the table is already in it (this job re-ran), the text is Claude's column.
 */
export const latestClaudeSummary = (
  comments: IssueComment[],
  headSha: string
): ClaudeSummary | null => {
  const summaries = comments.filter(isReviewSummary)
  const latest = summaries[summaries.length - 1]
  const body = latest?.body
  if (!body) {
    return null
  }
  const marked = [
    ...body.matchAll(/<!-- ai-review-sha: ([0-9a-f]{40}) -->/g),
  ].pop()
  if (marked && marked[1] !== headSha) {
    return null
  }
  const table = sideBySideTable(body)
  const text = table ? claudeColumn(table) : stripReviewFooter(body)
  if (!text) {
    return null
  }
  const editable =
    latest.user?.login === "github-actions[bot]" &&
    body.includes(FOOTER_SENTINEL)
      ? { id: latest.id, body }
      : null
  return { text, editable }
}

/**
 * A summary comment that holds an earlier table, with Claude's summary put back in its
 * place. Null for any other comment. For when this push's table posts on its own, so the
 * PR doesn't show two tables.
 */
export const unfoldSummary = (comment: IssueComment): string | null => {
  const body = comment.body ?? ""
  if (
    comment.user?.login !== "github-actions[bot]" ||
    !body.includes(FOOTER_SENTINEL)
  ) {
    return null
  }
  const table = sideBySideTable(body)
  const claude = table && claudeColumn(table)
  return claude
    ? `## Code Review\n\n${claude}\n\n${body.slice(body.lastIndexOf(FOOTER_SENTINEL))}`
    : null
}

/** Claude's comment with the table in place of its summary, above its footer. */
export const foldIntoSummary = (summaryBody: string, table: string): string =>
  `${table}\n\n${summaryBody.slice(summaryBody.lastIndexOf(FOOTER_SENTINEL))}`

const oneLine = (path: string, line: number | string, body: string): string => {
  const first = body.trim().split("\n")[0]
  const text =
    first.length > MAX_INLINE_LINE_CHARS
      ? `${first.slice(0, MAX_INLINE_LINE_CHARS)}…`
      : first
  return `- \`${path}:${line}\` ${text}`
}

/** Claude's inline comments on the reviewed commit, one line each. */
export const formatInlineComments = (
  comments: ReviewComment[],
  headSha: string
): string => {
  const lines = comments
    .filter(
      c =>
        c.user?.login === "claude[bot]" &&
        c.original_commit_id === headSha &&
        !c.in_reply_to_id
    )
    .map(c => oneLine(c.path, c.line ?? c.original_line ?? "?", c.body ?? ""))

  return lines.length > 0
    ? `---\n\n**Inline comments (${lines.length})**\n${lines.join("\n")}`
    : ""
}

/**
 * A reviewer's final message, in gemini-experiment/output-schema.json. Antigravity wraps it
 * in an envelope: `structured_output` holds the schema's JSON, `response` the text. Text
 * that isn't that JSON is kept as the summary, so a review still shows when the reviewer
 * ignores the schema. Null when there is no message, or the envelope says the run failed.
 */
export const parseReviewOutput = (
  text: string
): { summary: string; comments: Finding[] } | null => {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/, "$1")
    .trim()
  if (!trimmed) {
    return null
  }
  try {
    const parsed = JSON.parse(trimmed)
    if (
      typeof parsed?.status === "string" &&
      typeof parsed?.summary !== "string" &&
      parsed.status.toUpperCase() !== "SUCCESS"
    ) {
      return null
    }
    if (
      parsed?.structured_output &&
      typeof parsed.structured_output === "object" &&
      typeof parsed?.summary !== "string"
    ) {
      return parseReviewOutput(JSON.stringify(parsed.structured_output))
    }
    if (
      typeof parsed?.response === "string" &&
      typeof parsed?.summary !== "string"
    ) {
      return parseReviewOutput(parsed.response)
    }
    if (typeof parsed?.summary === "string") {
      const comments = Array.isArray(parsed.comments)
        ? parsed.comments.filter(
            (c: Partial<Finding>): c is Finding =>
              typeof c?.path === "string" &&
              Number.isInteger(c?.line) &&
              typeof c?.body === "string" &&
              c.body.trim().length > 0
          )
        : []
      return {
        summary: stripHtmlComments(parsed.summary),
        comments: comments.map((c: Finding) => ({
          ...c,
          path: stripHtmlComments(c.path),
          body: stripHtmlComments(c.body),
        })),
      }
    }
  } catch {
    // Not JSON: fall through and keep the text
  }
  return { summary: stripHtmlComments(trimmed), comments: [] }
}

/** An extra reviewer's inline comments for its column: posted ones, then ones off the diff. */
export const formatExtraComments = (
  posted: Finding[],
  unposted: Finding[]
): string => {
  const list = (findings: Finding[]): string =>
    findings.map(c => oneLine(c.path, c.line, c.body)).join("\n")
  const parts = [
    posted.length > 0 &&
      `**Inline comments (${posted.length})**\n${list(posted)}`,
    unposted.length > 0 &&
      `**Not on a changed line, so not posted inline (${unposted.length})**\n${list(unposted)}`,
  ].filter(Boolean)
  return parts.length > 0 ? `---\n\n${parts.join("\n\n")}` : ""
}

/** The table's headers name the reviewer, so each summary's own title goes. */
export const stripTitle = (summary: string): string =>
  summary.replace(/^\s*## (Code|Gemini) Review[^\S\n]*\n/, "").trim()

/** Cuts text to max characters, noting the cut. The note itself goes over max. */
export const fitColumn = (text: string, max: number): string =>
  text.length > Math.max(0, max)
    ? `${text.slice(0, Math.max(0, max))}\n\n…cut to fit the comment.`
    : text

export const buildSideBySide = (input: {
  claude: string | null
  claudeInline: string
  others: { name: string; summary: string | null; inline: string }[]
  headSha: string
}): string => {
  // `marked` goes between the column's markers, when it has them, and `rest` after.
  // Each is cut to fit before the markers go on, so a cut never drops a closing marker.
  const columns: {
    name: string
    marked: string
    rest: string
    markers: [string, string] | null
  }[] = [
    {
      name: "Claude",
      marked: input.claude
        ? stripHtmlComments(stripTitle(input.claude))
        : "Claude's review didn't finish on this push.",
      rest: input.claude ? stripHtmlComments(input.claudeInline) : "",
      markers: input.claude ? [CLAUDE_REVIEW_START, CLAUDE_REVIEW_END] : null,
    },
    ...input.others.map(other => ({
      name: other.name,
      marked: other.summary
        ? [stripTitle(other.summary), other.inline].filter(Boolean).join("\n\n")
        : `${other.name} didn't return a review on this push.`,
      rest: "",
      markers:
        other.name === "Gemini" && other.summary !== null
          ? ([GEMINI_REVIEW_START, GEMINI_REVIEW_END] as [string, string])
          : null,
    })),
  ]
  const geminiReviewed = columns.some(
    c => c.markers?.[0] === GEMINI_REVIEW_START
  )
  const width = Math.floor(100 / columns.length)
  const max = Math.floor(MAX_COMMENT_CHARS / columns.length)
  const sha = `\`${input.headSha.slice(0, 7)}\``
  const intro =
    input.others.length === 1
      ? `Both reviewed ${sha} from the same prompt. ${input.others[0].name} didn't see Claude's review.`
      : `All reviewed ${sha} from the same prompt. None saw Claude's review.`

  // Blank lines around each cell's content let GitHub render the Markdown inside it.
  return [
    `## AI reviews: ${columns.map(c => c.name).join(" | ")}`,
    "",
    intro,
    "",
    "<table>",
    `<tr>${columns.map(c => `<th width="${width}%">${c.name}</th>`).join("")}</tr>`,
    "<tr>",
    ...columns.flatMap(c => {
      // The summary takes what it needs, leaving the inline list at least a third.
      // Budgets count the text kept, not the cut note, so a cut summary leaves the
      // list exactly its share, and an empty list stays empty.
      const markedMax = max - Math.min(c.rest.length, Math.floor(max / 3))
      const marked = fitColumn(c.marked, markedMax)
      const rest = fitColumn(c.rest, max - Math.min(c.marked.length, markedMax))
      const text = [
        c.markers ? `${c.markers[0]}\n${marked}\n${c.markers[1]}` : marked,
        rest,
      ]
        .filter(Boolean)
        .join("\n\n")
      return ['<td valign="top">', "", text, "", "</td>"]
    }),
    "</tr>",
    "</table>",
    "",
    ...(geminiReviewed ? [geminiReviewMarker(input.headSha)] : []),
    SIDE_BY_SIDE_MARKER,
  ].join("\n")
}

/** Earlier side-by-side comments, to delete once the new one posts. */
export const earlierSideBySide = (
  comments: IssueComment[],
  keepId: number
): IssueComment[] =>
  comments.filter(
    c =>
      c.id !== keepId &&
      c.user?.login === "github-actions[bot]" &&
      // At the end only, so a summary that quotes the marker is never deleted.
      (c.body ?? "")
        .trimEnd()
        .endsWith(SIDE_BY_SIDE_MARKER)
  )

const gh = (args: string[], input?: string): string =>
  execFileSync("gh", args, {
    encoding: "utf8",
    input,
    stdio: ["pipe", "pipe", "inherit"],
  })

const patchComment = (repo: string, id: number, body: string): void => {
  gh(
    [
      "api",
      "-X",
      "PATCH",
      `repos/${repo}/issues/comments/${id}`,
      "-F",
      "body=@-",
    ],
    body
  )
}

export const ghList = <T>(endpoint: string): T[] =>
  gh(["api", "--paginate", endpoint, "--jq", ".[] | @json"])
    .split("\n")
    .filter(line => line.length > 0)
    .map(line => JSON.parse(line) as T)

/** Posts each finding on its line. GitHub rejects lines outside the diff. */
const postComments = (
  repo: string,
  prNumber: string,
  headSha: string,
  findings: Finding[],
  reviewer: ExtraReviewer
): { posted: Finding[]; unposted: Finding[] } => {
  const posted: Finding[] = []
  const unposted: Finding[] = []
  for (const finding of findings) {
    try {
      gh([
        "api",
        `repos/${repo}/pulls/${prNumber}/comments`,
        "-f",
        `body=${reviewer.prefix} ${finding.body.trim()}`,
        "-f",
        `commit_id=${headSha}`,
        "-f",
        `path=${finding.path}`,
        "-F",
        `line=${finding.line}`,
        "-f",
        "side=RIGHT",
      ])
      posted.push(finding)
    } catch {
      unposted.push(finding)
    }
  }
  console.log(
    `${reviewer.name} inline comments: ${posted.length} posted, ${unposted.length} not on the diff`
  )
  return { posted, unposted }
}

/** The extra reviewers whose job ran on this push; a missing review still gets a column. */
export const ranReviewers = (env: NodeJS.ProcessEnv): ExtraReviewer[] =>
  [
    env.GEMINI_RAN === "true" && {
      name: "Gemini" as const,
      prefix: GEMINI_COMMENT_PREFIX,
      file: env.GEMINI_REVIEW_FILE ?? "",
    },
  ].filter((r): r is ExtraReviewer => !!r)

const main = (): void => {
  const repo = process.env.GITHUB_REPOSITORY ?? ""
  const prNumber = process.env.PR_NUMBER ?? ""
  const headSha = process.env.HEAD_SHA ?? ""

  const issueComments = ghList<IssueComment>(
    `repos/${repo}/issues/${prNumber}/comments`
  )
  const claudeRan = process.env.CLAUDE_OUTCOME === "success"
  const summary = claudeRan ? latestClaudeSummary(issueComments, headSha) : null
  const claude = summary?.text ?? null
  const claudeInline = claude
    ? formatInlineComments(
        ghList<ReviewComment>(`repos/${repo}/pulls/${prNumber}/comments`),
        headSha
      )
    : ""

  const others = ranReviewers(process.env).map(reviewer => {
    const output = parseReviewOutput(
      reviewer.file && fs.existsSync(reviewer.file)
        ? fs.readFileSync(reviewer.file, "utf8")
        : ""
    )
    if (!output) {
      return { name: reviewer.name, summary: null, inline: "" }
    }
    const { posted, unposted } = postComments(
      repo,
      prNumber,
      headSha,
      output.comments,
      reviewer
    )
    return {
      name: reviewer.name,
      summary: output.summary.trim() || null,
      inline: formatExtraComments(posted, unposted),
    }
  })

  if (!claude && others.every(o => !o.summary)) {
    console.log("::warning::No review finished, so nothing was posted")
    return
  }

  const table = buildSideBySide({ claude, claudeInline, others, headSha })
  let keepId: number
  if (summary?.editable) {
    patchComment(
      repo,
      summary.editable.id,
      foldIntoSummary(summary.editable.body, table)
    )
    keepId = summary.editable.id
    console.log(`Side-by-side review folded into comment ${keepId}`)
  } else {
    const posted = JSON.parse(
      gh(
        ["api", `repos/${repo}/issues/${prNumber}/comments`, "-F", "body=@-"],
        table
      )
    ) as IssueComment
    keepId = posted.id
    console.log(`Side-by-side review posted: comment ${keepId}`)

    for (const comment of issueComments.filter(isReviewSummary)) {
      const unfolded = unfoldSummary(comment)
      if (!unfolded) continue
      try {
        patchComment(repo, comment.id, unfolded)
      } catch {
        console.log(`::warning::Could not take the table out of ${comment.id}`)
      }
    }
  }

  for (const comment of earlierSideBySide(issueComments, keepId)) {
    try {
      gh(["api", "-X", "DELETE", `repos/${repo}/issues/comments/${comment.id}`])
    } catch {
      console.log(`::warning::Could not delete earlier comment ${comment.id}`)
    }
  }
}

if (require.main === module) {
  main()
}
