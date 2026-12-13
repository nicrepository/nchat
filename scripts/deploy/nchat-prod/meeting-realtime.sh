#!/usr/bin/env bash
# Open or close the meeting.updated writer (issue #1056).
#
#   meeting-realtime.sh --status
#   meeting-realtime.sh --set true
#   meeting-realtime.sh --set false
#
# A chat-service from before #1056 drops an unknown event type it receives on
# the shared Valkey channel as invalid (issue #948), so the writer opens only
# once no such slot is left. Readers converge either way — they re-read
# meetings on reconnect and when the page becomes visible — so closing the gate
# again only stops new hints. Every step — patch, restart both slots, wait,
# prove what the pods loaded — is chat-capability.sh.
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=scripts/deploy/nchat-prod/lib.sh
source "$SCRIPT_DIR/lib.sh"

NCHAT_PROD_CAPABILITY_KEY=CHAT_MEETING_REALTIME_ENABLED
NCHAT_PROD_CAPABILITY_PRECONDITION="Precondition: no chat-service from before issue #1056 is left in either slot
(make prod-blue-green-drain-old)."

# shellcheck source=scripts/deploy/nchat-prod/chat-capability.sh
source "$SCRIPT_DIR/chat-capability.sh"
capability_main "$@"
