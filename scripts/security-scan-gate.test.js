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
  osvFindings,
  betterleaksFindings,
  mdCode,
  render,
  upsertComment,
  runGate,
} = require("./security-scan-gate")

function writeReports(dir, overrides = {}) {
  const defaults = {
    "semgrep.json": { results: [] },
    "osv-head.json": { results: [] },
    "osv-base.json": { results: [] },
    "betterleaks.json": { findings: [] },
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
    it("extracts tool, where, what, and severity", () => {
      const report = {
        results: [
          {
            path: "app/controllers/users_controller.rb",
            start: { line: 42 },
            check_id: "ruby.rails.security.sql-injection",
            extra: { severity: "ERROR" },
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
      ])
    })
  })

  describe("osvGroups and osvFindings", () => {
    const makeOsvReport = entries => ({
      results: entries.map(({ sourcePath, packages }) => ({
        source: { path: sourcePath },
        packages: packages.map(p => ({
          package: { name: p.name, version: p.version },
          groups: p.groups,
        })),
      })),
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

    it("handles missing source path and non-numeric max_severity safely", () => {
      const head = makeOsvReport([
        {
          sourcePath: "",
          packages: [
            {
              name: "rack",
              version: "2.2.0",
              groups: [
                { ids: ["GHSA-bad-score"], max_severity: "not-a-number" },
                { ids: ["GHSA-high"], max_severity: "8.2" },
              ],
            },
          ],
        },
      ])

      expect(osvFindings(head, { results: [] })).toEqual([
        {
          tool: "OSV",
          where: "rack@2.2.0",
          what: "GHSA-high",
          severity: "CVSS 8.2",
        },
      ])
    })
  })

  describe("betterleaksFindings", () => {
    it("extracts findings with and without commit SHA", () => {
      const report = {
        findings: [
          {
            rule_id: "aws-access-token",
            location: { path: "config/secrets.yml", start_line: 12 },
            attributes: { "git.sha": "abcdef1234567890" },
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
        },
        {
          tool: "Betterleaks",
          where: ".env.example:?",
          what: "generic-api-key",
          severity: "secret",
        },
      ])
    })
  })

  describe("mdCode and render", () => {
    it("escapes newlines, pipes, and backticks", () => {
      expect(mdCode("a|b\nc\r\nd`e")).toBe("a\\|b c d'e")
    })

    it("renders clean run message", () => {
      expect(render([])).toBe(`${MARKER}\n**Security scan:** no new findings.`)
    })

    it("renders table with escaped fields, commit suffix, and overrides footer", () => {
      const text = render([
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
      ])

      expect(text).toContain(MARKER)
      expect(text).toContain("**Security scan:** 2 new finding(s) in this PR.")
      expect(text).toContain(
        "| Semgrep | `src/a\\|b'c.js:10` | `js.rule id` | ERROR |"
      )
      expect(text).toContain(
        "| Betterleaks | `config.yml:3` (`1234567`) | `github-pat` | secret |"
      )
      expect(text).toContain("# nosemgrep: <rule> -- <reason>")
      expect(text).toContain("[[IgnoredVulns]]")
      expect(text).toContain(".betterleaksignore")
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
  })

  describe("upsertComment", () => {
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
      expect(github.paginate).toHaveBeenCalledWith(
        github.rest.issues.listComments,
        {
          owner: "artsy",
          repo: "private-repo",
          issue_number: 123,
          per_page: 100,
        }
      )
      expect(github.rest.issues.createComment).toHaveBeenCalledWith({
        owner: "artsy",
        repo: "private-repo",
        issue_number: 123,
        body: text,
      })
      expect(github.rest.issues.updateComment).not.toHaveBeenCalled()
    })

    it("patches existing bot comment in-place when body changes", async () => {
      const { github, context } = createMocks([
        {
          id: 99,
          body: `${MARKER}\n**Security scan:** 1 new finding(s) in this PR.`,
          user: { login: "github-actions[bot]", type: "Bot" },
        },
      ])
      const text = `${MARKER}\n**Security scan:** no new findings.`

      const res = await upsertComment({ github, context, text })

      expect(res).toEqual({ action: "updated", commentId: 99 })
      expect(github.rest.issues.updateComment).toHaveBeenCalledWith({
        owner: "artsy",
        repo: "private-repo",
        comment_id: 99,
        body: text,
      })
      expect(github.rest.issues.createComment).not.toHaveBeenCalled()
    })

    it("skips PATCH when existing bot comment body is unchanged", async () => {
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

    it("ignores spoofed marker comment posted by a human user", async () => {
      const text = `${MARKER}\n**Security scan:** no new findings.`
      const { github, context } = createMocks([
        {
          id: 77,
          body: `${MARKER}\nspoofed by human`,
          user: { login: "evil-user", type: "User" },
        },
      ])

      const res = await upsertComment({ github, context, text })

      expect(res).toEqual({ action: "created" })
      expect(github.rest.issues.updateComment).not.toHaveBeenCalled()
      expect(github.rest.issues.createComment).toHaveBeenCalledWith({
        owner: "artsy",
        repo: "private-repo",
        issue_number: 123,
        body: text,
      })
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

    it("fails closed when a report file is missing", async () => {
      writeReports(tmpDir, { "betterleaks.json": null })
      const { github, context, core } = createMocks()

      await expect(
        runGate({ github, context, core, reportsDir: tmpDir, mode: "warn" })
      ).rejects.toThrow()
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
      })

      expect(res.findings).toHaveLength(0)
      expect(github.rest.issues.createComment).toHaveBeenCalledWith({
        owner: "artsy",
        repo: "private-repo",
        issue_number: 123,
        body: `${MARKER}\n**Security scan:** no new findings.`,
      })
      expect(core.setFailed).not.toHaveBeenCalled()
    })
  })
})
