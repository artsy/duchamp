#!/bin/bash
# Stop hook for the AI PR review. Runs when Claude is about to end its turn.
#
#   exit 0  the summary was delivered, or the hook gave up. Claude stops.
#   exit 2  no summary yet. The message on stderr goes back to Claude, which tries again.
#
# Usage: on-stop.sh <structured|comment>
#   structured  the summary goes out as structured output (lean reviews)
#   comment     Claude posts it with `gh pr comment`
#
# It gives up after MAX_TRIES so a review that can't deliver never stalls the job, and
# it fails open: if the transcript can't be read, Claude stops.

MODE="${1:-}"
MAX_TRIES=3

INPUT="$(cat)"
TRANSCRIPT="$(printf '%s' "$INPUT" | jq -r '.transcript_path // empty' 2>/dev/null)"
SESSION="$(printf '%s' "$INPUT" | jq -r '.session_id // "session"' 2>/dev/null | tr -c 'A-Za-z0-9_-' '_')"

[ -n "$TRANSCRIPT" ] && [ -r "$TRANSCRIPT" ] || exit 0

# The tool calls Claude made, one JSON object per line.
CALLS="$(jq -c 'select(.type == "assistant") | .message.content[]? | select(.type == "tool_use")' "$TRANSCRIPT" 2>/dev/null)" || exit 0

case "$MODE" in
  structured)
    DELIVERED="$(printf '%s\n' "$CALLS" | jq -s 'any(.[]; .name == "StructuredOutput")' 2>/dev/null)"
    ASK="Return the summary comment as the \`summary\` field of your structured output."
    ;;
  comment)
    DELIVERED="$(printf '%s\n' "$CALLS" | jq -s 'any(.[]; .name == "Bash" and ((.input.command // "") | test("gh pr comment")))' 2>/dev/null)"
    ASK="Post the summary comment once with \`gh pr comment\`."
    ;;
  *)
    exit 0
    ;;
esac

[ "$DELIVERED" = "true" ] && exit 0
[ "$DELIVERED" = "false" ] || exit 0

COUNTER="${RUNNER_TEMP:-/tmp}/review-stop-tries-$SESSION"
TRIES=0
[ -r "$COUNTER" ] && TRIES="$(cat "$COUNTER" 2>/dev/null)"
case "$TRIES" in '' | *[!0-9]*) TRIES=0 ;; esac

if [ "$TRIES" -ge "$MAX_TRIES" ]; then
  echo "Review summary still missing after $MAX_TRIES reminders; letting the run finish." >&2
  exit 0
fi

echo "$((TRIES + 1))" > "$COUNTER"
echo "The review is not delivered: no summary comment yet. $ASK Do not stop before that." >&2
exit 2
