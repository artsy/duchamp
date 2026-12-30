const fs = require("fs")
const os = require("os")
const path = require("path")
const {
  MARKER,
  MAX_COMMENT_FINDINGS,
  MAX_COMMENT_CHARS,
  loadReport,
  semgrepFindings,
  osvGroups,
  analyzeOsv,
  osvFindings,
  betterleaksFindings,
  mdCode,
  render,
  isBotComment,
  upsertComment,
  reportFailure,
  runGate,
} = require("./security-scan-gate")

function writeReports(dir, overrides = {}) {
  const defaults = {
    "semgrep.json": { results: [] },
    "osv-head.json": { results: [] },
    "osv-base.json": { results: [] },
    "betterleaks.json": { findings: [], scan: { state: "complete" } },
  }
  const files = { ...defaults, ...overrides }
  for (const [name, content] of Object.entries(files)) {
    if (content === null) continue
    const serialized =
      typeof content === "string" ? content : JSON.stringify(content)
    fs.writeFileSync(path.join(dir, name), serialized, "utf8")
  }
}

function createMocks(existingComments = []) {
  const github = {
    paginate: jest.fn().mockResolvedValue(existingComments),
    rest: {
      issues: {
        listComments: jest.fn(),
        updateComment: jest.fn().mockResolvedValue({}),
        createComment: jest.fn().mockResolvedValue({}),
      },
    },
  }
  const context = {
    repo: { owner: "artsy", repo: "private-repo" },
    payload: { pull_request: { number: 123 } },
  }
  const core = {
    info: jest.fn(),
    warning: jest.fn(),
    setFailed: jest.fn(),
    setOutput: jest.fn(),
    startGroup: jest.fn(),
    endGroup: jest.fn(),
  }
  return { github, context, core }
}

describe("security-scan-gate", () => {
  let tmpDir

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "security-scan-gate-test-"))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  describe("loadReport", () => {
    it("throws on missing file (fail closed)", () => {
      expect(() => loadReport(path.join(tmpDir, "missing.json"))).toThrow()
    })

    it("throws on malformed JSON (fail closed)", () => {
      const badPath = path.join(tmpDir, "bad.json")
      fs.writeFileSync(badPath, "{not-valid-json", "utf8")
      expect(() => loadReport(badPath)).toThrow()
    })

    it("throws on non-object JSON payload (fail closed)", () => {
      const arrayPath = path.join(tmpDir, "array.json")
      fs.writeFileSync(arrayPath, "[]", "utf8")
      expect(() => loadReport(arrayPath)).toThrow(/expected an object/)
    })
  })

  describe("semgrepFindings", () => {
    it("extracts tool, where, what, and severity (guarding missing start.line)", () => {
      const report = {
        results: [
          {
            path: "app/controllers/users_controller.rb",
            start: { line: 42 },
            check_id: "ruby.rails.security.sql-injection",
            extra: { severity: "ERROR" },
          },
          {
            path: "app/models/user.rb",
            check_id: "ruby.rails.security.mass-assignment",
          },
        ],
      }

      expect(semgrepFindings(report)).toEqual([
        {
          tool: "Semgrep",
          where: "app/controllers/users_controller.rb:42",
          what: "ruby.rails.security.sql-injection",
          severity: "ERROR",
        },
        {
          tool: "Semgrep",
          where: "app/models/user.rb:?",
          what: "ruby.rails.security.mass-assignment",
          severity: "",
        },
      ])
    })

    it("throws when results array is missing (fail closed)", () => {
      expect(() => semgrepFindings({})).toThrow(/missing results array/)
      expect(() => semgrepFindings({ results: null })).toThrow(
        /missing results array/
      )
    })
  })

  describe("osvGroups, analyzeOsv, and osvFindings", () => {
    const makeOsvReport = entries => ({
      results: entries.map(({ sourcePath, packages }) => ({
        source: { path: sourcePath },
        packages: packages.map(p => ({
          package: { name: p.name, version: p.version },
          groups: p.groups,
        })),
      })),
    })

    it("throws when results array is missing (fail closed)", () => {
      expect(() => osvGroups({})).toThrow(/missing results array/)
      expect(() => osvGroups({ results: "bad" })).toThrow(
        /missing results array/
      )
    })

    it("normalizes both /src/ and /src prefixes cleanly", () => {
      const report = makeOsvReport([
        {
          sourcePath: "/src/package-lock.json",
          packages: [
            {
              name: "lodash",
              version: "4.17.15",
              groups: [{ ids: ["GHSA-1"], max_severity: "7.5" }],
            },
          ],
        },
        {
          sourcePath: "/src2/package-lock.json",
          packages: [
            {
              name: "minimist",
              version: "1.2.0",
              groups: [{ ids: ["GHSA-2"], max_severity: "8.0" }],
            },
          ],
        },
      ])

      const withTrailingSlash = osvGroups(report, "/src/")
      const withoutTrailingSlash = osvGroups(report, "/src")

      expect(Array.from(withTrailingSlash.values())).toEqual(
        Array.from(withoutTrailingSlash.values())
      )
      expect(
        withTrailingSlash.get(
          JSON.stringify(["package-lock.json", "lodash", "GHSA-1"])
        )
      ).toMatchObject({
        where: "lodash@4.17.15 (package-lock.json)",
        score: 7.5,
      })
      expect(
        withTrailingSlash.get(
          JSON.stringify(["/src2/package-lock.json", "minimist", "GHSA-2"])
        )
      ).toMatchObject({
        where: "minimist@1.2.0 (/src2/package-lock.json)",
        score: 8,
      })
    })

    it("filters CVSS < 7.0, drops existing base vulns, and detects monorepo second-lockfile vulns", () => {
      const base = makeOsvReport([
        {
          sourcePath: "/src/packages/a/package-lock.json",
          packages: [
            {
              name: "Lodash",
              version: "4.17.15",
              groups: [{ ids: ["GHSA-existing"], max_severity: "9.8" }],
            },
          ],
        },
      ])

      const head = makeOsvReport([
        {
          sourcePath: "/src/packages/a/package-lock.json",
          packages: [
            {
              name: "lodash",
              version: "4.17.19",
              groups: [
                { ids: ["GHSA-existing"], max_severity: "9.8" },
                { ids: ["GHSA-low"], max_severity: "6.9" },
                { ids: ["GHSA-boundary"], max_severity: "7.0" },
              ],
            },
          ],
        },
        {
          sourcePath: "/src/packages/b/package-lock.json",
          packages: [
            {
              name: "lodash",
              version: "4.17.15",
              groups: [{ ids: ["GHSA-existing"], max_severity: "9.8" }],
            },
          ],
        },
      ])

      expect(osvFindings(head, base)).toEqual([
        {
          tool: "OSV",
          where: "lodash@4.17.19 (packages/a/package-lock.json)",
          what: "GHSA-boundary",
          severity: "CVSS 7.0",
        },
        {
          tool: "OSV",
          where: "lodash@4.17.15 (packages/b/package-lock.json)",
          what: "GHSA-existing",
          severity: "CVSS 9.8",
        },
      ])
    })

    it("tracks new unscored OSV advisories separately without blocking and drops base ones", () => {
      const base = makeOsvReport([
        {
          sourcePath: "/src/Gemfile.lock",
          packages: [
            {
              name: "rack",
              version: "2.2.0",
              groups: [{ ids: ["GHSA-base-unscored"], max_severity: "" }],
            },
          ],
        },
      ])
      const head = makeOsvReport([
        {
          sourcePath: "/src/Gemfile.lock",
          packages: [
            {
              name: "rack",
              version: "2.2.0",
              groups: [
                { ids: ["GHSA-base-unscored"], max_severity: "" },
                { ids: ["GHSA-bad-score"], max_severity: "not-a-number" },
                { ids: ["GHSA-missing-score"] },
                { ids: ["GHSA-high"], max_severity: "8.2" },
              ],
            },
          ],
        },
      ])

      const { findings, unscored } = analyzeOsv(head, base)
      expect(findings).toEqual([
        {
          tool: "OSV",
          where: "rack@2.2.0 (Gemfile.lock)",
          what: "GHSA-high",
          severity: "CVSS 8.2",
        },
      ])
      expect(unscored).toEqual([
        {
          tool: "OSV",
          where: "rack@2.2.0 (Gemfile.lock)",
          what: "GHSA-bad-score",
          severity: "unscored",
        },
        {
          tool: "OSV",
          where: "rack@2.2.0 (Gemfile.lock)",
          what: "GHSA-missing-score",
          severity: "unscored",
        },
      ])
    })
  })

  describe("betterleaksFindings", () => {
    it("extracts findings with commit SHA and fingerprint", () => {
      const fp = "a".repeat(64)
      const report = {
        scan: { state: "complete" },
        findings: [
          {
            rule_id: "aws-access-token",
            location: { path: "config/secrets.yml", start_line: 12 },
            attributes: { "git.sha": "abcdef1234567890" },
            match: { fingerprint: fp },
          },
          {
            rule_id: "generic-api-key",
            location: { path: ".env.example" },
            attributes: {},
          },
        ],
      }

      expect(betterleaksFindings(report)).toEqual([
        {
          tool: "Betterleaks",
          where: "config/secrets.yml:12",
          what: "aws-access-token",
          severity: "secret",
          commit: "abcdef1",
          fingerprint: fp,
        },
        {
          tool: "Betterleaks",
          where: ".env.example:?",
          what: "generic-api-key",
          severity: "secret",
          fingerprint: "",
        },
      ])
    })

    it("throws on missing findings array or non-complete scan state (fail closed)", () => {
      expect(() => betterleaksFindings({})).toThrow(/missing findings array/)
      expect(() => betterleaksFindings({ findings: [] })).toThrow(
        /Incomplete Betterleaks scan \(scan\.state=missing\)/
      )
      expect(() =>
        betterleaksFindings({ findings: [], scan: { state: "incomplete" } })
      ).toThrow(/Incomplete Betterleaks scan \(scan\.state=incomplete\)/)
    })
  })

  describe("mdCode and render", () => {
    it("escapes newlines, pipes, and backticks", () => {
      expect(mdCode("a|b\nc\r\nd`e")).toBe("a\\|b c d'e")
    })

    it("renders clean run message with and without headSha", () => {
      expect(render([])).toBe(`${MARKER}\n**Security scan:** no new findings.`)
      expect(render([], { headSha: "abcdef1234567890" })).toBe(
        `${MARKER}\n**Security scan:** no new findings (\`abcdef1\`).`
      )
    })

    it("renders table with escaped fields, commit suffix, headSha, and effectiveUntil footer", () => {
      const text = render(
        [
          {
            tool: "Semgrep",
            where: "src/a|b`c.js:10",
            what: "js.rule\nid",
            severity: "ERROR",
          },
          {
            tool: "Betterleaks",
            where: "config.yml:3",
            what: "github-pat",
            severity: "secret",
            commit: "1234567",
          },
        ],
        { headSha: "deadbeef1234" }
      )

      expect(text).toContain(MARKER)
      expect(text).toContain(
        "**Security scan:** 2 new finding(s) in this PR (`deadbee`)."
      )
      expect(text).toContain(
        "| Semgrep | `src/a\\|b'c.js:10` | `js.rule id` | ERROR |"
      )
      expect(text).toContain(
        "| Betterleaks | `config.yml:3` (`1234567`) | `github-pat` | secret |"
      )
      expect(text).toContain("# nosemgrep: <rule> -- <reason>")
      expect(text).toContain("[[IgnoredVulns]]")
      expect(text).toContain("`effectiveUntil`")
      expect(text).not.toContain("`ignoreUntil`")
      expect(text).toContain(".betterleaksignore")
    })

    it("appends concise non-blocking note when unscored OSV advisories exist", () => {
      const text = render([], {
        headSha: "abc1234567",
        unscoredOsv: [
          {
            tool: "OSV",
            where: "rack@2.2.0 (Gemfile.lock)",
            what: "GHSA-unscored-1",
            severity: "unscored",
          },
        ],
      })

      expect(text).toContain("**Security scan:** no new findings (`abc1234`).")
      expect(text).toContain("1 new unscored OSV advisory(ies)")
      expect(text).toContain("`GHSA-unscored-1` (`rack@2.2.0 (Gemfile.lock)`)")
    })

    it("caps table at MAX_COMMENT_FINDINGS with overflow notice", () => {
      const many = Array.from({ length: MAX_COMMENT_FINDINGS + 5 }, (_, i) => ({
        tool: "Semgrep",
        where: `src/file-${i}.js:1`,
        what: `rule-${i}`,
        severity: "ERROR",
      }))

      const text = render(many)
      expect(text).toContain(`file-${MAX_COMMENT_FINDINGS - 1}.js:1`)
      expect(text).not.toContain(`file-${MAX_COMMENT_FINDINGS}.js:1`)
      expect(text).toContain("…and 5 more finding(s); see GitHub Actions logs")
    })

    it("caps table at MAX_COMMENT_CHARS with overflow notice", () => {
      const huge = Array.from({ length: 40 }, (_, i) => ({
        tool: "Semgrep",
        where: `src/${"x".repeat(2500)}-${i}.js:1`,
        what: `rule-${i}`,
        severity: "ERROR",
      }))

      const text = render(huge)
      expect(text.length).toBeLessThanOrEqual(MAX_COMMENT_CHARS)
      expect(text).toContain("more finding(s); see GitHub Actions logs")
    })

    it("enforces MAX_COMMENT_CHARS even on an oversized row 0", () => {
      const oversized = [
        {
          tool: "Semgrep",
          where: `src/${"a".repeat(70000)}.js:1`,
          what: `rule-${"b".repeat(5000)}`,
          severity: "ERROR",
        },
      ]

      const text = render(oversized)
      expect(text.length).toBeLessThanOrEqual(MAX_COMMENT_CHARS)
      expect(text).toContain("…")
    })
  })

  describe("isBotComment and upsertComment", () => {
    it("matches only github-actions[bot], not other Bot accounts", () => {
      expect(isBotComment({ user: { login: "github-actions[bot]" } })).toBe(
        true
      )
      expect(
        isBotComment({ user: { login: "artsy-circleci", type: "Bot" } })
      ).toBe(false)
      expect(
        isBotComment({ user: { login: "dependabot[bot]", type: "Bot" } })
      ).toBe(false)
    })

    it("returns skipped when PR number is missing", async () => {
      const { github } = createMocks()
      const res = await upsertComment({
        github,
        context: { repo: { owner: "artsy", repo: "private-repo" } },
        text: `${MARKER}\n**Security scan:** no new findings.`,
      })

      expect(res).toEqual({ action: "skipped" })
      expect(github.paginate).not.toHaveBeenCalled()
    })

    it("creates a new comment when none exists", async () => {
      const { github, context } = createMocks([
        {
          id: 1,
          body: "Regular review comment",
          user: { login: "alice", type: "User" },
        },
      ])
      const text = `${MARKER}\n**Security scan:** no new findings.`

      const res = await upsertComment({ github, context, text })

      expect(res).toEqual({ action: "created" })
      expect(github.rest.issues.createComment).toHaveBeenCalledWith({
        owner: "artsy",
        repo: "private-repo",
        issue_number: 123,
        body: text,
      })
      expect(github.rest.issues.updateComment).not.toHaveBeenCalled()
    })

    it("targets the latest github-actions[bot] comment when multiple exist", async () => {
      const { github, context } = createMocks([
        {
          id: 10,
          body: `${MARKER}\n**Security scan:** old comment`,
          user: { login: "github-actions[bot]", type: "Bot" },
        },
        {
          id: 15,
          body: `${MARKER}\n**Security scan:** other bot`,
          user: { login: "other-app[bot]", type: "Bot" },
        },
        {
          id: 20,
          body: `${MARKER}\n**Security scan:** newer comment`,
          user: { login: "github-actions[bot]", type: "Bot" },
        },
      ])
      const text = `${MARKER}\n**Security scan:** no new findings.`

      const res = await upsertComment({ github, context, text })

      expect(res).toEqual({ action: "updated", commentId: 20 })
      expect(github.rest.issues.updateComment).toHaveBeenCalledWith({
        owner: "artsy",
        repo: "private-repo",
        comment_id: 20,
        body: text,
      })
    })

    it("skips PATCH when latest bot comment body is unchanged", async () => {
      const text = `${MARKER}\n**Security scan:** no new findings.`
      const { github, context } = createMocks([
        {
          id: 99,
          body: text,
          user: { login: "github-actions[bot]", type: "Bot" },
        },
      ])

      const res = await upsertComment({ github, context, text })

      expect(res).toEqual({ action: "unchanged", commentId: 99 })
      expect(github.rest.issues.updateComment).not.toHaveBeenCalled()
      expect(github.rest.issues.createComment).not.toHaveBeenCalled()
    })

    it.each([403, 404])(
      "falls back to createComment when updateComment returns %d",
      async status => {
        const text = `${MARKER}\n**Security scan:** no new findings.`
        const { github, context } = createMocks([
          {
            id: 99,
            body: `${MARKER}\n**Security scan:** old`,
            user: { login: "github-actions[bot]", type: "Bot" },
          },
        ])
        github.rest.issues.updateComment.mockRejectedValue({ status })

        const res = await upsertComment({ github, context, text })

        expect(res).toEqual({ action: "created" })
        expect(github.rest.issues.createComment).toHaveBeenCalledWith({
          owner: "artsy",
          repo: "private-repo",
          issue_number: 123,
          body: text,
        })
      }
    )

    it("ignores spoofed marker comments from humans and other bots", async () => {
      const text = `${MARKER}\n**Security scan:** no new findings.`
      const { github, context } = createMocks([
        {
          id: 77,
          body: `${MARKER}\nspoofed by human`,
          user: { login: "evil-user", type: "User" },
        },
        {
          id: 78,
          body: `${MARKER}\nposted by other bot`,
          user: { login: "some-other-bot[bot]", type: "Bot" },
        },
      ])

      const res = await upsertComment({ github, context, text })

      expect(res).toEqual({ action: "created" })
      expect(github.rest.issues.updateComment).not.toHaveBeenCalled()
      expect(github.rest.issues.createComment).toHaveBeenCalledTimes(1)
    })
  })

  describe("reportFailure", () => {
    it("upserts a scan failed comment including short headSha", async () => {
      const { github, context, core } = createMocks([
        {
          id: 55,
          body: `${MARKER}\n**Security scan:** no new findings (\`0000000\`).`,
          user: { login: "github-actions[bot]", type: "Bot" },
        },
      ])

      const res = await reportFailure({
        github,
        context,
        core,
        headSha: "1234567890abcdef",
      })

      expect(res).toEqual({ action: "updated", commentId: 55 })
      expect(github.rest.issues.updateComment).toHaveBeenCalledWith({
        owner: "artsy",
        repo: "private-repo",
        comment_id: 55,
        body: `${MARKER}\n**Security scan:** scan failed on \`1234567\` — see GitHub Actions logs.`,
      })
    })

    it("warns instead of throwing when GitHub API errors", async () => {
      const { github, context, core } = createMocks()
      github.paginate.mockRejectedValue(new Error("API 500"))

      const res = await reportFailure({
        github,
        context,
        core,
        headSha: "1234567890",
      })

      expect(res).toEqual({ action: "failed" })
      expect(core.warning).toHaveBeenCalledWith(
        "PR failure comment failed: API 500"
      )
    })
  })

  describe("runGate scanner gaps", () => {
    const run = async reports => {
      writeReports(tmpDir, reports)
      const { github, context, core } = createMocks()
      const result = await runGate({
        github,
        context,
        core,
        reportsDir: tmpDir,
        mode: "block",
      })
      return { ...result, core }
    }

    it("blocks known malware even though it has no CVSS score", async () => {
      const head = {
        results: [
          {
            source: { path: "/src/package-lock.json" },
            packages: [
              {
                package: { name: "bad", version: "1.0.0" },
                groups: [{ ids: ["GHSA-1"], aliases: ["MAL-1"] }],
              },
            ],
          },
        ],
      }
      const { findings, core } = await run({ "osv-head.json": head })
      expect(findings).toEqual([
        expect.objectContaining({ what: "GHSA-1", severity: "malware" }),
      ])
      expect(core.setFailed).toHaveBeenCalled()
    })

    it("says in the comment when Semgrep could not scan everything", async () => {
      const { text } = await run({
        "semgrep.json": { results: [], errors: [{ path: "a.py" }] },
      })
      expect(text).toContain("Semgrep reported 1 error(s)")
    })

    const hit = (sha, fingerprint) => ({
      rule_id: "r",
      attributes: { "git.sha": sha },
      match: { fingerprint },
    })
    const complete = findings => ({ findings, scan: { state: "complete" } })

    it("drops only merge-commit secrets already in the merge base", async () => {
      const { findings } = await run({
        "betterleaks.json": complete([
          hit("merge00", "old"),
          hit("merge00", "new"),
          hit("plain00", "old"),
        ]),
        "betterleaks-base.json": complete([hit("", "old")]),
        "merge-commits.txt": "merge00\n",
      })
      expect(findings.map(f => [f.commit, f.fingerprint])).toEqual([
        ["merge00", "new"],
        ["plain00", "old"],
      ])
    })

    it("fails closed when the merge-base secret scan is incomplete", async () => {
      await expect(
        run({
          "betterleaks-base.json": { findings: [] },
          "merge-commits.txt": "merge00\n",
        })
      ).rejects.toThrow("Incomplete Betterleaks scan")
    })
  })

  describe("runGate", () => {
    it("fails closed on invalid mode", async () => {
      writeReports(tmpDir)
      const { github, context, core } = createMocks()

      await expect(
        runGate({ github, context, core, reportsDir: tmpDir, mode: "invalid" })
      ).rejects.toThrow(/Invalid security-scan mode/)
    })

    it("fails closed when a report file is missing or incomplete", async () => {
      writeReports(tmpDir, { "betterleaks.json": null })
      const { github, context, core } = createMocks()

      await expect(
        runGate({ github, context, core, reportsDir: tmpDir, mode: "warn" })
      ).rejects.toThrow()
      expect(core.setOutput).not.toHaveBeenCalled()

      writeReports(tmpDir, {
        "betterleaks.json": { findings: [], scan: { state: "incomplete" } },
      })
      await expect(
        runGate({ github, context, core, reportsDir: tmpDir, mode: "warn" })
      ).rejects.toThrow(/Incomplete Betterleaks scan/)
      expect(core.setOutput).not.toHaveBeenCalled()
    })

    it("warns on Semgrep report.errors", async () => {
      writeReports(tmpDir, {
        "semgrep.json": {
          results: [],
          errors: [{ message: "parse error" }, { message: "timeout" }],
        },
      })
      const { github, context, core } = createMocks()

      await runGate({ github, context, core, reportsDir: tmpDir, mode: "warn" })

      expect(core.warning).toHaveBeenCalledWith(
        "Semgrep reported 2 error(s) (parse errors or rule timeouts)."
      )
    })

    it("logs untruncated findings with Betterleaks fingerprint in a group", async () => {
      const fp = "f".repeat(64)
      writeReports(tmpDir, {
        "betterleaks.json": {
          scan: { state: "complete" },
          findings: [
            {
              rule_id: "aws-secret",
              location: { path: "secrets.env", start_line: 9 },
              attributes: { "git.sha": "abcdef1234567890" },
              match: { fingerprint: fp },
            },
          ],
        },
      })
      const { github, context, core } = createMocks()

      await runGate({
        github,
        context,
        core,
        reportsDir: tmpDir,
        mode: "warn",
        headSha: "abcdef1234567890",
      })

      expect(core.startGroup).toHaveBeenCalledWith(
        "All security scan findings (1)"
      )
      expect(core.info).toHaveBeenCalledWith(
        `[Betterleaks] | secrets.env:9 | aws-secret | secret | commit=abcdef1 | fingerprint=${fp}`
      )
      expect(core.endGroup).toHaveBeenCalledTimes(1)
    })

    it("warns and annotates comment on unscored OSV advisories without failing block mode", async () => {
      writeReports(tmpDir, {
        "osv-head.json": {
          results: [
            {
              source: { path: "/src/Gemfile.lock" },
              packages: [
                {
                  package: { name: "rack", version: "2.2.0" },
                  groups: [{ ids: ["GHSA-unscored"], max_severity: "" }],
                },
              ],
            },
          ],
        },
      })
      const { github, context, core } = createMocks()

      const res = await runGate({
        github,
        context,
        core,
        reportsDir: tmpDir,
        mode: "block",
        headSha: "1122334455",
      })

      expect(res.findings).toHaveLength(0)
      expect(res.unscoredOsv).toHaveLength(1)
      expect(core.warning).toHaveBeenCalledWith(
        "Unscored OSV advisory (non-blocking): GHSA-unscored in rack@2.2.0 (Gemfile.lock)"
      )
      expect(res.text).toContain("1 new unscored OSV advisory(ies)")
      expect(core.setFailed).not.toHaveBeenCalled()
    })

    it("exits clean in warn mode even when findings exist", async () => {
      writeReports(tmpDir, {
        "semgrep.json": {
          results: [
            {
              path: "app.js",
              start: { line: 5 },
              check_id: "js.eval",
              extra: { severity: "ERROR" },
            },
          ],
        },
      })
      const { github, context, core } = createMocks()

      const res = await runGate({
        github,
        context,
        core,
        reportsDir: tmpDir,
        mode: "warn",
      })

      expect(res.findings).toHaveLength(1)
      expect(core.info).toHaveBeenCalledWith(res.text)
      expect(github.rest.issues.createComment).toHaveBeenCalledTimes(1)
      expect(core.setFailed).not.toHaveBeenCalled()
    })

    it("calls core.setFailed in block mode when findings exist", async () => {
      writeReports(tmpDir, {
        "semgrep.json": {
          results: [
            {
              path: "app.js",
              start: { line: 5 },
              check_id: "js.eval",
              extra: { severity: "ERROR" },
            },
          ],
        },
      })
      const { github, context, core } = createMocks()

      await runGate({
        github,
        context,
        core,
        reportsDir: tmpDir,
        mode: "block",
      })

      expect(core.setOutput).toHaveBeenCalledWith("commented", "true")
      expect(core.setFailed).toHaveBeenCalledWith(
        "Security scan found 1 new finding(s)."
      )
    })

    it("does not bypass block failure if PR comment API throws", async () => {
      writeReports(tmpDir, {
        "semgrep.json": {
          results: [
            {
              path: "app.js",
              start: { line: 5 },
              check_id: "js.eval",
              extra: { severity: "ERROR" },
            },
          ],
        },
      })
      const { github, context, core } = createMocks()
      github.paginate.mockRejectedValue(new Error("GitHub 502 Bad Gateway"))

      await runGate({
        github,
        context,
        core,
        reportsDir: tmpDir,
        mode: "block",
      })

      expect(core.warning).toHaveBeenCalledWith(
        "PR comment failed: GitHub 502 Bad Gateway"
      )
      expect(core.setOutput).not.toHaveBeenCalled()
      expect(core.setFailed).toHaveBeenCalledWith(
        "Security scan found 1 new finding(s)."
      )
    })

    it("passes cleanly in block mode when there are no new findings", async () => {
      writeReports(tmpDir)
      const { github, context, core } = createMocks()

      const res = await runGate({
        github,
        context,
        core,
        reportsDir: tmpDir,
        mode: "block",
        headSha: "fedcba987654",
      })

      expect(res.findings).toHaveLength(0)
      expect(github.rest.issues.createComment).toHaveBeenCalledWith({
        owner: "artsy",
        repo: "private-repo",
        issue_number: 123,
        body: `${MARKER}\n**Security scan:** no new findings (\`fedcba9\`).`,
      })
      expect(core.setOutput).toHaveBeenCalledWith("commented", "true")
      expect(core.setFailed).not.toHaveBeenCalled()
    })
  })
})
