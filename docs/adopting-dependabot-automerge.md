# Adopting Dependabot auto-merge in a repo

This repo (`artsy/duchamp`) hosts a reusable workflow that **auto-merges low-risk
Dependabot PRs** (patch/minor) once a repo's required checks pass. Majors are left for
manual review. Reference implementation: `artsy/status-site`.

## What you get

- Dependabot opens dependency PRs (ideally **grouped** into one PR — see below).
- On each, the reusable workflow enables GitHub **auto-merge** — but only for
  `semver-patch` / `semver-minor` updates.
- GitHub holds that merge until the repo's **branch-protection checks pass**, so a bump
  that breaks CI never merges. Majors skip auto-merge entirely.

```mermaid
flowchart TD
    A["Dependabot opens PR"] --> B{{"run-dependabot-automerge (duchamp reusable)"}}
    B -->|major| M["No auto-merge → manual review"]
    B -->|patch/minor| C["gh pr merge --auto"]
    C --> D{{"Required checks (this repo's CI)"}}
    D -->|pass| E["Merges automatically ✅"]
    D -->|fail| F["Stays open ❌"]
```

## Adoption checklist

Work through this in order when enabling the flow on a repo. Steps marked **ASK** need a
decision from the implementing engineer — **don't guess them**. Each step links to its
detail below.

1. **Confirm the repo is a fit.** Does `main` require ≥1 approval
   (`required_approving_review_count ≥ 1`)? If yes, **stop** — not a fit today
   ([why](#3-branch-protection--repo-settings)).
2. **Confirm (or add) a package min-age cooldown** — a hard prerequisite
   ([Prerequisite 2](#2-a-package-min-age-cooldown--required)). If the repo has none, add
   one (package-manager gate + Dependabot `cooldown`) or stop.
3. **Identify the required status check by its exact name.** Read it off a recent/open PR
   (`gh pr checks <n>`) — **never guess** the context string
   ([Prerequisite 1](#1-a-required-status-check)).
4. **ASK — reviewer routing.** Which team/owner should review the PRs that *don't*
   auto-merge (majors, CI failures)? Add them to **CODEOWNERS** for the dependency
   manifests. `dependabot.yml`'s `reviewers:` is retired and ignored
   ([Reviewers & assignees](#4-reviewers--assignees)).
5. **ASK — assignees.** Confirm/adjust `assignees:` (individual users only; teams are
   ignored).
6. **Add the caller workflow** ([Setup 1](#1-caller-workflow)).
7. **Add or adjust the grouped `dependabot.yml`** ([Setup 2](#2-grouped-dependabotyml)) —
   and remove any retired `reviewers:` line while you're there.
8. **Enable auto-merge + branch protection** ([Setup 3](#3-branch-protection--repo-settings))
   — ⚠️ **inspect existing protection first; never blind-`PUT`** a new config over it.
9. **Verify.** Open or rebase a patch/minor Dependabot PR: confirm the caller runs, the
   required check gates it, and it auto-merges. Confirm a major **stays open**.

## Prerequisites

### 1. A required status check

The reusable workflow only *enables* auto-merge; the **gate** is the repo's own branch
protection. So a repo needs **at least one required status check** (its existing CI,
Danger, conventional-commits — whatever it already runs) before this is safe. Without a
required check, auto-merge would merge blind.

### 2. A package min-age ("cooldown") — required

Auto-merge removes the human-review step, which **increases supply-chain exposure**. Note
that the patch/minor filter does **not** mitigate this: hijacked packages almost always
ship as a patch or minor (`1.2.3 → 1.2.4` with a malicious `postinstall`), and CI passing
doesn't catch a backdoor. The mitigation is a **minimum-age gate** — most compromised
versions are detected and yanked within hours-to-days, so refusing to install anything
published in the last ~7–14 days means you almost never touch a version during its
live-malicious window.

So a repo must enforce a package min-age before enabling auto-merge, configured in **both**
places:

1. **Package-manager gate** (the real enforcement — applies to every install incl. CI and
   transitive deps), in whichever manager the repo uses, **with our own packages
   whitelisted** so first-party updates aren't delayed:
   - **Yarn 4** (`.yarnrc.yml`):
     ```yaml
     npmMinimalAgeGate: 14400          # minutes (= 10 days)
     npmPreapprovedPackages:
       - "@artsy/*"                    # trust our own scope; no cooldown
     ```
   - **npm / pnpm** (`.npmrc` / config): set the equivalent minimum-release-age with an
     exclude for `@artsy/*` (recent npm and pnpm both support a min-age setting — check the
     current key name for your version).
2. **Mirror it in Dependabot** so premature PRs aren't opened (and don't sit red until the
   version ages out), with the same first-party exclusion:
   ```yaml
   cooldown:
     default-days: 10                  # match the gate
     exclude: ["@artsy/*"]
   ```

The PM gate is the security boundary; the Dependabot `cooldown` is the ergonomics mirror
(and the primary control for ecosystems without a native gate). Not a silver bullet —
pair it with keeping majors manual (the default here) and, ideally, disabled install
scripts.

## Setup (per-repo)

### 1. Caller workflow

`.github/workflows/run-dependabot-automerge.yml`:

```yaml
name: Dependabot Auto-merge
on: pull_request
jobs:
  automerge:
    # Elevates Dependabot's otherwise read-only token so the merge can be enabled.
    permissions:
      contents: write
      pull-requests: write
    uses: artsy/duchamp/.github/workflows/dependabot-automerge.yml@main
    # Optional: with: { merge-method: merge }   # default is squash
```

### 2. Grouped `dependabot.yml`

`.github/dependabot.yml` must live **in the repo** (GitHub has no org-level version-update
config). Group minor/patch into a single weekly PR so auto-merge handles one batch;
majors fall out of the group and arrive as individual PRs for review:

```yaml
version: 2
updates:
  - package-ecosystem: npm            # or bundler, github-actions, etc.
    directory: "/"
    schedule:
      interval: weekly
    groups:
      minor-and-patch:
        patterns: ["*"]
        update-types: ["minor", "patch"]
  - package-ecosystem: github-actions
    directory: "/"
    schedule:
      interval: weekly
    groups:
      actions:
        patterns: ["*"]
        update-types: ["minor", "patch"]
```

### 3. Branch protection + repo settings

Auto-merge needs the repo setting **Allow auto-merge** on, plus branch protection with a
required check (the gate that holds the merge until CI passes):

```sh
gh api -X PATCH repos/artsy/<repo> -f allow_auto_merge=true
```

**If the repo already has branch protection** (most do), do **not** `PUT` a new config —
that replaces the whole thing and silently drops existing required checks, code-owner
reviews, and other settings. Inspect what's there, then just *add* your check:

```sh
gh api repos/artsy/<repo>/branches/main/protection                 # see current config

# If it ALREADY has required status checks, append yours:
gh api -X POST repos/artsy/<repo>/branches/main/protection/required_status_checks/contexts \
  -f 'contexts[]=<your-required-check>'
```

If the repo has protection but **no required status checks yet**, that `POST` 404s (and so
does `PATCH .../required_status_checks` — the sub-resource doesn't exist to update). The
safe options are the **repo UI** (Settings → Branches → edit rule → Require status checks),
or a read-modify-write: `GET .../protection`, add your check, and `PUT` the whole object
back preserving every other field. Don't blind-`PUT` a partial config.

For auto-merge to complete unattended the branch must also **not require human
approval**. ⚠️ `required_approving_review_count: 0` applies to **every PR on `main`**, not
just Dependabot's — so only set it where that's acceptable. This flow fits repos that
already don't require approvals (most of ours).

A repo that requires ≥1 approval is **not a fit today**. Having a bot approve Dependabot
PRs without weakening review on human PRs is genuinely subtle (re-run replays, fix-up
pushes), so it's deferred rather than shipped half-safe.

**Only if the repo has no protection yet**, create it from scratch with a full `PUT`:

```sh
gh api -X PUT repos/artsy/<repo>/branches/main/protection --input - <<'JSON'
{
  "required_status_checks": { "strict": false, "contexts": ["<your-required-check>"] },
  "enforce_admins": false,
  "required_pull_request_reviews": { "required_approving_review_count": 0 },
  "restrictions": null
}
JSON
```

> **`strict: true` stalls queued PRs.** With `strict: true` a PR must be up to date with
> `main` before merging, so once one Dependabot PR merges the rest fall behind and stall
> — auto-merge won't rebase them, and Dependabot only rebases on conflict. Prefer
> `strict: false`, or nudge stalled PRs with `@dependabot rebase`.

### 4. Reviewers & assignees

Adoption is a good moment to clean these up, because GitHub **retired the `reviewers:`
field in `dependabot.yml` in Aug 2025** — it's now **silently ignored**. Anything still
listed there is dead config.

- **Reviewers → CODEOWNERS.** Review requests for Dependabot PRs now come from a
  `CODEOWNERS` file. With auto-merge, this matters for the PRs that *don't* merge
  themselves — **majors and CI failures** — so route the dependency manifests to whichever
  team the implementing engineer names (**ASK** — don't assume). Scope it to the files
  Dependabot touches rather than the whole repo:

  ```
  # .github/CODEOWNERS
  /package.json   @artsy/<team>
  /yarn.lock      @artsy/<team>
  /.github/       @artsy/<team>
  ```

- **Assignees** still work in `dependabot.yml`, but **only individual users** — a team in
  `assignees:` is ignored. Keep or set an individual owner for triage of the PRs that stay
  open.
- **Remove** any leftover `reviewers:` block from `dependabot.yml` so it's not misleading.

## Testing it

Rebase an open Dependabot PR (`@dependabot rebase`) so it re-runs against the new setup.
A patch/minor bump with green checks should merge itself; a major should stay open.
