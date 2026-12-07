# Merge risk experiment

An opt-in addition to the [AI PR review](../review/README.md). Reviews of PRs in it
add a Merge Risk block to the summary: a low, medium or high rating of how bad it is if
the change turns out wrong, with a blast-radius read of what it could break beyond the
diff. It is separate from the other [experiments](../review/experiments.md): a PR can
be in any mix of them.

## Joining

With `everyone: true` in `participants.yml`, every PR gets the block, whoever wrote
it, and there is nothing to join. It is still an experiment, and it can be turned off
in one line. Setting `everyone` to false makes it opt-in again, with two ways in:

1. **Enrol.** Add your GitHub login to `participants.yml` and open a PR. Every PR you
   author then gets the block, in any repo using the shared workflow. Case does not
   matter.
2. **Per PR.** Add the `ai-review-merge-risk` label to a single PR. It takes effect on
   the next push.

Leaving is the same in reverse: remove your login, or drop the label.
While `everyone: true` is set, neither does anything: there is no opt-out for one repo
or one author, only turning it off for everyone.

## What the review adds

Right after `### Summary`, as a GitHub alert whose colour follows the rating: green
`[!TIP]` for low, yellow `[!WARNING]` for medium, red `[!CAUTION]` for high. Inside,
one line with the rating and the fact the change is safe because of, one line with the
check to run, the three verdicts in a one-row table, and folded reasons for the ones
that aren't ✅:

```
> [!WARNING]
> **Merge risk: medium**. Safe because every consumer still passes `artworks` through `ArtworkRail.tsx:41` (walked it).
>
> **Before you merge:** scroll the Home rail on Android with 50+ artworks.
>
> | Impact | Rollback | Error detection |
> | :---: | :---: | :---: |
> | 👀 | ✅ | 👀 |
>
> <details>
> <summary>Why</summary>
>
> - **Impact 👀:** also renders on Home and Artist (`HomeArtworkRail.tsx:18`)
> - **Error detection 👀:** a blank rail neither throws nor reports
>
> </details>
```

A low one where every verdict is ✅ has no fold:

```
> [!TIP]
> **Merge risk: low**. Safe because it's one config line, and deleting it reverts it (pointed at the line).
>
> | Impact | Rollback | Error detection |
> | :---: | :---: | :---: |
> | ✅ | ✅ | ✅ |
```

Readers tell the risk from the colour before they read a word. Every open question, a
fact the reviewer couldn't confirm, gets a "Before you merge" check, at most two on one
line. GitHub titles the alert "Tip", "Warning" or "Caution" itself, so the rating opens
its first line.

- **Three categories.** Impact, Rollback and Error detection, each rated ⚠️ / 👀 / ✅.
  A weighted score, kept out of the comment, gives the overall rating; Impact counts
  double. An unproven "Safe because" fact raises the rating one level.
- **What was cut.** Verification was 👀 on 30 of 39 reviews, because the reviewer can't
  run code; what it can't prove now becomes a "Before you merge" check instead.
  Alignment was ✅ on 37 of 39, and a PR that strays from its description is already
  a normal finding.
- **Blast radius behind Impact.** The reviewer looks for breakage grep won't show:
  library source, API and GraphQL shapes, DB columns, feature flags, code a few hops
  away. It names the one fact the change is safe because of and how far it proved it.
  It can't run code here, so "walked it" is as far as it goes; anything less is
  marked unproven, and "Before you merge" names the check that would settle it.
- **Whole PR.** The rating covers the PR against its base branch, even on a re-review
  of the latest commits.
- **Separate from the verdict.** The verdict says whether the code is right. Merge risk
  says how bad it is if it isn't, so an approved PR can still be high risk. A real bug
  found along the way is posted as a normal finding, not repeated in the block.

## How it works

`inMergeRisk` in `scripts/build-review-prompt.ts` checks the group (everyone, while
`everyone: true` is set), and
`formatMergeRiskSection` adds a "Merge Risk" section to the prompt telling the reviewer
to run the `merge-risk` skill. The skill lives in
`../.claude/experiment-skills/merge-risk/`, and the workflow copies it to the runner
only for these reviews, so a review outside the experiment can't load it.

The skill adapts two MIT skills: [Warp's `merge-risk`](https://github.com/warpdotdev/common-skills/blob/8792394ff1b655e0af451b8fabb68ef0cfcbd208/.agents/skills/merge-risk/SKILL.md)
for the rubric, and [Cursor's `blast-radius`](https://github.com/cursor/plugins/blob/bb68f2365eceafa0cb2d253112f675acf5f144cc/pstack/skills/blast-radius/SKILL.md)
for the method. Its `SOURCE.md` lists what changed; `LICENSE` holds both notices.

## Knowing it ran

Every review metric carries `merge_risk:true|false`: true when the prompt asked for the
block. `ai_pr_review.skill_calls` tagged `skill:merge-risk` shows whether the reviewer
loaded the skill. If the skill is missing on the runner, the summary says
`Merge Risk: skipped, skill not found` instead of leaving the block out. The rating
itself isn't sent to Datadog yet.
