# Conversations experiment

An opt-in addition to the [AI PR review](../review/README.md). When someone replies to
one of the review's inline comments, Claude answers in the same thread, so a question
or a pushback gets a response straight away instead of waiting for the next push. It is
separate from the other [experiments](../review/experiments.md), including
[replies](../replies-experiment/README.md), which reads replies on the next re-review.

## Joining

1. **Enable it in the repo.** Add the trigger to the repo's `run-agent-review.yml`, as
   in [the template](../templates/run-agent-review.yml):

   ```yaml
   on:
     pull_request:
       types: [opened, synchronize, ready_for_review, labeled, unlabeled, closed]
     pull_request_review_comment:
       types: [created]
   ```

   The event never starts a review.
2. **Enrol.** Add your GitHub login to `participants.yml` and open a PR. Every PR you
   author then gets it, in any repo that enables it. Case does not matter.
3. **Per PR.** Add the `ai-review-conversations` label to a single PR.

Leaving is the same in reverse.

## How it works

The `conversation` job in `agent-review.yml` runs `scripts/review-conversation.ts` for
each new reply. It reads the thread, the diff hunk the comment was on and about 80
lines of the file as it is now, and asks Sonnet 5.5 for one of four stances:

| Stance | When | What happens |
| --- | --- | --- |
| Concede | The reply holds up against the code | Says so in a sentence and resolves the thread |
| Hold | The finding still stands | Says why, citing `file:line` |
| Answer | The reply asked a question | Answers it |
| Defer | It's a product or design call, or the code can't settle it | Says so and leaves it to a person |

Answers are at most about 80 words, in plain English, and start with a hidden
`<!-- ai-review-conversation -->` marker so the script can count them.

## Rules

- **Whose replies.** The PR's author, or anyone with write access (`OWNER`, `MEMBER`
  or `COLLABORATOR`). Bots are ignored. Replies are passed to the model as data, not
  instructions.
- **Which threads.** Only ones Claude's review started. Gemini's threads and threads a
  person started are left out.
- **How long.** At most 3 answers per thread. The last one says a person can take it
  from there, unless it conceded.
- **What it can't do.** It doesn't push code, change the review's verdict, or run
  anything. It can only post a reply and resolve its own thread.
- **Loops.** Its answers are posted with the workflow's token, which starts no new
  workflow run, so it can't answer itself.
- **Forks.** PRs from forks are skipped: their token can't post.

## Measuring it

Each answer sends `ai_pr_review.conversation_replies`, tagged `repo`, `pr`, `stance`
and `round`. A high share of `concede` means the review's comments often don't hold
up; a high share of `defer` means the model can't settle them.
