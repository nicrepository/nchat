#!/usr/bin/env bash
# Open or close the meeting card anchor writer (issue #1057).
#
#   meeting-timeline-cards.sh --status
#   meeting-timeline-cards.sh --set true
#   meeting-timeline-cards.sh --set false
#
# The anchor is a meeting_scheduled system message in the shared database. A
# chat-service from before #1057 does not know that event type: it does not
# fail on it, but its clients show a generic "Evento da conversa" line instead
# of the card (issue #948), so the writer opens only once no such slot is left.
# Closing the gate again only stops new anchors; cards already written keep
# rendering. Every step — patch, restart both slots, wait, prove what the pods
# loaded — is chat-capability.sh.
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=scripts/deploy/nchat-prod/lib.sh
source "$SCRIPT_DIR/lib.sh"

NCHAT_PROD_CAPABILITY_KEY=CHAT_MEETING_TIMELINE_CARDS_ENABLED
NCHAT_PROD_CAPABILITY_PRECONDITION="Precondition: no chat-service from before issue #1057 is left in either slot
(make prod-blue-green-drain-old)."

# shellcheck source=scripts/deploy/nchat-prod/chat-capability.sh
source "$SCRIPT_DIR/chat-capability.sh"
capability_main "$@"
