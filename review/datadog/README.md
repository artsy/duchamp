# AI review in Datadog

Each review posts its numbers to [volley](https://github.com/artsy/volley), which
forwards them to Datadog as `ai_pr_review.*` metrics. No key is needed: the
"Report review usage" step in `agent-review.yml` sets `VOLLEY_URL`, and every repo
using the shared workflow reports.

| Metric | Type | What |
| --- | --- | --- |
| `reviews` | counter | One per review |
| `cost_cents` | counter | Cost, in cents, because counters take whole numbers |
| `denied_tool_calls` | counter | Tool calls the review was not allowed |
| `tokens` | counter | Tokens, with a `kind` tag: input, cache_write, cache_read or output |
| `cost_usd` | histogram | Cost per review |
| `turns` | histogram | Turns per review |
| `duration_ms` | histogram | Run time per review |
| `inline_comments` | histogram | Inline comments the review asked to post, leaving out failed calls, `confirmed: false` calls and repeats. The action drops probe comments after the session, so this can run slightly high |
| `cache_hit_rate` | histogram | Share of input tokens read from the prompt cache |
| `skill_calls` | counter | Skill tool calls, with a `skill` tag naming the skill |
| `findings` | counter | One per inline comment, sent when the PR merges, for the [outcome experiment](../../outcome-experiment/README.md). Its tags are its own: `repo`, `pr`, `reviewer`, `severity`, `addressed`, `reaction` and `reply` |
| `human_comments` | counter | One per inline thread a human reviewer started, sent when the PR merges, for the [missed-findings experiment](../../missed-findings-experiment/README.md). Its tags are its own: `repo`, `pr`, `category` and `caught` |
| `conversation_replies` | counter | One per answer Claude posts in one of its inline threads, for the [conversations experiment](../../conversations-experiment/README.md). Its tags are its own: `repo`, `pr`, `stance` and `round` |
| `skill_reference_reads` | counter | Reads of a skill's `references/*.md`, with `skill` and `reference` tags |

All of them but `findings`, `human_comments` and `conversation_replies` carry the tags `repo`, `pr`, `group` (experiment, standard or unknown), `mode`
(full, rereview or unknown), `outcome`, `model` and `effort`. Reviews from after the
[Gemini experiment](../../gemini-experiment/README.md) carry `reviewer` (`claude` or
`gemini`). Gemini's reviews carry only `repo`, `pr`, `mode`, `outcome`, `model` and
`reviewer`, plus `cost:estimated` on their cost, which `gemini-usage.ts` works out from
tokens at list price because Antigravity reports none. Every review-level widget outside the
Reviewers section filters them out with `!reviewer:gemini`, so Claude's numbers stay
Claude's. The Outcome section's `findings` widgets don't: they include Gemini's
findings (and Codex's, from before that experiment ended), split by `reviewer`. Reviews from after the
security experiment also carry `security` (true when the
[security pass](../README.md#security-pass) ran). Reviews from after the best-practices
experiment carry `best_practices` (true when the review ran a
[stack skill](../../best-practices-experiment/README.md)). Reviews from after the
related-repos experiment carry `related_repos` (true when the review read a
[related repo](../../related-repos-experiment/README.md)). Reviews from after the merge risk
experiment carry `merge_risk` (true when the prompt asked for a
[Merge Risk block](../../merge-risk-experiment/README.md)). Reviews from after the
replies experiment carry `replies` (true when a re-review read at least one
[reply](../../replies-experiment/README.md)). Reviews from after the
[LiteLLM experiment](../../litellm-experiment/README.md) carry `gateway` (`litellm` or
`anthropic`). `group:experiment` means
[lean reviews](../../lean-reviews-experiment/README.md), which was called the review
experiment when the tag was added; the value stays so the dashboard's history lines
up. Before related repos split out, those reviews also read related repos.

[`../experiments.md`](../experiments.md) lists every experiment and its tag.

Datadog bills custom metrics by the series seen each hour, and reviews rarely share
every tag in the same hour, so the `pr` tag adds few series. The `pr` tag holds the number alone, so filter
by `repo` too when looking at one PR.

Use counters for totals and averages: spend is `cost_cents / 100`, average cost is
`cost_cents / reviews / 100`, both `.as_count()`. Histograms reach Datadog as `.avg`,
`.median`, `.95percentile`, `.max` and `.count`, combined per volley host every 10
seconds. Reviews are rare, so each interval usually holds one review, but read median
and p95 over a period as close, not exact.

Volley answers 202 even when it drops a metric. If its `METRIC_NAME_ALLOWLIST` or
`METRIC_TAG_ALLOWLIST` is set in production, the names and tags above need adding to
it, or the metrics never arrive. Check with `hokusai production env get
METRIC_NAME_ALLOWLIST` and the same for `METRIC_TAG_ALLOWLIST` in artsy/volley.

## The dashboard

`dashboard.json` is the "AI PR review" dashboard, in seven sections:

| Section | What it shows |
| --- | --- |
| Overview | Reviews, spend, cost per review, turns and success rate |
| Cost | Spend by day, repo and PR, cost per review, tokens and cache hit rate |
| Turns, speed and comments | Turns, duration, inline comments and denied tool calls |
| Experiments | Reviews where each experiment ran, and cost per review with and without it |
| Reviewers | Claude and Gemini on the same PRs, by model (so light and standard reviews compare like with like): success rate, cost, tokens, duration, comments, and by reviewer, findings addressed or dismissed |
| Outcome | Findings measured at merge: the share addressed, agreed with and dismissed |
| Missed findings | Human review comments by category, and the share the review missed |

Reviews are split by mode (full or re-review). They used to be split by group, but
lean reviews went to every PR on 12 Nov 2026, so every new review is `group:experiment`
and `standard` is history. The group filter is still there for looking back.

Each experiment is compared by its own tag: a widget splits reviews by whether that
experiment ran on them, with `N/A` for reviews from before the tag existed.
Experiments run in different repos, so pick one repo in the filter to compare like
with like. The Outcome and Missed findings sections follow only the repo and PR
filters, and their metrics carry no experiment tags, so compare those by date or by
repo.

Edit the file rather than the dashboard in the UI, then apply it again. The live
dashboard is [`dbj-2qa-hxg`](https://app.datadoghq.com/dashboard/dbj-2qa-hxg/ai-pr-review).
Update it in place, not with a new import, so its URL stays the same: open it, then the
gear menu → Import dashboard JSON, or use the API with an application key that can write
dashboards:

```bash
curl -sS -X PUT "https://api.datadoghq.com/api/v1/dashboard/dbj-2qa-hxg" \
  -H "DD-API-KEY: $DD_API_KEY" -H "DD-APPLICATION-KEY: $DD_APP_KEY" \
  -H "Content-Type: application/json" -d @review/datadog/dashboard.json
```

To create it from scratch elsewhere, `POST` to `/api/v1/dashboard` instead.

To update it, `PUT` the same file to `/api/v1/dashboard/<id>`.

Metrics start with the first review after this ships. Earlier reviews stay in the job
logs, where `scripts/collect-review-usage.ts` can still read them.
