---
name: merge-risk
description: "Rate the risk of merging a pull request as low, medium or high, with a blast-radius read of what the change could break beyond the diff. Use when the review prompt asks for a Merge Risk block."
---

# Merge risk

Rate how risky it is to merge this PR, and write the result as a Merge Risk block in the
review summary. The verdict says whether the code is right. Merge risk says how bad it
is if it isn't. A clean PR can still be high risk, and a PR with nits can be low.

Rate the whole PR against its base branch, even on a re-review of a few commits.

## Blast radius

Do this first. It decides the Impact rating and the "Safe because" line.

Listing the callers is not the job; grep does that in a second. The job is the breakage
grep won't show you.

1. **Read the change.** The diff, the symbols it adds, changes and deletes, and what
   it now does differently, including what the diff doesn't spell out.
2. **Find the one fact it's safe because of.** Most changes that look risky are safe
   because of a single fact, such as "this call only drops cache entries that are
   already dead". If it holds, most risky cases clear at once. Spend your time here,
   not on a long list of maybes.
3. **Look where grep stops.** Read the source of the library the change calls, in
   `node_modules` or the vendored copy, and check its pinned version and any local
   patch. Work out when things run: microtasks, unmount and teardown, background
   jobs. Follow what a symbol search misses: the JSON an API returns, a GraphQL field
   a client reads, a DB column, a wire format, another service reading the same data,
   a feature flag, code three hops downstream.
4. **Be honest about each risk.** Give it a real chance of happening and a real cost
   if it does. Keep the risks you confirmed. Note what you checked and cleared. Cite a
   real `file:line`; a search that finds nothing is still an answer. Never make up a
   caller or an API.

### How far you proved it

Take each fact the change's safety depends on as far down this list as you can, and
say where it stopped:

1. **Said so.** Worthless on its own.
2. **Pointed at the line.** A real `file:line`, or the library's own source.
3. **Walked it.** You traced the failure step by step and it doesn't reach.

You can't run code in this review, so you stop at 3. When a fact matters and you
couldn't walk it, mark it unproven, and name the test or script that would prove it
under "Before you merge".

## Categories

Three categories get a verdict. Low risk looks like this:

- **Impact (large ⚠️ / medium 👀 / small ✅):** the scope is contained and away from
  sensitive code. Use the blast radius above: layout shifts, breakage for consumers,
  other screens that render the same component, other services that read the same
  data.
  - Sensitive areas carry outsized risk whatever the diff size: auth, permissions,
    payments, PII, secrets, data migrations, dependency bumps, and infra or config
    changes. Flag any the PR touches, and call out anything that widens access, weakens
    validation or logs sensitive data.
- **Rollback (high ⚠️ / medium 👀 / low ✅):** the change can be undone once merged. A
  two-way door you can walk back through is low. One-way doors, such as destructive
  migrations, deleted data, published API contracts other teams consume, or app
  releases users must update past, are high.
- **Error detection (poor ⚠️ / decent 👀 / good ✅ / N/A ✅):** if this breaks in
  production, someone finds out before users report it. Look for swallowed errors and
  fallbacks that hide breakage. Critical flows should be monitored.

Two things that used to be categories are handled elsewhere:

- **Verification** becomes "Before you merge". Read the PR description (`gh pr view`)
  for evidence. What it doesn't prove turns into a check there: changes to what users
  see need screenshots or recordings, before and after where possible; changes that
  could affect performance need profiling; untested edge cases need a test or a note.
  An unproven "Safe because" fact also raises the rating (see Score).
- **Alignment** with the PR description and linked issue is a normal finding when it
  is off: a drive-by change, or code that does something the description doesn't
  say. It doesn't go in the block.

## Score

Score each verdict: ⚠️ = 3, 👀 = 2, ✅ = 1. Weights: Impact 2, Rollback 1.5, Error
detection 1.

Score = Σ(verdict × weight) / Σ(weights)

- low: below 1.5
- medium: 1.5 to below 2.25
- high: 2.25 and above

Then, if the "Safe because" fact is unproven, raise the rating one level: low becomes
medium, and medium becomes high. A change whose safety nobody has shown is riskier
than its verdicts alone say.

Keep the numbers to yourself. Don't put the score or the sum in the review.

## Output

Put the block in the summary comment, right after `### Summary`, as a GitHub alert
whose colour follows the rating:

| Rating | Alert | Colour |
| --- | --- | --- |
| low | `[!TIP]` | green |
| medium | `[!WARNING]` | yellow |
| high | `[!CAUTION]` | red |

GitHub titles the alert "Tip", "Warning" or "Caution" itself and takes no custom title,
so the rating opens the first line inside it. Every line of the alert starts with `>`,
blank ones too. The block is the same for every rating; only the alert changes.

People read it in a few seconds, so keep it short: one line for the rating and why it's
safe, one for the check, the three verdicts in a one-row table, and the reasons folded.

```
> [!WARNING]
> **Merge risk: medium**. Safe because <the one fact> (<walked it | pointed at the line | unproven>).
>
> **Before you merge:** <check>; <second check, if any>.
>
> | Impact | Rollback | Error detection |
> | :---: | :---: | :---: |
> | <emoji> | <emoji> | <emoji> |
>
> <details>
> <summary>Why</summary>
>
> - **<category> <emoji>:** <gap>
>
> </details>
```

For example:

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

And a low one where every verdict is ✅, which needs no fold:

```
> [!TIP]
> **Merge risk: low**. Safe because it's one config line, and deleting it reverts it (pointed at the line).
>
> | Impact | Rollback | Error detection |
> | :---: | :---: | :---: |
> | ✅ | ✅ | ✅ |
```

Low uses `> [!TIP]` and high `> [!CAUTION]`; everything else is the same.

### Rules for every rating

- Word limits: the "Safe because" fact 20 words at most, each check 15, each Why
  bullet 12. Name one file only where it is the proof, never a list of them. Cut "this
  PR", "note that" and hedges.
- The proof level goes in brackets at the end of the first line, and nowhere else
  unless a fact is unproven.
- The verdict table is always there, with the three columns in this order and only the
  emoji in each cell (⚠️, 👀 or ✅; N/A counts as ✅). Centre the columns with `:---:`.
- The Why fold has one bullet per category that isn't ✅, in the table's order:
  `**<category> <emoji>:** <gap>`, one sentence each.
- When every category is ✅, leave out the Why fold: the table says it. The exception
  is a rating raised because the safe fact is unproven: keep the fold, with one bullet
  that says so, `- **Raised to medium:** the safe fact is unproven`, so a yellow alert
  over three green ticks is explained.
- A blast-radius risk that is a real bug in this PR is a finding. Post it with the
  usual severity rules and refer to it here; don't write it twice.
- Before you write "I did not check" or "no evidence that", check it if `git`, `gh` or
  the files you can read would settle it, and report what you found. Only what you
  can't settle here stays open.
- Every open question gets a "Before you merge" check: a fact marked unproven, or a
  Why bullet that names a fact you didn't or couldn't confirm. Name the concrete check:
  the file to open, the command to run, the screen to try.
- "Before you merge" is one line, never a list or task boxes: at most two checks,
  joined by `; `, the one that would catch the worst break first.
- Leave out "Before you merge" only when nothing is open.
- In the alert, keep the blank `>` lines around the table and the `<details>` block,
  and the blank `>` line after `<summary>`, or GitHub won't render the Markdown
  inside.
- No coloured dot or emoji next to the rating: the alert's colour already shows it,
  and 🔴 would clash with the 🔴 blocking marker on findings.
