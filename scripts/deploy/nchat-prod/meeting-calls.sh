#!/usr/bin/env bash
# Open or close entering a scheduled meeting's call (issue #1060).
#
#   meeting-calls.sh --status
#   meeting-calls.sh --set true
#   meeting-calls.sh --set false
#
# A meeting call is a chat.calls row every slot reads. A chat-service from
# before #1060 cannot authorize its lease renewals, and a media-service from
# before it cannot issue its token, so a participant whose connection lands
# there would drop (issue #948): the gate opens only once no such slot is left.
# Closing it again stops new admissions; calls in progress end as their
# participants leave. Every step — patch, restart both slots, wait, prove what
# the pods loaded — is chat-capability.sh.
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=scripts/deploy/nchat-prod/lib.sh
source "$SCRIPT_DIR/lib.sh"

NCHAT_PROD_CAPABILITY_KEY=CHAT_MEETING_CALLS_ENABLED
NCHAT_PROD_CAPABILITY_PRECONDITION="Precondition: no chat-service or media-service from before issue #1060 is left
in either slot (make prod-blue-green-drain-old)."

# shellcheck source=scripts/deploy/nchat-prod/chat-capability.sh
source "$SCRIPT_DIR/chat-capability.sh"
capability_main "$@"
