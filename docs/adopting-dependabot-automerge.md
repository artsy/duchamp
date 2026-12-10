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

## Prerequisites

The reusable workflow only *enables* auto-merge; the **gate** is the repo's own branch
protection. So a repo needs **at least one required status check** (its existing CI,
Danger, conventional-commits — whatever it already runs) before this is safe. Without a
required check, auto-merge would merge blind.

## Setup (three small pieces, all per-repo)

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
```

### 3. Branch protection + repo settings

Auto-merge needs the repo setting **Allow auto-merge** on, and branch protection with a
required check. Via `gh`:

```sh
gh api -X PATCH repos/artsy/<repo> -f allow_auto_merge=true

gh api -X PUT repos/artsy/<repo>/branches/main/protection --input - <<'JSON'
{
  "required_status_checks": { "strict": true, "contexts": ["<your-required-check>"] },
  "enforce_admins": false,
  "required_pull_request_reviews": { "required_approving_review_count": 0 },
  "restrictions": null
}
JSON
```

> **Note:** `required_approving_review_count: 0` requires a PR but no human approval, so
> Dependabot can auto-merge unattended. Requiring ≥1 approval disables unattended
> auto-merge — that's the core trade-off.

## Testing it

Rebase an open Dependabot PR (`@dependabot rebase`) so it re-runs against the new setup.
A patch/minor bump with green checks should merge itself; a major should stay open.
