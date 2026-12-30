# duchamp

This repository provides a centralized collection of GitHub workflows and tooling to use across Artsy's repositories.

## 🎯 Purpose

Duchamp provides shared GitHub Actions and Danger.js configurations that help enforce best practices across Artsy repositories, including:

- **Automated version labeling** for pull requests
- **Dependency management** checks via Danger
- **Standardized CI/CD workflows** for Node.js projects
- **Conventional commits** validation
- **PR security scanning** (Semgrep, OSV-Scanner, Betterleaks) for private repositories
- **AGENTS.md tooling** — lint and auto-sync agent instruction files across repos

## 🚀 Quick Start

### Using the Actions in Your Repository

To use duchamp's actions in your repository, reference them in your workflow files:

```yaml
# .github/workflows/danger.yml
name: Danger Checks
on:
  pull_request:

jobs:
  danger:
    uses: artsy/duchamp/.github/workflows/run-danger.yml@main
    secrets:
      danger-token: ${{ secrets.DANGER_TOKEN }}
```

### Available Actions

See `docs/actions.md` for detailed documentation on each action.

## 📚 Documentation

For detailed documentation, see the [docs/](./docs/) directory:

- [Getting Started](./docs/getting-started.md) - Setup and basic usage
- [Available Actions](./docs/actions.md) - Detailed action reference
- [Enabling the AI PR review](./docs/enabling-ai-review.md) - Turn on the AI review in a repo, by hand or with a prompt
- [Examples](./docs/examples.md) - Real-world usage examples
- [Adopting AGENTS.md tooling](./docs/adopting-agents-md.md) - Add AGENTS.md lint + wrapper auto-sync to a repo
- [Adopting Dependabot auto-merge](./docs/adopting-dependabot-automerge.md) - Auto-merge low-risk (patch/minor) Dependabot PRs once checks pass

## 🛠 Development

### Prerequisites

- Node.js 22+
- Yarn
- TypeScript

### Local Development

```bash
# Clone the repository
git clone https://github.com/artsy/duchamp.git
cd duchamp

# Install dependencies
yarn install
```

### Testing Changes

To test changes you are adding on a branch, you can reference the workflow elsewhere and reference your branch name during the testing process:

```yaml
uses: artsy/duchamp/.github/workflows/YOUR-WORKFLOW.yml@YOUR-BRANCH
```

## 🏷 Releases

Every merge to `main` gets a [release](https://github.com/artsy/duchamp/releases): a
`vX.Y.Z` tag on the merge commit, and notes laid out like the ones `auto` writes for our
npm packages (🚀 Enhancement, 🐛 Bug Fix, 🏠 Internal, and so on), plus the areas the PR
touched (AI review, Danger and PR checks, incidents and on-call, and so on). Callers run
`@main`, so each release is live in every caller from the moment it merges, and the list
of releases is the list of what shipped.

The PR title picks the version:

| Title | Bump | Example |
| --- | --- | --- |
| `feat: …` | minor | v1.4.2 → v1.5.0 |
| `feat!: …`, `fix!: …`, or a `BREAKING CHANGE:` footer | major | v1.4.2 → v2.0.0 |
| anything else | patch | v1.4.2 → v1.4.3 |

The [Release workflow](.github/workflows/release.yml) runs `scripts/release.ts`, which
releases every merge on `main` since the latest tag, so a skipped run is caught up by the
next one. It only releases commits on `origin/main`, whatever branch you run it from. To
see what it would create, run `npx ts-node scripts/release.ts` locally.
After a format change, `--rewrite --apply` redoes the notes of every existing release.

One version covers the whole repo. A caller's ref applies to every file in duchamp, and
the workflows share `scripts/`, so a version per action would not match what callers run.
To find the releases that changed one area, search the releases page for its name, such
as "AI review".

## 📞 Support

For questions or support:

- **Point persons**: [@amonkhouse](https://github.com/amonkhouse), [@mc-jones](https://github.com/mc-jones)
- **Issues**: [GitHub Issues](https://github.com/artsy/duchamp/issues)
- **Slack**: [#product-sapphire](https://artsy.slack.com/messages/product-sapphire)

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](./LICENSE) file for details.

---

<a href="https://www.artsy.net/">
  <img align="left" src="https://avatars2.githubusercontent.com/u/546231?s=200&v=4"/>
</a>

This project is the work of engineers at [Artsy](https://www.artsy.net/), the world's leading and largest online art marketplace and platform for discovering art. One of our core [Engineering Principles](https://github.com/artsy/README/blob/master/culture/engineering-principles.md) is being [Open Source by Default](https://github.com/artsy/README/blob/master/culture/engineering-principles.md#open-source-by-default) which means we strive to share as many details of our work as possible.

You can learn more about this work from [our blog](https://artsy.github.io/) and by following [@ArtsyOpenSource](https://twitter.com/ArtsyOpenSource) or explore our public data by checking out [our API](https://developers.artsy.net/). If you're interested in a career at Artsy, read through our [job postings](https://www.artsy.net/jobs)!
