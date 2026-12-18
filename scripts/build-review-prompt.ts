import { execFileSync } from "child_process"
import { randomUUID } from "crypto"
import * as fs from "fs"
import * as yaml from "js-yaml"
import * as os from "os"
import * as path from "path"
import {
  addDirArgs,
  cloneRelatedRepos,
  formatRelatedReposSection,
  parseRelatedRepos,
  type RelatedRepo,
} from "./related-repos"
import {
  diffPathspec,
  fenced,
  git,
  MAX_DIFF_BYTES,
  renderDiff,
} from "./review-diff"
import {
  type AnsweredThread,
  fetchAnsweredThreads,
  findPreviousGeminiReview,
  findPreviousReview,
  formatRereviewSection,
  type ReviewMode,
  resolveReviewMode,
} from "./review-mode"
import { classifyDiff, type DiffRisk, type ReviewTier } from "./review-risk"
import { formatStackSkillsSection, resolveStackSkills } from "./stack-skills"
import {
  formatTopicSkillsSection,
  topicSkillPath,
  topicSkillsFor,
} from "./topic-skills"

/**
 * Build the review prompt from review/prompt.md plus repo-specific configuration.
 *
 * Repos can create a .agent-review.yml file (formerly .claude-review.yml) with:
 * - prompt: Complete custom prompt (replaces review/prompt.md)
 * - focus_areas: Array of specific things to watch for (added to the prompt)
 * - ignore_paths: Glob patterns for files to skip
 * - context: Additional context about the codebase
 * - related_repos: Other artsy/<name> repos that related-repos experiment reviews can
 *   read. Read from the default branch, so a PR cannot grant its own review access to a
 *   repo
 *
 * The lean reviews experiment adds AGENTS.md and the diff in the prompt, and re-reviews of
 * only what changed since the last review. A PR is in it when its author is listed in
 * lean-reviews-experiment/participants.yml, or when it carries the LEAN_LABEL. See
 * lean-reviews-experiment/README.md. Related repos, security, best practices, merge
 * risk and Gemini are their own experiments; see review/experiments.md.
 */

interface ExcludeConfig {
  title_patterns?: string[]
  disable_defaults?: boolean
}

interface RepoConfig {
  prompt?: string
  focus_areas?: string[]
  ignore_paths?: string[]
  context?: string
  exclude?: ExcludeConfig
  related_repos?: string[]
}

/** Label that opts a single PR into lean reviews without enrolling its author. */
export const LEAN_LABEL = "ai-review-lean"

/** The label from before the rename to lean reviews, still accepted on open PRs. */
export const LEAN_LEGACY_LABEL = "ai-review-experiment"

/** Label that opts a single PR into the related-repos experiment. */
export const RELATED_REPOS_LABEL = "ai-review-related-repos"

/** Label that opts a single PR into the best-practices experiment. */
export const BEST_PRACTICES_LABEL = "ai-review-best-practices"

/** Label that opts a single PR into the security experiment. */
export const SECURITY_LABEL = "security-review"

/** Label that opts a single PR into the replies experiment. */
export const REPLIES_LABEL = "ai-review-replies"

/** Label that opts a single PR into the conversations experiment. */
export const CONVERSATIONS_LABEL = "ai-review-conversations"

/** Label that opts a single PR into the outcome experiment. */
export const OUTCOME_LABEL = "ai-review-outcome"

/** Label that opts a single PR into the missed-findings experiment. */
export const MISSED_FINDINGS_LABEL = "ai-review-missed-findings"

/** Label that opts a single PR into the merge risk experiment. */
export const MERGE_RISK_LABEL = "ai-review-merge-risk"

/** Label that opts a single PR into the Gemini experiment. */
export const GEMINI_LABEL = "ai-review-gemini"

/**
 * Antigravity's model names for the Gemini experiment: the effort is part of the name,
 * and the gateway sees Google's ID without it. Light changes get the cheaper model,
 * as Claude's do.
 */
export const GEMINI_STANDARD_MODEL = "gemini-4-neon-high"
export const GEMINI_LIGHT_MODEL = "gemini-3.8-flash-medium"

export const geminiModelFor = (tier: ReviewTier): string =>
  tier === "light" ? GEMINI_LIGHT_MODEL : GEMINI_STANDARD_MODEL

/** Label that opts a single PR into the LiteLLM experiment, in a repo that passes the key. */
export const LITELLM_LABEL = "ai-review-litellm"

export const DEFAULT_MODEL = "claude-opus-5-5"

export const REVIEW_EFFORT = "high"

/** Light experiment reviews: docs-only or small diffs away from sensitive code. */
export const LIGHT_MODEL = "claude-sonnet-5-5"

export const LIGHT_EFFORT = "medium"

/**
 * Prompt and experiment files live in this repo's checkout, never in the PR under
 * review, so a PR author cannot swap in their own review prompt through their changes.
 */
const toolingPath = (...parts: string[]): string =>
  path.join(__dirname, "..", ...parts)

export const loadReviewPrompt = (): string =>
  fs.readFileSync(toolingPath("review", "prompt.md"), "utf8")

const loadParticipantsFile = (
  experiment: string
): Record<string, unknown> | null => {
  const participantsPath = toolingPath(experiment, "participants.yml")

  if (!fs.existsSync(participantsPath)) {
    return null
  }

  try {
    return yaml.load(fs.readFileSync(participantsPath, "utf8")) as Record<
      string,
      unknown
    > | null
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`Warning: Failed to parse participants.yml: ${message}`)
    return null
  }
}

/** A list in an experiment's participants.yml, lowercased. */
const loadEnrolment = (
  experiment: string,
  key: "participants" | "repos"
): string[] => {
  const entries = loadParticipantsFile(experiment)?.[key]

  if (!Array.isArray(entries)) {
    return []
  }

  return entries
    .filter((entry): entry is string => typeof entry === "string")
    .map(entry => entry.toLowerCase())
}

/** Whether an experiment's participants.yml sets `everyone: true`. */
const enrolsEveryone = (experiment: string): boolean =>
  loadParticipantsFile(experiment)?.everyone === true

/** Logins in an experiment's participants.yml, lowercased. */
export const loadParticipants = (
  experiment = "lean-reviews-experiment"
): string[] => loadEnrolment(experiment, "participants")

/**
 * Labels arrive from the workflow as a JSON array. Fall back to a comma-separated
 * list so a hand-set PR_LABELS still works when testing locally.
 */
export const parseLabels = (raw: string | undefined): string[] => {
  if (!raw) {
    return []
  }

  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return parsed
        .map(label => (typeof label === "string" ? label : (label?.name ?? "")))
        .filter((label: string) => label.length > 0)
    }
  } catch {
    // Not JSON, treat it as a comma-separated list
  }

  return raw
    .split(",")
    .map(label => label.trim())
    .filter(label => label.length > 0)
}

/**
 * Whether this review is in the lean reviews experiment: every PR when participants.yml
 * sets `everyone: true`, otherwise listed authors and labelled PRs.
 */
export const inLeanReviews = (
  author: string | undefined,
  labels: string[]
): boolean => {
  if (
    labels.some(label =>
      [LEAN_LABEL, LEAN_LEGACY_LABEL].includes(label.toLowerCase())
    )
  ) {
    return true
  }

  if (enrolsEveryone("lean-reviews-experiment")) {
    return true
  }

  if (!author) {
    return false
  }

  return loadParticipants().includes(author.toLowerCase())
}

/**
 * Whether this review reads related repos: listed authors, every PR in a listed repo,
 * and labelled PRs.
 */
export const inRelatedReposExperiment = (
  author: string | undefined,
  labels: string[],
  repo: string | undefined
): boolean =>
  labels.some(label => label.toLowerCase() === RELATED_REPOS_LABEL) ||
  (!!author &&
    loadParticipants("related-repos-experiment").includes(
      author.toLowerCase()
    )) ||
  (!!repo &&
    loadEnrolment("related-repos-experiment", "repos").includes(
      repo.toLowerCase()
    ))

export const hasSecurityLabel = (labels: string[]): boolean =>
  labels.some(label => label.toLowerCase() === SECURITY_LABEL)

/**
 * Adding the label asks for a security read now. The PR has usually been reviewed at
 * its current commit already, so a re-review would skip and the pass would never run.
 */
export const securityLabelJustAdded = (
  triggerLabel: string | undefined
): boolean => triggerLabel?.toLowerCase() === SECURITY_LABEL

/**
 * A full review when the security label was just added, else the usual choice. Gemini
 * builds on its own earlier review, never Claude's, so it never reads Claude's summary.
 */
export const pickReviewMode = (
  triggerLabel: string | undefined,
  repo: string | undefined,
  prNumber: string | undefined,
  ignorePaths: string[],
  inLean: boolean,
  forGemini = false
): ReviewMode =>
  securityLabelJustAdded(triggerLabel)
    ? { mode: "full", reason: `${SECURITY_LABEL} label just added` }
    : resolveReviewMode(
        repo,
        prNumber,
        ignorePaths,
        inLean,
        forGemini ? findPreviousGeminiReview : findPreviousReview
      )

/**
 * Whether this review is in the security experiment: listed authors, every PR in a
 * listed repo, and labelled PRs.
 */
export const inSecurityExperiment = (
  author: string | undefined,
  labels: string[],
  repo: string | undefined
): boolean =>
  hasSecurityLabel(labels) ||
  (!!author &&
    loadParticipants("security-experiment").includes(author.toLowerCase())) ||
  (!!repo &&
    loadEnrolment("security-experiment", "repos").includes(repo.toLowerCase()))

/**
 * Whether this review is in the best-practices experiment: listed authors, every PR in a
 * listed repo, and labelled PRs.
 */
export const inBestPractices = (
  author: string | undefined,
  labels: string[],
  repo?: string
): boolean =>
  labels.some(label => label.toLowerCase() === BEST_PRACTICES_LABEL) ||
  (!!author &&
    loadParticipants("best-practices-experiment").includes(
      author.toLowerCase()
    )) ||
  (!!repo &&
    loadEnrolment("best-practices-experiment", "repos").includes(
      repo.toLowerCase()
    ))

/** Whether this review is in the replies experiment: listed authors and labelled PRs. */
export const inReplies = (
  author: string | undefined,
  labels: string[]
): boolean =>
  labels.some(label => label.toLowerCase() === REPLIES_LABEL) ||
  (!!author &&
    loadParticipants("replies-experiment").includes(author.toLowerCase()))

/**
 * Whether Claude answers replies on its inline threads, in the thread itself: listed
 * authors and labelled PRs. See conversations-experiment/README.md.
 */
export const inConversations = (
  author: string | undefined,
  labels: string[]
): boolean =>
  labels.some(label => label.toLowerCase() === CONVERSATIONS_LABEL) ||
  (!!author &&
    loadParticipants("conversations-experiment").includes(author.toLowerCase()))

/**
 * Whether a merged PR is in the outcome experiment: every PR when participants.yml sets
 * `everyone: true`, otherwise listed authors and labelled PRs.
 */
export const inOutcome = (
  author: string | undefined,
  labels: string[]
): boolean =>
  labels.some(label => label.toLowerCase() === OUTCOME_LABEL) ||
  enrolsEveryone("outcome-experiment") ||
  (!!author &&
    loadParticipants("outcome-experiment").includes(author.toLowerCase()))

/**
 * Whether a merged PR is in the missed-findings experiment: every PR when participants.yml
 * sets `everyone: true`, otherwise listed authors and labelled PRs.
 */
export const inMissedFindings = (
  author: string | undefined,
  labels: string[]
): boolean =>
  labels.some(label => label.toLowerCase() === MISSED_FINDINGS_LABEL) ||
  enrolsEveryone("missed-findings-experiment") ||
  (!!author &&
    loadParticipants("missed-findings-experiment").includes(
      author.toLowerCase()
    ))

/**
 * Whether this review is in the merge risk experiment: every PR when participants.yml
 * sets `everyone: true`, otherwise listed authors and labelled PRs.
 */
export const inMergeRisk = (
  author: string | undefined,
  labels: string[]
): boolean =>
  labels.some(label => label.toLowerCase() === MERGE_RISK_LABEL) ||
  enrolsEveryone("merge-risk-experiment") ||
  (!!author &&
    loadParticipants("merge-risk-experiment").includes(author.toLowerCase()))

/** Whether this PR also gets a Gemini review: listed authors and labelled PRs. */
export const inGemini = (
  author: string | undefined,
  labels: string[],
  repo?: string
): boolean =>
  labels.some(label => label.toLowerCase() === GEMINI_LABEL) ||
  (!!author &&
    loadParticipants("gemini-experiment").includes(author.toLowerCase())) ||
  (!!repo &&
    loadEnrolment("gemini-experiment", "repos").includes(repo.toLowerCase()))

/**
 * Whether this review is in the LiteLLM experiment: listed authors, every PR in a listed
 * repo, and labelled PRs. It goes through the gateway only when pickGateway agrees.
 */
export const inLiteLLM = (
  author: string | undefined,
  labels: string[],
  repo?: string
): boolean =>
  labels.some(label => label.toLowerCase() === LITELLM_LABEL) ||
  (!!author &&
    loadParticipants("litellm-experiment").includes(author.toLowerCase())) ||
  (!!repo &&
    loadEnrolment("litellm-experiment", "repos").includes(repo.toLowerCase()))

export interface Gateway {
  baseUrl: string
  /** The header the gateway's edge check reads; the caller's litellm-edge-token is its value. */
  edgeHeader?: string
}

/** Hosts the gateway can be on. Enrolled repos send their LiteLLM key and diffs there. */
const GATEWAY_HOST = /(^|\.)artsy\.net$/

/**
 * The gateway in litellm-experiment/participants.yml. Undefined unless `base_url` is an
 * https URL on artsy.net, so a typo or a bad edit sends reviews to Anthropic instead of
 * handing the key to another host.
 */
export const loadGateway = (): Gateway | undefined => {
  const file = loadParticipantsFile("litellm-experiment")
  const baseUrl =
    typeof file?.base_url === "string"
      ? file.base_url.trim().replace(/\/+$/, "")
      : ""
  if (!/^https:\/\/[^\s/]+(\/\S*)?$/.test(baseUrl)) {
    return undefined
  }
  let host: string
  try {
    const url = new URL(baseUrl)
    if (url.username || url.password || url.port) {
      return undefined
    }
    host = url.hostname
  } catch {
    return undefined
  }
  if (!GATEWAY_HOST.test(host)) {
    return undefined
  }
  const edgeHeader =
    typeof file?.edge_header === "string" &&
    /^[A-Za-z0-9-]+$/.test(file.edge_header)
      ? file.edge_header
      : undefined
  return edgeHeader ? { baseUrl, edgeHeader } : { baseUrl }
}

/**
 * Whether Claude's calls must go through the gateway: PRs in the LiteLLM experiment, and
 * every PR when the caller passes no Anthropic key, only the LiteLLM one.
 */
export const needsGateway = (
  inExperiment: boolean,
  hasAnthropicKey: boolean
): boolean => inExperiment || !hasAnthropicKey

/**
 * The gateway this review goes through: only when the PR needs it and the caller passed
 * `litellm-api-key`. Otherwise the review calls Anthropic directly.
 */
export const pickGateway = (
  inExperiment: boolean,
  hasKey: boolean,
  gateway: Gateway | undefined = inExperiment && hasKey
    ? loadGateway()
    : undefined
): Gateway | undefined => (inExperiment && hasKey ? gateway : undefined)

export interface TraceContext {
  repo?: string
  pr?: string
  job: "review" | "judge"
  tier?: ReviewTier
  runUrl?: string
}

/**
 * Headers that label a review's calls in LiteLLM. Tags give spend per repo and job in
 * its UI; spend-logs metadata reaches each Phoenix span, so traces can be found by PR.
 * Values come from the Actions environment and are checked, so none can add a header.
 */
export const gatewayHeaders = ({
  repo,
  pr,
  job,
  tier,
  runUrl,
}: TraceContext): string => {
  const safeRepo = repo && /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo : undefined
  const metadata = {
    repo: safeRepo,
    pr: pr && /^\d+$/.test(pr) ? Number(pr) : undefined,
    job,
    tier,
    run: runUrl && /^https:\/\/[^\s"]+$/.test(runUrl) ? runUrl : undefined,
  }
  const tags = [
    "ai-review",
    `job:${job}`,
    ...(safeRepo ? [`repo:${safeRepo}`] : []),
  ]
  return `x-litellm-tags: ${tags.join(",")}\nx-litellm-spend-logs-metadata: ${JSON.stringify(metadata)}`
}

const runUrl = (): string | undefined => {
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env
  return GITHUB_SERVER_URL && GITHUB_REPOSITORY && GITHUB_RUN_ID
    ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
    : undefined
}

/** The `litellm_headers` step output: gatewayHeaders through a gateway, else empty. */
const headersOutput = (
  gateway: Gateway | undefined,
  job: TraceContext["job"],
  tier?: ReviewTier
): string => {
  const headers = gateway
    ? gatewayHeaders({
        repo: process.env.GITHUB_REPOSITORY,
        pr: process.env.PR_NUMBER,
        job,
        tier,
        runUrl: runUrl(),
      })
    : ""
  const delimiter = `EOF_${randomUUID()}`
  return `litellm_headers<<${delimiter}\n${headers}\n${delimiter}\n`
}

/**
 * Claude Code CLI flags that select the model for this review. Through a gateway, Claude Code can't tell the model has a 1M context window and
 * budgets 200K, so the model names carry the `[1m]` selector.
 */
export const resolveModelArgs = (
  model: string,
  tier: ReviewTier = "standard",
  gateway = false
): string => {
  const name = (id: string): string => (gateway ? `"${id}[1m]"` : id)
  if (tier === "light") {
    return `--model ${name(LIGHT_MODEL)} --effort ${LIGHT_EFFORT}`
  }
  return `--model ${name(model)} --effort ${REVIEW_EFFORT}`
}

const FULL_REVIEW: ReviewMode = { mode: "full", reason: "" }

/** What this run reviews: the whole PR, or on a re-review the changes since the last one. */
export const reviewRange = (
  baseRef: string | undefined,
  reviewMode: ReviewMode
): string | undefined =>
  reviewMode.mode === "rereview"
    ? `${reviewMode.previous.sha}..HEAD`
    : baseRef && `origin/${baseRef}...HEAD`

/**
 * Reads the diff once for the experiments that need it. Lean reviews of
 * light diffs get LIGHT_MODEL, unless the caller set its own model. Security-experiment
 * reviews use the sensitive files. Any failure to read the diff means standard, with no
 * sensitive files.
 */
export const assessChanges = (
  groups: { review: boolean; security: boolean },
  model: string,
  range: string | undefined,
  ignorePaths: string[]
): { tier: ReviewTier; reason: string; sensitive: string[] } => {
  if (!groups.review && !groups.security) {
    return {
      tier: "standard",
      reason: "not in the review or security experiment",
      sensitive: [],
    }
  }
  if (!range) {
    return { tier: "standard", reason: "no base branch", sensitive: [] }
  }

  let risk: DiffRisk
  try {
    risk = classifyDiff(range, ignorePaths)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      tier: "standard",
      reason: `could not read the diff: ${message}`,
      sensitive: [],
    }
  }
  if (!groups.review) {
    return {
      tier: "standard",
      reason: "not in the lean reviews experiment",
      sensitive: risk.sensitive,
    }
  }
  if (model !== DEFAULT_MODEL) {
    return {
      tier: "standard",
      reason: `caller set model ${model}`,
      sensitive: risk.sensitive,
    }
  }
  return risk
}

const MAX_SECURITY_FILES = 30

/**
 * The subagent in .claude/agents. Namespaced, because Claude Code prefers an agent of
 * the same name in the repo under review, which a PR could add.
 */
export const SECURITY_AGENT = "duchamp-security-reviewer"

/**
 * Writes the diff the subagent reads, so the reviewer doesn't copy it into the Agent
 * call. The labelled pass covers every file. Undefined when git or the write fails.
 */
export const writeSecurityDiff = (
  range: string,
  files: string[] | null,
  ignorePaths: string[],
  dir: string = process.env.RUNNER_TEMP || os.tmpdir()
): string | undefined => {
  try {
    const pathspec = files
      ? files.map(file => `:(literal)${file}`)
      : diffPathspec(ignorePaths)
    const diffPath = path.join(dir, "security.diff")
    fs.writeFileSync(diffPath, git(["diff", range, "--", ...pathspec]))
    return diffPath
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`Warning: Failed to write the security diff: ${message}`)
    return undefined
  }
}

/**
 * Hands the security read to the SECURITY_AGENT subagent, for security-experiment PRs
 * that touch sensitive files or carry SECURITY_LABEL.
 */
export const formatSecuritySection = (
  sensitive: string[],
  labelled: boolean,
  range: string | undefined,
  diffPath?: string
): string => {
  if (!range || (sensitive.length === 0 && !labelled)) {
    return ""
  }

  const listed = sensitive.slice(0, MAX_SECURITY_FILES)
  const more = sensitive.length - listed.length
  const why = labelled
    ? `The PR carries the \`${SECURITY_LABEL}\` label, so the author asked for a security read of the whole change, \`${range}\`.\n`
    : `This PR touches files where a small change can open a security hole:\n\n${listed.map(f => `- \`${f}\``).join("\n")}${more > 0 ? `\n- and ${more} more` : ""}\n`
  const scope = labelled ? "every changed file" : "the files above"
  const handoff = diffPath
    ? `give it the list of ${scope} and the path \`${diffPath}\`, which holds \`git diff ${range}\` for them. It reads the diff from there; do not copy the diff into the call.`
    : `give it the list of ${scope} and the diff hunks for them from \`git diff ${range}\`.`

  return [
    "\n## Security Pass\n",
    why,
    `This step is required. As soon as you have the diff, start the security subagent: call the Agent tool (it may be listed as Task) with \`subagent_type: "${SECURITY_AGENT}"\`. It can read files but cannot run git, so ${handoff} A review that ends without it has not been delivered. If the Agent tool says \`${SECURITY_AGENT}\` does not exist, do this security read yourself and say so in the summary.\n`,
    'Its leads are claims to check, like the PR description. Verify each one against the code as "Verify Before You Claim" says. Post the ones that hold up as security findings, in the full-paragraph format. Drop the rest; do not post a lead you could not confirm.\n',
    "In the summary, say in one line that the security pass ran and how many of its leads you posted.\n",
  ].join("\n")
}

/**
 * Asks for a Merge Risk block in the summary, from the merge-risk skill in
 * .claude/experiment-skills, which the workflow installs only for these reviews.
 */
export const formatMergeRiskSection = (range: string | undefined): string => {
  if (!range) {
    return ""
  }

  return [
    "\n## Merge Risk\n",
    `After you read the diff and before you write the summary, run the \`merge-risk\` skill with the Skill tool. Rate the whole PR, \`${range}\`, even when this review covers fewer commits.\n`,
    "- Put its Merge Risk block in the summary right after `### Summary`. It sits alongside the verdict and does not change it.",
    "- A risk it finds that is a real bug in this PR is a finding: post it under the usual severity rules, and point to it from the block instead of repeating it.",
    "- Skip any step that asks the user something or runs code. You can read files and run git and gh, nothing else.",
    "- If the Skill tool says `merge-risk` does not exist, write `### Merge Risk: skipped, skill not found` in its place so the gap shows.\n",
  ].join("\n")
}

/** The repo's review config, at its root. */
export const CONFIG_FILE = ".agent-review.yml"
/** The config's old name, still read when CONFIG_FILE is missing. Deprecated. */
export const LEGACY_CONFIG_FILE = ".claude-review.yml"

const warnLegacyConfig = (): void => {
  console.log(
    `::warning::${LEGACY_CONFIG_FILE} is deprecated. Rename it to ${CONFIG_FILE}; the review still reads the old name for now.`
  )
}

export const loadRepoConfig = (): RepoConfig | null => {
  const name = [CONFIG_FILE, LEGACY_CONFIG_FILE].find(file =>
    fs.existsSync(path.join(process.cwd(), file))
  )
  if (!name) {
    return null
  }
  if (name === LEGACY_CONFIG_FILE) {
    warnLegacyConfig()
  }

  try {
    const content = fs.readFileSync(path.join(process.cwd(), name), "utf8")
    return yaml.load(content) as RepoConfig
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`Warning: Failed to parse ${name}: ${message}`)
    return null
  }
}

export const buildPrompt = (): string => {
  const repoConfig = loadRepoConfig()

  // If repo provides a complete custom prompt, use it directly
  if (repoConfig?.prompt) {
    return repoConfig.prompt
  }

  // Otherwise, build from the review prompt + customizations
  const sections = [loadReviewPrompt()]

  if (repoConfig) {
    // Add repo-specific context
    if (repoConfig.context) {
      sections.push(`\n## Repository Context\n\n${repoConfig.context}\n`)
    }

    // Add focus areas
    if (repoConfig.focus_areas && repoConfig.focus_areas.length > 0) {
      const focusItems = repoConfig.focus_areas
        .map(area => `- ${area}`)
        .join("\n")
      sections.push(
        `\n## Additional Focus Areas\n\nPay special attention to:\n${focusItems}\n`
      )
    }

    // Add ignore paths
    if (repoConfig.ignore_paths && repoConfig.ignore_paths.length > 0) {
      const ignoreItems = repoConfig.ignore_paths
        .map(pattern => `- ${pattern}`)
        .join("\n")
      sections.push(
        `\n## Files to Skip\n\nDo not review changes in:\n${ignoreItems}\n`
      )
    }
  }

  return sections.join("")
}

/**
 * Read the repo config from the default branch, so adding a related repo takes a
 * merged, reviewed change. Not the PR's base branch: the author picks that, and can
 * point the PR at a branch they pushed themselves. The review job checks out with
 * fetch-depth: 0, so origin/<default> is available.
 */
export const loadDefaultBranchRepoConfig = (
  defaultBranch: string | undefined
): RepoConfig | null => {
  if (!defaultBranch) {
    return null
  }

  for (const name of [CONFIG_FILE, LEGACY_CONFIG_FILE]) {
    let content: string
    try {
      content = execFileSync(
        "git",
        ["show", `origin/${defaultBranch}:${name}`],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }
      )
    } catch {
      continue
    }
    try {
      return yaml.load(content) as RepoConfig
    } catch {
      return null
    }
  }
  return null
}

/** Clone the repo's related repos when this review uses them (see inRelatedReposExperiment). */
export const resolveRelatedRepos = (enabled: boolean): RelatedRepo[] => {
  const repos = parseRelatedRepos(
    loadDefaultBranchRepoConfig(process.env.DEFAULT_BRANCH)?.related_repos,
    process.env.GITHUB_REPOSITORY
  )

  if (repos.length === 0) {
    return []
  }

  if (!enabled) {
    console.log(
      "Ignoring related_repos: only PRs in the related-repos experiment read them"
    )
    return []
  }

  const destRoot = path.join(process.env.RUNNER_TEMP || os.tmpdir(), "related")
  return cloneRelatedRepos(
    repos,
    destRoot,
    process.env.RELATED_REPOS_TOKEN || undefined
  )
}

/**
 * The prompt reaches claude-code-action as an input, which the runner passes as one
 * environment variable. Linux caps a single one at 128 KB; MAX_PROMPT_BYTES leaves
 * room for the workflow's own text around the prompt.
 */
export const MAX_PROMPT_BYTES = 120_000
export const MAX_INSTRUCTIONS_BYTES = 20_000

/** A PR controls these files, so a symlink could point at the runner's secrets. */
const readRegularFile = (file: string): string | undefined => {
  const filePath = path.join(process.cwd(), file)
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false })
  if (!stat?.isFile()) {
    return undefined
  }
  return fs.readFileSync(filePath, "utf8")
}

/** CLAUDE.md imports AGENTS.md, or is a symlink to it. readlink reads nothing through the link. */
const claudeMdLoadsAgentsMd = (): boolean => {
  const filePath = path.join(process.cwd(), "CLAUDE.md")
  if (fs.lstatSync(filePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return path.basename(fs.readlinkSync(filePath)) === "AGENTS.md"
  }
  return readRegularFile("CLAUDE.md")?.includes("@AGENTS.md") ?? false
}

/**
 * Inline the repo's root AGENTS.md, which the reviewer would otherwise spend a turn
 * reading. The action already loads CLAUDE.md, and AGENTS.md with it when CLAUDE.md
 * imports it, so those stay out.
 */
export const formatInstructionsSection = (): string => {
  if (claudeMdLoadsAgentsMd()) {
    return ""
  }

  const content = readRegularFile("AGENTS.md")
  if (content === undefined) {
    return ""
  }

  if (Buffer.byteLength(content) > MAX_INSTRUCTIONS_BYTES) {
    return "\n## Repository Instructions\n\nRead `AGENTS.md` in the repo root first; it is too large to include here.\n"
  }

  return [
    "\n## Repository Instructions\n",
    "The repo's root AGENTS.md, already read for you. Do not read it again.\n",
    fenced(content, "markdown"),
    "",
  ].join("\n")
}

/**
 * Inline the PR diff, minus lockfiles and the repo's ignore_paths. Over maxBytes, give
 * the file list instead and leave the reviewer to read the diff per file.
 */
export const formatDiffSection = (
  baseRef: string | undefined,
  ignorePaths: string[],
  maxBytes: number = MAX_DIFF_BYTES
): string => {
  if (!baseRef) {
    return ""
  }

  const range = `origin/${baseRef}...HEAD`
  const runGitDiff = `\n## The Diff\n\nRun \`git diff ${range}\` to see the changes.\n`
  if (maxBytes <= 0) {
    return runGitDiff
  }

  try {
    const { inlined, block } = renderDiff(range, ignorePaths, maxBytes)
    const intro = inlined
      ? `The full output of \`git diff ${range}\`, leaving out lockfiles and ignored paths. Do not run git diff for it again; read files for the code around it.`
      : `The diff is too large to include. These files changed (lines added, lines removed, path); run \`git diff ${range} -- <path>\` for the ones you need.`
    return ["\n## The Diff\n", `${intro}\n`, block, ""].join("\n")
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`Warning: Failed to read the PR diff: ${message}`)
    return runGitDiff
  }
}

/**
 * The repo instructions and the changes for experiment reviews, sized to what
 * promptBytes leaves under MAX_PROMPT_BYTES, and as a re-review when there is an
 * earlier review to build on. They replace the workflow's steps to read AGENTS.md or
 * CLAUDE.md and run git diff, which other reviews still follow. Returns the mode that
 * ran: full when the re-review fails.
 */
export const formatContextSection = (
  baseRef: string | undefined,
  ignorePaths: string[],
  promptBytes = 0,
  reviewMode: ReviewMode = FULL_REVIEW,
  answered: AnsweredThread[] = []
): { section: string; reviewMode: ReviewMode } => {
  const lead =
    "\n## Context Already Loaded\n\nSkip the steps above to read AGENTS.md or CLAUDE.md and run `git diff`. CLAUDE.md is already in your context, and the sections below give AGENTS.md and the diff, or say what to fetch. When you know several files you need, read them all in one turn rather than one per turn.\n"
  const instructions = formatInstructionsSection()
  const diffBytes = Math.min(
    MAX_DIFF_BYTES,
    MAX_PROMPT_BYTES - promptBytes - Buffer.byteLength(lead + instructions)
  )

  let changes: string | undefined
  if (reviewMode.mode === "rereview" && baseRef) {
    try {
      changes = formatRereviewSection(
        reviewMode.previous,
        baseRef,
        ignorePaths,
        diffBytes,
        answered
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(
        `Warning: Failed to build the re-review section: ${message}`
      )
    }
  }
  if (changes === undefined) {
    return {
      section:
        lead +
        instructions +
        formatDiffSection(baseRef, ignorePaths, diffBytes),
      reviewMode:
        reviewMode.mode === "rereview"
          ? { mode: "full", reason: "could not build the re-review" }
          : reviewMode,
    }
  }
  return { section: lead + instructions + changes, reviewMode }
}

/** Outputs the workflow's later steps need. */
export const formatReviewModeOutputs = (reviewMode: ReviewMode): string =>
  [
    `review_mode=${reviewMode.mode}`,
    `reviewed_since=${reviewMode.mode === "rereview" ? reviewMode.previous.sha.slice(0, 7) : ""}`,
    "",
  ].join("\n")

/** Experiment reviews only: fewer inline comments, so the ones left carry weight. */
export const LEAN_INLINE_SECTION = [
  "\n## Which Findings Go Inline\n",
  'This section narrows "How to Write Comments" and "Report Format". Where they disagree, follow this section.\n',
  "- **Nits never go inline.** List at most three in the summary under `### Nits`, one line each, with a `file:line`. Leave the rest out.",
  "- **Questions go inline only when the answer decides whether the PR is safe to merge**, that is, when one answer would make it blocking or required. Put other questions under Questions for Author in the summary.",
  "- **Score each required finding before you post it.** Rate how likely its trigger is in real use, from 1 (rare edge case) to 5 (most requests or users hit it), and how bad the outcome is, from 1 (cosmetic) to 5 (data loss, outage or security). Multiply the two. If the product is below 6, the finding is not required: put it under Suggestions in the summary and do not post it inline. Do not show the scores in comments.",
  "- **Blocking findings are not scored.** Security, data loss and broken core paths always go inline.",
  "",
].join("\n")

/** Experiment reviews only: a summary that adds to the inline comments instead of repeating them. */
export const LEAN_SUMMARY_SECTION = [
  "\n## Keeping the Summary Short\n",
  'This section narrows "Report Format". Where they disagree, follow this section.\n',
  "- **Open with one or two sentences, 40 words at most.** Give the verdict and the worst problem. Don't list the other findings; the sections below do that.",
  '- **Don\'t repeat inline comments.** Under Critical Issues, give each one line with its `file:line`; the inline comment carries the detail. Under Required Changes, list only findings that have no inline comment. If every one has one, write "See the inline comments."',
  "- **Keep each bullet to about 30 words** under Suggestions, Questions for Author and Nits: one sentence for the problem, one for the fix. Give one example, not several.",
  "- **Ask only what the code can't answer**, in one sentence.",
  "",
].join("\n")

/** The opening lines of every review prompt, Claude's and Gemini's. */
export const formatPreamble = (
  repo = "",
  prNumber = "",
  baseRef = ""
): string =>
  [
    `REPO: ${repo}`,
    `PR NUMBER: ${prNumber}`,
    `BASE BRANCH: ${baseRef}`,
    "",
    "The PR branch has been checked out. You have full access to the codebase.",
    `Use Read, Glob, and Grep to explore files. Use \`git diff origin/${baseRef}...HEAD\` to see changes.`,
    "",
    "If an AGENTS.md or CLAUDE.md file exists in the repo root, read it first for project-specific guidelines.",
    "",
    "",
  ].join("\n")

/**
 * Gemini reviews the same prompt as Claude, in Antigravity CLI. This note goes last and
 * covers only what Antigravity can't do the same way: it has no GitHub tools or subagents.
 */
export const formatAntigravityNote = (prFile: string): string =>
  [
    "\n## Running in Antigravity\n",
    'You are Gemini, running in Antigravity CLI. This prompt was written for Claude Code, so where it names a tool you don\'t have, do the following instead. Where this section disagrees with "How to Deliver Your Review", follow this section.\n',
    "- **You cannot post comments or run `gh`.** Your final message is JSON in the given schema, and the workflow posts it. `summary` is the summary comment, shown next to Claude's. `comments` are the inline comments the prompt asks for, in the same format: `path` from the repo root, and `line` in the PR's version of the file, on a line the PR adds or changes. A comment on any other line can't be posted inline and lands in your column instead.",
    `- **The PR description and comments** are in \`${prFile}\`, saved before this run's reviews. Read it where the prompt says to read the PR description or run \`gh pr view\`.`,
    "- **CLAUDE.md and AGENTS.md are not loaded for you,** whatever the prompt says. Read them from the repo root if they exist.",
    "- **Skills:** where the prompt says to run a skill, read `~/.agents/skills/<name>/SKILL.md` and follow it.",
    "- **Subagents:** you have none. Where the prompt hands work to a subagent, do it yourself and say so in the summary.",
    "- **Read only.** Don't edit files, commit, or run commands that change the checkout.",
    "",
  ].join("\n")

/** The check job's Gemini outputs: Gemini runs only when it has a gateway to call. */
export const formatGeminiCheck = (gateway: Gateway | undefined): string =>
  `gemini=${gateway !== undefined}\ngemini_base_url=${gateway?.baseUrl ?? ""}\n`

/** Writes Gemini's prompt next to the PR file it reads. Undefined when the write fails. */
export const writeGeminiPrompt = (
  prompt: string,
  dir: string = process.env.RUNNER_TEMP || os.tmpdir()
): { promptFile: string; prFile: string } | undefined => {
  const prFile = path.join(dir, "gemini-pr.md")
  const promptFile = path.join(dir, "gemini-prompt.md")
  try {
    fs.writeFileSync(promptFile, prompt + formatAntigravityNote(prFile))
    return { promptFile, prFile }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`Warning: Failed to write the Gemini prompt: ${message}`)
    return undefined
  }
}

/** The prompt in order; experiment reviews get the inline and summary rules before delivery. */
export const assemblePrompt = (
  parts: { head: string; context: string; delivery: string },
  inLean: boolean
): string =>
  parts.head +
  parts.context +
  (inLean ? LEAN_INLINE_SECTION + LEAN_SUMMARY_SECTION : "") +
  parts.delivery

const REVIEW_TOOLS =
  "Read,Glob,Grep,Bash(git diff:*),Bash(git log:*),Bash(git show:*),Bash(gh pr diff:*),Bash(gh pr view:*),Skill,mcp__github_inline_comment__create_inline_comment"

/**
 * Things the review run never needs: merging, pushing, rewriting the checkout, calling the
 * API directly, and reading secret files. The allowlist already leaves them out, so these
 * deny rules are a second lock, for the day someone widens the allowlist. Deny rules are
 * checked before everything else, so injected PR text can't talk its way past them.
 */
export const REVIEW_DENY_RULES = [
  "Bash(gh pr merge:*)",
  "Bash(gh pr close:*)",
  "Bash(gh api:*)",
  "Bash(git push:*)",
  "Bash(git checkout:*)",
  "Bash(git reset:*)",
  "Bash(git clean:*)",
  "Bash(git restore:*)",
  "Read(**/.env)",
  "Read(**/.env.local)",
  "Read(**/.env.production)",
]

/**
 * A Stop hook that sends Claude back when it tries to finish without delivering the
 * summary. See review/hooks/on-stop.sh. The tooling repo is checked out at `.tooling`.
 */
export const stopHookSettings = (mode: "structured" | "comment"): string =>
  JSON.stringify({
    hooks: {
      Stop: [
        {
          hooks: [
            {
              type: "command",
              command: `bash "\${CLAUDE_PROJECT_DIR}/.tooling/review/hooks/on-stop.sh" ${mode}`,
            },
          ],
        },
      ],
    },
  })

const guardArgs = (mode: "structured" | "comment"): string =>
  ` --disallowedTools "${REVIEW_DENY_RULES.join(",")}" --settings '${stopHookSettings(mode)}'`

const SUMMARY_SCHEMA =
  '{"type":"object","properties":{"summary":{"type":"string","description":"The review summary comment, in Markdown"}},"required":["summary"]}'

/**
 * Experiment reviews return the summary, and the workflow posts it with the run's
 * stats and re-review marker as github-actions[bot]. Other reviews post it themselves,
 * so it shows as claude[bot].
 */
export const formatDelivery = (
  inLean: boolean,
  prNumber = "",
  securityPass = false
): { toolArgs: string; section: string } => {
  const tools = securityPass ? `${REVIEW_TOOLS},Agent` : REVIEW_TOOLS
  const inline =
    "Use `mcp__github_inline_comment__create_inline_comment` for inline code comments."
  if (inLean) {
    return {
      toolArgs: `--allowedTools "${tools}" --json-schema '${SUMMARY_SCHEMA}'${guardArgs("structured")}`,
      section: `\n## How to Deliver Your Review\n\n${inline}\nReturn the summary comment as the \`summary\` field of your structured output. The workflow posts it on the PR; do not post it yourself.\n`,
    }
  }
  return {
    toolArgs: `--allowedTools "Bash(gh pr comment:*),${tools}"${guardArgs("comment")}`,
    section: `\n## How to Deliver Your Review\n\n${inline}\nPost the summary comment with \`gh pr comment ${prNumber}\`, once. Only post GitHub comments; do not submit review text as messages.\n`,
  }
}

const main = (): void => {
  const labels = parseLabels(process.env.PR_LABELS)
  const inLean = inLeanReviews(process.env.PR_AUTHOR, labels)
  const inRelatedRepos = inRelatedReposExperiment(
    process.env.PR_AUTHOR,
    labels,
    process.env.GITHUB_REPOSITORY
  )
  const inSecurity = inSecurityExperiment(
    process.env.PR_AUTHOR,
    labels,
    process.env.GITHUB_REPOSITORY
  )
  const labelled = hasSecurityLabel(labels)
  const bestPractices = inBestPractices(
    process.env.PR_AUTHOR,
    labels,
    process.env.GITHUB_REPOSITORY
  )
  const mergeRisk = inMergeRisk(process.env.PR_AUTHOR, labels)
  const replies = inReplies(process.env.PR_AUTHOR, labels)
  const litellm = inLiteLLM(
    process.env.PR_AUTHOR,
    labels,
    process.env.GITHUB_REPOSITORY
  )
  const gateway = pickGateway(
    needsGateway(litellm, process.env.HAS_ANTHROPIC_KEY !== "false"),
    process.env.HAS_LITELLM_KEY === "true"
  )
  const geminiGateway = pickGateway(
    inGemini(process.env.PR_AUTHOR, labels, process.env.GITHUB_REPOSITORY),
    process.env.HAS_LITELLM_KEY === "true"
  )

  // Lets the workflow skip minting the related repos token, decide whether Gemini runs,
  // and point the review and the judges at the gateway.
  if (process.argv.includes("--check-experiment")) {
    const outputPath = process.env.GITHUB_OUTPUT
    if (outputPath) {
      fs.appendFileSync(
        outputPath,
        `experiment=${inLean}\nrelated_repos=${inRelatedRepos}\nlitellm=${gateway !== undefined}\nlitellm_base_url=${gateway?.baseUrl ?? ""}\nlitellm_edge_header=${gateway?.edgeHeader ?? ""}\n${headersOutput(gateway, "judge")}${formatGeminiCheck(geminiGateway)}`
      )
    }
    console.log(`Lean reviews experiment: ${inLean}`)
    console.log(`Related repos: ${inRelatedRepos}`)
    console.log(`Gemini: ${geminiGateway !== undefined}`)
    console.log(
      `LiteLLM: ${gateway ? gateway.baseUrl : litellm ? "in the experiment, but no litellm-api-key or base_url" : false}`
    )
    return
  }

  const ignorePaths = loadRepoConfig()?.ignore_paths ?? []
  const reviewMode = pickReviewMode(
    process.env.TRIGGER_LABEL,
    process.env.GITHUB_REPOSITORY,
    process.env.PR_NUMBER,
    ignorePaths,
    inLean,
    process.env.GEMINI_PROMPT === "true"
  )
  console.log(`Review mode: ${reviewMode.mode} (${reviewMode.reason})`)

  const outputPath = process.env.GITHUB_OUTPUT
  if (reviewMode.mode === "skip") {
    if (outputPath) {
      fs.appendFileSync(outputPath, "review_mode=skip\n")
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `AI review skipped: ${reviewMode.reason}. The earlier review stands.\n`
      )
    }
    return
  }

  const model = process.env.DEFAULT_MODEL || DEFAULT_MODEL
  const range = reviewRange(process.env.BASE_REF, reviewMode)
  const changes = assessChanges(
    { review: inLean, security: inSecurity },
    model,
    range,
    ignorePaths
  )
  console.log(`Review tier: ${changes.tier} (${changes.reason})`)
  // The label asks for the whole change, even on a re-review of a few commits.
  const securityRange = labelled
    ? reviewRange(process.env.BASE_REF, FULL_REVIEW)
    : range
  const security =
    inSecurity && securityRange && (labelled || changes.sensitive.length > 0)
      ? formatSecuritySection(
          changes.sensitive,
          labelled,
          securityRange,
          writeSecurityDiff(
            securityRange,
            labelled ? null : changes.sensitive,
            ignorePaths
          )
        )
      : ""
  console.log(`Security pass: ${security !== ""}`)
  const stack = resolveStackSkills(
    bestPractices,
    process.env.GITHUB_REPOSITORY,
    range,
    ignorePaths
  )
  console.log(
    `Stack skills: ${stack.skills.join(", ") || "none"} (${stack.reason})`
  )
  const topic = topicSkillsFor(process.env.GITHUB_REPOSITORY)
  console.log(`Topic skills: ${topic.map(t => t.skill).join(", ") || "none"}`)

  // Merge risk is about the whole merge, so it rates the PR even on a re-review.
  const mergeRiskSection = mergeRisk
    ? formatMergeRiskSection(reviewRange(process.env.BASE_REF, FULL_REVIEW))
    : ""
  console.log(`Merge risk: ${mergeRiskSection !== ""}`)

  const related = resolveRelatedRepos(inRelatedRepos)
  // These sections go in the head so the diff's budget leaves room for them.
  const promptHead =
    formatPreamble(
      process.env.GITHUB_REPOSITORY,
      process.env.PR_NUMBER,
      process.env.BASE_REF
    ) +
    buildPrompt() +
    formatRelatedReposSection(related, process.env.REPO_PRIVATE === "true") +
    security +
    formatStackSkillsSection(stack.skills) +
    formatTopicSkillsSection(topic) +
    mergeRiskSection
  // The replies are to Claude's inline comments, so Gemini doesn't read them.
  const answered =
    inLean &&
    replies &&
    reviewMode.mode === "rereview" &&
    process.env.GEMINI_PROMPT !== "true"
      ? fetchAnsweredThreads(
          process.env.GITHUB_REPOSITORY,
          process.env.PR_NUMBER,
          process.env.PR_AUTHOR
        )
      : []
  const context = inLean
    ? formatContextSection(
        process.env.BASE_REF,
        ignorePaths,
        Buffer.byteLength(promptHead),
        reviewMode,
        answered
      )
    : { section: "", reviewMode }
  const repliesRead =
    answered.length > 0 && context.reviewMode.mode === "rereview"
  console.log(`Replies read: ${answered.length}`)
  const delivery = formatDelivery(
    inLean,
    process.env.PR_NUMBER,
    security !== ""
  )
  const prompt = assemblePrompt(
    {
      head: promptHead,
      context: context.section,
      delivery: delivery.section,
    },
    inLean
  )
  const modelArgs = [
    resolveModelArgs(model, changes.tier, gateway !== undefined),
    addDirArgs(related),
  ]
    .filter(Boolean)
    .join(" ")
  // Only the Gemini job asks for its prompt, so the review job writes no Gemini files.
  const geminiFiles =
    process.env.GEMINI_PROMPT === "true" ? writeGeminiPrompt(prompt) : undefined

  // Set the output for GitHub Actions
  if (outputPath) {
    // Repo files reach the prompt verbatim, so a guessable delimiter could end it early
    const delimiter = `EOF_${randomUUID()}`
    fs.appendFileSync(
      outputPath,
      `review_prompt<<${delimiter}\n${prompt}\n${delimiter}\nmodel_args=${modelArgs}\ntool_args=${delivery.toolArgs}\nsecurity_pass=${security !== ""}\nbest_practices=${stack.skills.length > 0}\nstack_skills=${stack.skills.join(" ")}\ntopic_skills=${topic.map(topicSkillPath).join(" ")}\nrelated_repos_read=${related.length > 0}\nmerge_risk=${mergeRiskSection !== ""}\nreplies=${repliesRead}\ngemini_prompt_file=${geminiFiles?.promptFile ?? ""}\ngemini_model=${geminiFiles ? geminiModelFor(changes.tier) : ""}\ngemini_pr_file=${geminiFiles?.prFile ?? ""}\ngateway=${gateway ? "litellm" : "anthropic"}\n${headersOutput(gateway, "review", changes.tier)}${formatReviewModeOutputs(context.reviewMode)}`
    )
    console.log("Review prompt written to GITHUB_OUTPUT")
  } else {
    // For local testing, just print the prompt
    console.log(`Model args: ${modelArgs}`)
    console.log(`Tool args: ${delivery.toolArgs}`)
    console.log("Generated review prompt:")
    console.log("---")
    console.log(prompt)
    console.log("---")
  }
}

// Run main if this is the entry point
if (require.main === module) {
  main()
}
