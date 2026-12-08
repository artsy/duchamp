import { FOOTER_SENTINEL, reviewMarker } from "./post-review-summary"
import {
  buildSideBySide,
  earlierSideBySide,
  type Finding,
  fitColumn,
  foldIntoSummary,
  formatExtraComments,
  formatInlineComments,
  latestClaudeSummary,
  MAX_COLUMN_CHARS,
  parseReviewOutput,
  type ReviewComment,
  ranReviewers,
  SIDE_BY_SIDE_MARKER,
  stripTitle,
  unfoldSummary,
} from "./post-side-by-side"
import {
  CLAUDE_REVIEW_END,
  CLAUDE_REVIEW_START,
  findPreviousGeminiReview,
  findPreviousReview,
  GEMINI_REVIEW_END,
  GEMINI_REVIEW_START,
  geminiReviewMarker,
} from "./review-mode"

const HEAD = "a".repeat(40)
const OLD = "b".repeat(40)

const bot = (login: string) => ({ login, type: "Bot" })

describe("latestClaudeSummary", () => {
  const footer = (sha: string) =>
    `${FOOTER_SENTINEL}\nstats\n\n${reviewMarker(sha)}`

  it("takes the newest summary, drops the footer, and can edit the workflow's own", () => {
    const comments = [
      { id: 1, user: bot("claude[bot]"), body: "## Code Review\nold" },
      {
        id: 2,
        user: bot("github-actions[bot]"),
        body: `## Code Review\nnew\n\n${footer(HEAD)}`,
      },
      { id: 3, user: bot("github-actions[bot]"), body: "version label" },
    ]
    expect(latestClaudeSummary(comments, HEAD)).toEqual({
      text: "## Code Review\nnew",
      editable: { id: 2, body: comments[1].body },
    })
  })

  it("reads a summary Claude posted itself, which the workflow can't edit", () => {
    const comments = [
      { id: 1, user: bot("claude[bot]"), body: "## Code Review\nfine" },
    ]
    expect(latestClaudeSummary(comments, HEAD)).toEqual({
      text: "## Code Review\nfine",
      editable: null,
    })
  })

  it("reads Claude's column when the table is already folded in", () => {
    const table = buildSideBySide({
      claude: "## Code Review\nmine",
      claudeInline: "---\n\n**Inline comments (1)**\n- `a.ts:1` x",
      others: [{ name: "Gemini", summary: "Gemini's notes", inline: "" }],
      headSha: HEAD,
    })
    const body = foldIntoSummary(
      `## Code Review\nmine\n\n${footer(HEAD)}`,
      table
    )
    const comments = [{ id: 7, user: bot("github-actions[bot]"), body }]
    expect(latestClaudeSummary(comments, HEAD)).toEqual({
      text: "mine",
      editable: { id: 7, body },
    })
  })

  it("ignores a summary of an earlier commit", () => {
    const comments = [
      {
        id: 1,
        user: bot("github-actions[bot]"),
        body: `## Code Review\nold\n\n${FOOTER_SENTINEL}\n${reviewMarker(OLD)}`,
      },
    ]
    expect(latestClaudeSummary(comments, HEAD)).toBeNull()
  })

  it("is null with no summary", () => {
    expect(latestClaudeSummary([], HEAD)).toBeNull()
  })
})

describe("unfoldSummary", () => {
  const footer = `${FOOTER_SENTINEL}\n<details>stats</details>\n\n${reviewMarker(OLD)}`
  const table = buildSideBySide({
    claude: "## Code Review\n### Summary\nClaude's notes",
    claudeInline: "",
    others: [{ name: "Gemini", summary: "Gemini's notes", inline: "" }],
    headSha: OLD,
  })
  const folded = {
    id: 1,
    user: bot("github-actions[bot]"),
    body: foldIntoSummary(`## Code Review\nx\n\n${footer}`, table),
  }

  it("puts Claude's summary back in place of the table, keeping the footer", () => {
    expect(unfoldSummary(folded)).toBe(
      `## Code Review\n\n### Summary\nClaude's notes\n\n${footer}`
    )
  })

  it("still reads as Claude's previous review once unfolded", () => {
    const body = unfoldSummary(folded) ?? ""
    expect(findPreviousReview([body])?.sha).toBe(OLD)
    expect(findPreviousGeminiReview([body])).toBeNull()
  })

  it("leaves other comments alone", () => {
    expect(unfoldSummary({ ...folded, user: bot("claude[bot]") })).toBeNull()
    expect(
      unfoldSummary({ ...folded, body: `## Code Review\nx\n\n${footer}` })
    ).toBeNull()
    expect(unfoldSummary({ ...folded, body: table })).toBeNull()
  })
})

describe("foldIntoSummary", () => {
  const summaryBody = `## Code Review\n### Summary\nClaude's notes\n\n${FOOTER_SENTINEL}\n<details>stats</details>\n\n${reviewMarker(HEAD)}`
  const table = buildSideBySide({
    claude: "## Code Review\n### Summary\nClaude's notes",
    claudeInline: "",
    others: [
      { name: "Gemini", summary: "### Summary\nGemini's notes", inline: "" },
    ],
    headSha: HEAD,
  })
  const body = foldIntoSummary(summaryBody, table)

  it("puts the table in place of the summary and keeps Claude's footer", () => {
    expect(body.startsWith("## AI reviews: Claude | Gemini")).toBe(true)
    expect(body).not.toContain("## Code Review")
    expect(body).toContain("<details>stats</details>")
    expect(body.trimEnd().endsWith(reviewMarker(HEAD))).toBe(true)
  })

  it("still counts as Claude's summary, with Claude's notes only, for its re-review", () => {
    const previous = findPreviousReview([body])
    expect(previous?.sha).toBe(HEAD)
    expect(previous?.body).toContain("Claude's notes")
    expect(previous?.body).not.toContain("Gemini's notes")
    expect(previous?.body).toContain(reviewMarker(HEAD))
  })

  it("still holds Gemini's notes only, for Gemini's re-review", () => {
    expect(findPreviousGeminiReview([body])).toEqual({
      sha: HEAD,
      body: "### Summary\nGemini's notes",
    })
  })

  it("is never taken for a standalone side-by-side comment to delete", () => {
    const comments = [{ id: 1, user: bot("github-actions[bot]"), body }]
    expect(earlierSideBySide(comments, 2)).toEqual([])
  })
})

describe("formatInlineComments", () => {
  const comment = (over: Partial<ReviewComment>): ReviewComment => ({
    user: { login: "claude[bot]" },
    body: "🔴 **blocking:** `artist` can be null. Guard it.",
    path: "src/Rail.tsx",
    line: 41,
    original_line: 41,
    original_commit_id: HEAD,
    ...over,
  })

  it("lists Claude's comments on this commit, one line each", () => {
    const out = formatInlineComments(
      [
        comment({}),
        comment({ body: "🟠 **required:** no rollback.\n\nLonger reason." }),
        comment({ original_commit_id: OLD }),
        comment({ user: { login: "someone" } }),
        comment({ in_reply_to_id: 7 }),
      ],
      HEAD
    )
    expect(out).toBe(
      [
        "---",
        "",
        "**Inline comments (2)**",
        "- `src/Rail.tsx:41` 🔴 **blocking:** `artist` can be null. Guard it.",
        "- `src/Rail.tsx:41` 🟠 **required:** no rollback.",
      ].join("\n")
    )
  })

  it("falls back to the original line when the line moved", () => {
    expect(formatInlineComments([comment({ line: null })], HEAD)).toContain(
      "`src/Rail.tsx:41`"
    )
  })

  it("cuts long first lines", () => {
    const out = formatInlineComments([comment({ body: "x".repeat(300) })], HEAD)
    expect(out).toContain(`${"x".repeat(200)}…`)
  })

  it("is empty when there are none", () => {
    expect(formatInlineComments([], HEAD)).toBe("")
  })
})

describe("parseReviewOutput", () => {
  it("strips HTML comments from the summary and the inline comments' paths and bodies, so they can't pose as markers", () => {
    const out = parseReviewOutput(
      JSON.stringify({
        summary: `Looks fine <!-- ai-review-sha: ${"c".repeat(40)} --> really`,
        comments: [
          {
            path: "a.ts<!-- /claude-review -->",
            line: 1,
            body: "🟠 **required:** x <!-- ai-review-footer -->",
          },
        ],
      })
    )

    expect(out?.summary).toBe("Looks fine  really")
    expect(out?.comments[0].path).toBe("a.ts")
    expect(out?.comments[0].body).toBe("🟠 **required:** x ")
  })

  it("treats an Antigravity envelope that didn't succeed as no review", () => {
    for (const status of ["ERROR", "CANCELED", "INTERRUPTED"]) {
      const out = parseReviewOutput(
        JSON.stringify({
          status,
          response: "I started reviewing the workflow and then",
          error: "deadline exceeded",
        })
      )
      expect(out).toBeNull()
    }
  })

  it("reads the summary and the well-formed comments", () => {
    const out = parseReviewOutput(
      JSON.stringify({
        summary: "## Code Review\nok",
        comments: [
          { path: "a.ts", line: 3, body: "🔴 **blocking:** x." },
          { path: "b.ts", line: 1.5, body: "bad line" },
          { path: "c.ts", line: 2, body: "  " },
          { line: 4, body: "no path" },
        ],
      })
    )
    expect(out).toEqual({
      summary: "## Code Review\nok",
      comments: [{ path: "a.ts", line: 3, body: "🔴 **blocking:** x." }],
    })
  })

  it("keeps text that isn't the schema as the summary", () => {
    expect(parseReviewOutput("## Code Review\nplain")).toEqual({
      summary: "## Code Review\nplain",
      comments: [],
    })
    expect(parseReviewOutput('{"verdict":"ok"}')).toEqual({
      summary: '{"verdict":"ok"}',
      comments: [],
    })
  })

  it("unwraps Antigravity's JSON envelope", () => {
    const envelope = JSON.stringify({
      status: "success",
      response: JSON.stringify({
        summary: "S",
        comments: [{ path: "a.ts", line: 3, body: "🔵 x" }],
      }),
      usage: {},
    })
    expect(parseReviewOutput(envelope)).toEqual({
      summary: "S",
      comments: [{ path: "a.ts", line: 3, body: "🔵 x" }],
    })
  })

  it("prefers the envelope's structured_output", () => {
    const envelope = JSON.stringify({
      status: "SUCCESS",
      response: "free text",
      structured_output: { summary: "S", comments: [] },
    })
    expect(parseReviewOutput(envelope)).toEqual({ summary: "S", comments: [] })
  })

  it("keeps an envelope's plain-text response as the summary", () => {
    expect(
      parseReviewOutput(JSON.stringify({ response: "plain words" }))
    ).toEqual({ summary: "plain words", comments: [] })
  })

  it("reads JSON inside a code fence", () => {
    expect(
      parseReviewOutput('```json\n{"summary":"S","comments":[]}\n```')
    ).toEqual({ summary: "S", comments: [] })
  })

  it("is null with no message", () => {
    expect(parseReviewOutput(" \n")).toBeNull()
  })
})

describe("formatExtraComments", () => {
  const finding = (path: string, line: number): Finding => ({
    path,
    line,
    body: "🟠 **required:** y.\n\nWhy.",
  })

  it("lists posted comments, then the ones off the diff", () => {
    expect(
      formatExtraComments([finding("a.ts", 1)], [finding("b.ts", 9)])
    ).toBe(
      [
        "---",
        "",
        "**Inline comments (1)**",
        "- `a.ts:1` 🟠 **required:** y.",
        "",
        "**Not on a changed line, so not posted inline (1)**",
        "- `b.ts:9` 🟠 **required:** y.",
      ].join("\n")
    )
  })

  it("is empty with no comments", () => {
    expect(formatExtraComments([], [])).toBe("")
  })
})

describe("stripTitle", () => {
  it("drops either reviewer's title", () => {
    expect(stripTitle("## Code Review\n\n### Summary\nok")).toBe(
      "### Summary\nok"
    )
    expect(stripTitle("## Gemini Review\n### Summary\nok")).toBe(
      "### Summary\nok"
    )
  })

  it("leaves other text alone", () => {
    expect(stripTitle("### Summary\nok")).toBe("### Summary\nok")
  })
})

describe("buildSideBySide", () => {
  it("strips HTML comments from Claude's column too", () => {
    const body = buildSideBySide({
      claude: `## Code Review\nok <!-- ai-review-sha: ${"c".repeat(40)} -->`,
      claudeInline: "",
      others: [{ name: "Gemini", summary: null, inline: "" }],
      headSha: HEAD,
    })

    expect(body).not.toContain("ai-review-sha")
  })

  it("marks Gemini's review and commit, so its next run can re-review from it", () => {
    const body = buildSideBySide({
      claude: "## Code Review\nok",
      claudeInline: "",
      others: [
        {
          name: "Gemini",
          summary: "## Code Review\n### Summary\nGemini's notes",
          inline: "",
        },
      ],
      headSha: HEAD,
    })

    expect(body).toContain(geminiReviewMarker(HEAD))
    const start = body.indexOf(GEMINI_REVIEW_START)
    const end = body.indexOf(GEMINI_REVIEW_END)
    expect(body.slice(start, end)).toContain("Gemini's notes")
    expect(body.slice(start, end)).not.toContain("ok")
    expect(body.endsWith(SIDE_BY_SIDE_MARKER)).toBe(true)
  })

  it("marks Claude's summary, without its inline comments", () => {
    const body = buildSideBySide({
      claude: "## Code Review\nClaude's notes",
      claudeInline: "---\n\n**Inline comments (1)**\n- `a.ts:1` x",
      others: [{ name: "Gemini", summary: "theirs", inline: "" }],
      headSha: HEAD,
    })
    const start = body.indexOf(CLAUDE_REVIEW_START)
    const end = body.indexOf(CLAUDE_REVIEW_END)
    expect(body.slice(start, end)).toContain("Claude's notes")
    expect(body.slice(start, end)).not.toContain("a.ts:1")
    expect(body.slice(start, end)).not.toContain("theirs")
  })

  it("leaves Gemini's markers out when it didn't return a review", () => {
    const body = buildSideBySide({
      claude: "## Code Review\nok",
      claudeInline: "",
      others: [{ name: "Gemini", summary: null, inline: "" }],
      headSha: HEAD,
    })

    expect(body).not.toContain("ai-review-gemini-sha")
    expect(body).not.toContain(GEMINI_REVIEW_START)
  })

  it("puts Claude left and Gemini right, with Markdown-friendly cells", () => {
    const body = buildSideBySide({
      claude: "## Code Review\n### Verdict\nRequest Changes",
      claudeInline: "---\n\n**Inline comments (1)**\n- `a.ts:1` 🔴 x",
      others: [
        {
          name: "Gemini",
          summary: "## Gemini Review\n### Verdict\nApprove",
          inline: "---\n\n**Inline comments (1)**\n- `b.ts:2` 🟠 y",
        },
      ],
      headSha: HEAD,
    })

    expect(body).toContain("## AI reviews: Claude | Gemini")
    expect(body).toContain("`aaaaaaa`")
    const claudeAt = body.indexOf("Request Changes")
    const geminiAt = body.indexOf("Approve")
    expect(claudeAt).toBeGreaterThan(-1)
    expect(geminiAt).toBeGreaterThan(claudeAt)
    expect(body).toContain(
      `<td valign="top">\n\n${CLAUDE_REVIEW_START}\n### Verdict`
    )
    expect(body).toContain("- `a.ts:1` 🔴 x")
    expect(body.indexOf("- `b.ts:2` 🟠 y")).toBeGreaterThan(geminiAt)
    expect(body).not.toContain("## Code Review")
    expect(body.endsWith(SIDE_BY_SIDE_MARKER)).toBe(true)
  })

  it("says which review is missing", () => {
    expect(
      buildSideBySide({
        claude: null,
        claudeInline: "",
        others: [{ name: "Gemini", summary: "ok", inline: "" }],
        headSha: HEAD,
      })
    ).toContain("Claude's review didn't finish")
    expect(
      buildSideBySide({
        claude: "ok",
        claudeInline: "",
        others: [{ name: "Gemini", summary: null, inline: "" }],
        headSha: HEAD,
      })
    ).toContain("Gemini didn't return a review")
  })

  it("cuts a column that would overflow the comment", () => {
    const body = buildSideBySide({
      claude: "y".repeat(MAX_COLUMN_CHARS + 10),
      claudeInline: "",
      others: [{ name: "Gemini", summary: "ok", inline: "" }],
      headSha: HEAD,
    })
    expect(body).toContain("…cut to fit the comment.")
    expect(body.length).toBeLessThan(65_536)
  })

  it("keeps Claude's closing marker when its column is cut", () => {
    const body = buildSideBySide({
      claude: "y".repeat(MAX_COLUMN_CHARS + 10),
      claudeInline: `---\n\n**Inline comments (1)**\n- \`a.ts:1\` ${"z".repeat(MAX_COLUMN_CHARS)}`,
      others: [{ name: "Gemini", summary: "ok", inline: "" }],
      headSha: HEAD,
    })
    const start = body.indexOf(CLAUDE_REVIEW_START)
    const end = body.indexOf(CLAUDE_REVIEW_END)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    expect(body.slice(start, end)).toContain("…cut to fit the comment.")
    expect(body.length).toBeLessThan(65_536)
  })

  it("gives a short summary's room to the inline list", () => {
    const inline = `---\n\n**Inline comments (1)**\n- \`a.ts:1\` ${"z".repeat(MAX_COLUMN_CHARS / 2)}`
    const body = buildSideBySide({
      claude: "short",
      claudeInline: inline,
      others: [{ name: "Gemini", summary: "ok", inline: "" }],
      headSha: HEAD,
    })
    expect(body).toContain(inline)
    expect(body).not.toContain("…cut to fit the comment.")
  })

  it("adds one cut note when only the summary overflows", () => {
    const body = buildSideBySide({
      claude: "y".repeat(MAX_COLUMN_CHARS + 10),
      claudeInline: "",
      others: [{ name: "Gemini", summary: "ok", inline: "" }],
      headSha: HEAD,
    })
    expect(body.split("…cut to fit the comment.")).toHaveLength(2)
  })

  it("keeps a short inline list whole when the summary overflows", () => {
    const inline = "---\n\n**Inline comments (1)**\n- `a.ts:1` x"
    const body = buildSideBySide({
      claude: "y".repeat(MAX_COLUMN_CHARS + 10),
      claudeInline: inline,
      others: [{ name: "Gemini", summary: "ok", inline: "" }],
      headSha: HEAD,
    })
    expect(body).toContain(inline)
    expect(body.split("…cut to fit the comment.")).toHaveLength(2)
  })

  it("says when Gemini returned nothing", () => {
    const body = buildSideBySide({
      claude: "ok",
      claudeInline: "",
      others: [{ name: "Gemini", summary: null, inline: "" }],
      headSha: HEAD,
    })
    expect(body).toContain("## AI reviews: Claude | Gemini")
    expect(body).toContain("Gemini didn't return a review on this push.")
    expect(body).toContain('width="50%"')
    expect(body).toContain("Gemini didn't see Claude's review.")
  })
})

describe("fitColumn", () => {
  it("leaves empty text empty, even with no room", () => {
    expect(fitColumn("", -25)).toBe("")
  })

  it("notes a cut, and never slices from the end", () => {
    expect(fitColumn("abc", -1)).toBe("\n\n…cut to fit the comment.")
    expect(fitColumn("abcdef", 3)).toBe("abc\n\n…cut to fit the comment.")
  })
})

describe("ranReviewers", () => {
  it("lists Gemini when its job ran", () => {
    expect(
      ranReviewers({
        GEMINI_RAN: "true",
        GEMINI_REVIEW_FILE: "/t/gemini.json",
      }).map(r => [r.name, r.prefix, r.file])
    ).toEqual([["Gemini", "**Gemini:**", "/t/gemini.json"]])
  })

  it("leaves Gemini out when its job didn't run", () => {
    expect(ranReviewers({ GEMINI_RAN: "false" })).toEqual([])
    expect(ranReviewers({})).toEqual([])
  })
})

describe("earlierSideBySide", () => {
  it("finds the workflow's earlier side-by-side comments only", () => {
    const comments = [
      {
        id: 1,
        user: bot("github-actions[bot]"),
        body: `a\n${SIDE_BY_SIDE_MARKER}`,
      },
      { id: 2, user: bot("github-actions[bot]"), body: "version label" },
      {
        id: 3,
        user: { login: "someone", type: "User" },
        body: SIDE_BY_SIDE_MARKER,
      },
      {
        id: 4,
        user: bot("github-actions[bot]"),
        body: `b\n${SIDE_BY_SIDE_MARKER}`,
      },
      {
        id: 5,
        user: bot("github-actions[bot]"),
        body: `quotes ${SIDE_BY_SIDE_MARKER} mid-text\n${FOOTER_SENTINEL}`,
      },
    ]
    expect(earlierSideBySide(comments, 4).map(c => c.id)).toEqual([1])
  })
})
