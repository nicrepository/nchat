#!/usr/bin/env bash
# Coverage for the chat/file tests that need a real PostgreSQL.
#
# Originally the RF-21 Link Safety suite, now also issue #741's notification
# outbox suite, issue #742's worker claim suite, issue #745's push subscription
# suite, issue #746's Web Push delivery ledger, issue #821's message priority
# column, issue #824's per-recipient acknowledgement and issue #825's persistent
# reminder scheduler, and issue #928's provider-stated evidence ceiling and
# background second-opinion lane: all of them prove
# properties only a database can hold —
# atomicity across one statement, a unique index deciding what counts as the same
# event or the same subscription, an ON CONFLICT that refuses to move ownership,
# FOR UPDATE SKIP LOCKED handing two concurrent workers disjoint rows, and a
# column default plus CHECK constraint deciding what a row written by an older
# release means and which values may ever be stored, and a conditional UPDATE
# deciding which of two concurrent state transitions wins.
#
# Usage: link-safety-postgres-coverage.sh <go-module> [output-profile]
#
# The database is opted into with LINK_SAFETY_TEST_DATABASE_URL, which is
# deliberately neither CHAT_TEST_DATABASE_URL nor FILE_TEST_DATABASE_URL. Both
# services carry older opt-in PostgreSQL suites that are incompatible with these
# — chat-service's drop and recreate the `chat` schema on setup, while the RF-21
# tests read the schema scripts/db/migrate.sh produces including
# `files.attachments`, and file-service's upload-admission suite takes session
# advisory locks and does not finish. Exporting either variable across a whole
# `go test ./...` would run all of them together. So the DSN is exported under
# the name the chosen tests look for, for this invocation only, and the tests are
# named rather than matched by pattern: a regex wide enough to catch future RF-21
# tests is also wide enough to catch the suites above.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
MODULE="${1:?usage: link-safety-postgres-coverage.sh <go-module> [output-profile]}"
PROFILE="${2:-$ROOT_DIR/coverage/go/${MODULE//\//_}.postgres.out}"

: "${LINK_SAFETY_TEST_DATABASE_URL:?LINK_SAFETY_TEST_DATABASE_URL is required}"

case "$MODULE" in
  services/chat-service)
    dsn_var="CHAT_TEST_DATABASE_URL"
    package="./internal/storage"
    # Every PostgreSQL test declared in these files must be named above. See the
    # guard below for why the check is scoped to a glob rather than to the
    # package.
    required_glob="internal/storage/link_*_postgres_test.go"
    tests=(
      TestLinkScanAdmissionPostgreSQL
      TestPendingMessageVisibilityPostgreSQL
      TestLinkSafetyStatesPostgreSQL
      TestLinkScanWorkerLifecyclePostgreSQL
      TestLinkScanCreateReplayPostgreSQL
      TestLinkReconcilePostgreSQL
      TestLinkReconcileConcurrencyPostgreSQL
      TestCrossServiceMaliciousInvalidationPostgreSQL
      TestRecordLinkVerdictMaliciousInvalidationPostgreSQL
      TestLookupInconclusiveScansPostgreSQL
      TestLinkReconcileConvergenceScalePostgreSQL
      TestLinkReconcileEvidenceAgePostgreSQL
      TestLinkEvidenceExpiryPostgreSQL
      TestLinkSecondaryVerificationPostgreSQL
      TestExpiredProviderEvidenceIsNeverActedOnPostgreSQL
      TestSecondaryLaneWritesBelongToTheirAttemptPostgreSQL
      TestSecondaryCondemnationRequiresALiveClearancePostgreSQL
      TestLinkSafetyCheckValidationDoesNotBlockWritersPostgreSQL
      TestCrossServiceReconcileLeasePostgreSQL
      TestCrossServiceTwoURLLeaseOrderPostgreSQL
      TestEditMessageIsAtomicWithLinkSafetyPostgreSQL
      TestEditMessageRechecksLockedLinkRowsPostgreSQL
      TestEditWinsThenReconcileConvergesPostgreSQL
      TestEditRemovingURLRejectsStaleRefreshPostgreSQL
      TestTwoURLConcurrentEditsUseStableLockOrderPostgreSQL
      TestMessageSecuritySnapshotsAreOneAuthorizedProjectionPostgreSQL
      TestMaliciousBodyIsWithheldFromEveryProjectionPostgreSQL
      # Issue #1099. The quoted author named by the same statement as the quote.
      TestQuoteAuthorDisplayNameProjectionPostgreSQL
      # Issue #807. Per-target convergence (the deadline that ends every
      # pending row, the policy terminal's compare-and-set, the fan-out index
      # bound to the current body) and the workspace-scoped preview queue with
      # its claim, terminal outcomes, revocation and authorised image read.
      TestLinkTargetConvergencePostgreSQL
      TestLinkPreviewQueuePostgreSQL
      TestLinkScanDeadlineBlueGreenPostgreSQL
      TestLinkScanDeadlineIsAStateMachineInvariantPostgreSQL
      TestLinkPreviewDeadlineIsAStateMachineInvariantPostgreSQL
      TestMessagePriorityDefaultsToStandardPostgreSQL
      TestMessagePriorityAbsentOnCreateIsStandardPostgreSQL
      TestMessagePriorityConstraintAcceptsDeclaredValuesPostgreSQL
      TestMessagePriorityConstraintRejectsUnsupportedValuesPostgreSQL
      TestMessagePriorityConstraintRejectsInvalidUpdatePostgreSQL
      TestMessagePriorityCreateRoundTripsPostgreSQL
      TestMessagePriorityListingPreservesPriorityPostgreSQL
      TestMessagePriorityEditPreservesPriorityPostgreSQL
      TestNotificationOutboxCommitsWithMessagePostgreSQL
      TestNotificationOutboxRowContractPostgreSQL
      TestNotificationOutboxStoresNoMessageBodyPostgreSQL
      TestNotificationOutboxRetryCreatesNoDuplicatePostgreSQL
      TestNotificationOutboxDedupeIndexRefusesDuplicatesPostgreSQL
      TestNotificationOutboxRollsBackWithMessagePostgreSQL
      TestNotificationOutboxFailureTakesTheMessageWithItPostgreSQL
      TestNotificationOutboxConcurrentCreateStaysSinglePostgreSQL
      TestNotificationOutboxSurvivesRestartPostgreSQL
      TestNotificationOutboxIsolatedByWorkspacePostgreSQL
      TestNotificationOutboxClassifiesEachRecipientOncePostgreSQL
      TestNotificationOutboxNotifiesTheAnsweredAuthorPostgreSQL
      TestNotificationOutboxDoesNotFanOutChannelMessagesPostgreSQL
      TestNotificationOutboxSkipsRecipientsWhoLostAccessPostgreSQL
      TestNotificationOutboxWalksToDeliveredPostgreSQL
      TestNotificationOutboxSuppressionIsTerminalPostgreSQL
      TestNotificationOutboxTriggerRefusesDirectTerminalEscapePostgreSQL
      TestNotificationOutboxTriggerRefusesSkippedStepsPostgreSQL
      TestNotificationOutboxConcurrentTransitionHasOneWinnerPostgreSQL
      TestNotificationOutboxSuppressedReasonIsBoundedPostgreSQL
      TestNotificationOutboxSuppressedReasonPairingPostgreSQL
      TestNotificationOutboxRefusesUndeclaredValuesPostgreSQL
      TestNotificationOutboxStoresHistoricalOriginsPostgreSQL
      TestNotificationOutboxLeavesUnreadIndependentPostgreSQL
      TestNotificationOutboxParksClassifiedRecipientsPostgreSQL
      TestNotificationOutboxPromotedFromLinkScanPostgreSQL
      TestNotificationOutboxPromotionKeepsTheOriginalInstantPostgreSQL
      TestNotificationOutboxPromotionRetryCreatesNoDuplicatePostgreSQL
      TestNotificationOutboxPromotionIsAtomicPostgreSQL
      TestNotificationOutboxPromotesToPublicChannelReaderPostgreSQL
      TestNotificationOutboxPromotesDirectConversationPostgreSQL
      TestNotificationOutboxPromotionSkipsRecipientWhoLeftTheConversationPostgreSQL
      TestNotificationOutboxMigrationRoundTripPostgreSQL
      # Issue #894. Conversation description and creator resolution: an additive
      # column that leaves historical rows valid, two CHECK constraints counting
      # code points, and a LEFT JOIN that has to answer "nobody to name" without
      # losing the row. None of the three can be held by a fake.
      TestConversationAboutPostgreSQL
      # Issue #1398. What a word of the favorites search matches, and that the
      # cursor and the read access hold under every filter.
      TestFavoriteFilterPostgreSQL
      TestNotificationOutboxMigrationDownRefusesUnrepresentableStatePostgreSQL
      # Issue #136. The first three read the migrated schema and the fixture the
      # outbox suite above already seeds; the fourth creates and drops a database
      # of its own, exactly like the #741 round trip two lines up.
      TestRealtimeAndOutboxClassifyTheSameMessageIdenticallyPostgreSQL
      TestAReplyStaysAReplyWithoutAVisibleQuotePostgreSQL
      TestAnOrdinaryGroupMessageClassifiesIdenticallyPostgreSQL
      TestConversationNotificationLevelMigrationRoundTripPostgreSQL
      # Mute and Unmute racing on one row, from two connections, plus the
      # database's own refusal of the state the race used to produce. Only a
      # real PostgreSQL can hold either property: one is an interleaving and the
      # other is a CHECK constraint.
      TestPGXNotificationPrefStoreMuteUnmuteRacePostgreSQL
      TestPGXNotificationPrefStoreRacePreservesTheLevelPostgreSQL
      TestConversationNotificationPrefsRefuseTheSparseDefaultPostgreSQL
      TestConversationNotificationPrefsAllowAnUnsilencedLevelPostgreSQL
      # Issue #824. Per-recipient acknowledgement: a recipient set derived in
      # the same statement as the INSERT, a primary key that is the reason two
      # clicks cannot become two rows, conditional UPDATEs that make an
      # acknowledgement racing a reply or a deletion converge, and two CHECK
      # constraints deciding which states may ever be stored and whether a
      # resolution may exist without its instant.
      TestAcknowledgementAsksChannelMembersNotEveryReaderPostgreSQL
      TestAcknowledgementAsksConversationMembersPostgreSQL
      TestAcknowledgementAsksNobodyWhenItWasNotRequestedPostgreSQL
      TestAcknowledgementSnapshotDoesNotFollowMembershipPostgreSQL
      TestAcknowledgementIsUniquePerRecipientPostgreSQL
      TestAcknowledgeIsIdempotentPostgreSQL
      TestAcknowledgeConcurrentCallsConvergePostgreSQL
      TestReplyResolvesOnlyTheReplierPostgreSQL
      TestAcknowledgeAfterAReplyKeepsTheReplyPostgreSQL
      TestDeleteCancelsPendingAndKeepsAnswersPostgreSQL
      TestAcknowledgeRacingDeleteHasOneWinnerPostgreSQL
      TestEditDoesNotResetAcknowledgementPostgreSQL
      TestReadingAMessageDoesNotAcknowledgeItPostgreSQL
      TestAcknowledgementSummaryAndDetailPostgreSQL
      TestAcknowledgeRefusesSomebodyWhoWasNeverAskedPostgreSQL
      TestAcknowledgeRefusesAfterLosingAccessPostgreSQL
      TestAcknowledgementIsIsolatedByWorkspacePostgreSQL
      TestAcknowledgementStateConstraintRefusesUndeclaredValuesPostgreSQL
      TestAcknowledgementRefusesHalfAResolutionPostgreSQL
      TestAcknowledgementCascadesWithItsMessagePostgreSQL
      TestCountAcknowledgementRecipientsMatchesTheSnapshotPostgreSQL
      # Issue #824 round two. The fan-out bound decided inside the creating
      # statement, over the same snapshot the recipient rows are written from,
      # and an acknowledgement racing a reply for the same row.
      TestAcknowledgementBoundAdmitsExactlyTheLimitPostgreSQL
      TestAcknowledgementBoundRefusesTheWholeMessagePostgreSQL
      TestAcknowledgementBoundHoldsWhileMembershipGrowsPostgreSQL
      TestAcknowledgementReplayIsUnaffectedByTheBoundPostgreSQL
      TestAcknowledgeRacingReplyConvergesPostgreSQL
      TestAcknowledgeAfterLosingTheRaceChangesNothingPostgreSQL
      # Issue #824 round three. The page batch: one statement answering for a
      # whole page, with authorization still decided per message inside it.
      TestAcknowledgementBatchAnswersAWholePagePostgreSQL
      TestAcknowledgementBatchOmitsWhatTheCallerMayNotReadPostgreSQL
      TestAcknowledgementBatchGivesALateJoinerNoStatePostgreSQL
      # Issue #824 round four. One read, one statement, one snapshot: the
      # counts and the recipients they count can no longer be observed
      # half-applied while a concurrent transition commits between them.
      TestReadAcknowledgementNeverMixesSnapshotsPostgreSQL
      # Issue #825. The reminder schedule written by the same statement as the
      # message, the CHECK that makes reminders on a non-urgent message
      # unreachable, the conditional UPDATEs that decide which of two concurrent
      # resolutions wins, and the sender-only cancellation whose authorization is
      # a predicate of the statement rather than a read before it.
      TestPersistentReminderMigrationRoundTripPostgreSQL
      TestPersistentNotificationsAbsentLeavesNoScheduleWhatsoeverPostgreSQL
      TestUrgentWithoutPersistentNotificationsSchedulesNothingPostgreSQL
      TestPersistentNotificationsScheduleTheFirstReminderPostgreSQL
      TestPersistentNotificationsRequireUrgentInTheSchemaPostgreSQL
      TestReplyStopsOnlyTheRepliersRemindersPostgreSQL
      TestAcknowledgementStopsTheAcknowledgersRemindersPostgreSQL
      TestDeletingAMessageStopsItsRemindersPostgreSQL
      TestRemindersDoNotAppearInTheAcknowledgementSummaryPostgreSQL
      TestARemindedRecipientCannotAcknowledgePostgreSQL
      TestOnlyTheSenderCanCancelRemindersPostgreSQL
      TestARecipientCannotCancelSomebodyElsesRemindersPostgreSQL
      TestCancellingRemindersIsScopedToTheWorkspacePostgreSQL
      TestCancellingRemindersIsIdempotentPostgreSQL
      TestCancellingRemindersPreservesAnswersAlreadyGivenPostgreSQL
      TestCancellingRemindersOnAQuietMessageIsNotFoundPostgreSQL
      TestAWithheldMessageSchedulesNoRemindersPostgreSQL
      TestPublishingAWithheldMessageStartsItsRemindersPostgreSQL
      TestPromotingTwiceDoesNotRestartTheReminderClockPostgreSQL
      # Issue #1052. The meeting store authorizes and writes inside one
      # transaction, so its isolation, versioning, roster rules, locking
      # against concurrent revocation and account suspension and schema
      # invariants are only observable against a real database. The
      # migration round trip runs in a database of its own that the test
      # creates and drops.
      TestMeetingCreateAndReadRoundTripPostgreSQL
      TestMeetingCreateRefusalsPostgreSQL
      TestMeetingSchemaInvariantsPostgreSQL
      TestMeetingIsolationPostgreSQL
      TestMeetingJoinPoliciesPostgreSQL
      TestMeetingLifecyclePostgreSQL
      TestMeetingCancelIsIdempotentPostgreSQL
      TestMeetingOptimisticConcurrencyPostgreSQL
      TestMeetingParticipantsPostgreSQL
      TestMeetingConcurrentParticipantChangesPostgreSQL
      TestMeetingRSVPPostgreSQL
      TestMeetingMigrationRoundTripPostgreSQL
      TestMeetingDisposableDatabaseCleanupPostgreSQL
      TestMeetingRevocationBeforeWritePostgreSQL
      TestMeetingWriteBeforeRevocationPostgreSQL
      TestMeetingReadIsOneStatePostgreSQL
      TestMeetingSuspensionBeforeWritePostgreSQL
      TestMeetingWriteBeforeSuspensionPostgreSQL
      TestMeetingMembershipAfterLockPostgreSQL
      # Issue #1053: durable create, atomic invitees and lifecycle interleavings.
      TestMeetingAPICreateRosterAndReplayPostgreSQL
      TestMeetingAPICreateRefusalsAreAtomicPostgreSQL
      TestMeetingAPICreationNamespacePostgreSQL
      TestMeetingAPIClaimRollbackPostgreSQL
      TestMeetingAPIReplayAfterUnknownCommitPostgreSQL
      TestMeetingAPIReplayReauthorizesPostgreSQL
      TestMeetingAPIClaimSchemaPostgreSQL
      TestMeetingAPIClaimMigrationRoundTripPostgreSQL
      # Issue #1056: the authorized refetch and the post-commit realtime route.
      TestMeetingViewConvergesToTheCommittedStatePostgreSQL
      TestMeetingRealtimeRoutePostgreSQL
      # Issue #1057: the meeting card's anchor in the timeline.
      TestMeetingTimelineAnchorIsUniquePostgreSQL
      TestMeetingTimelineAnchorFollowsTheConversationPostgreSQL
      # Issue #1058: what the meeting details read beside the meeting.
      TestMeetingViewTellsWhatTheDetailsShowPostgreSQL
      TestMeetingRosterNamesItsParticipantsPostgreSQL
      # Issue #1059: an idempotent answer and racing answers.
      TestMeetingRSVPIsIdempotentPostgreSQL
      TestMeetingRSVPConcurrentAnswersPostgreSQL
      # Issue #1060: a meeting's call, admitted and kept by the meeting's rules.
      TestMeetingCallIsCreatedOnFirstAdmissionAndSharedPostgreSQL
      TestMeetingCallRefusesWhoMayNotSeeTheMeetingPostgreSQL
      TestMeetingCallWindowPostgreSQL
      TestMeetingCallOverMeetingsPostgreSQL
      TestMeetingCallRevocationEndsTheStayPostgreSQL
      TestMeetingCallEndsOnlyWithItsLastParticipantPostgreSQL
      TestMeetingCallSimultaneousFirstAdmissionsOpenOneCallPostgreSQL
      TestMeetingViewTellsEachReaderTheirJoinWindowPostgreSQL
      TestMeetingAPISimultaneousClaimsPostgreSQL
      TestMeetingAPIClaimWaitsForRollbackPostgreSQL
      TestMeetingAPIMutationsSerializePostgreSQL
      TestMeetingAPICreateRevocationFirstPostgreSQL
      TestMeetingAPICreateBeforeRevocationPostgreSQL
      TestMeetingAPICreateVersusSuspensionPostgreSQL
      TestMeetingAPICreateBeforeSuspensionPostgreSQL
      TestMeetingAPICohostAndCancelAuthorizationPostgreSQL
      TestMeetingAPIRoleRevocationBeforeUpdatePostgreSQL
      TestMeetingAPIReplayDuringRevocationPostgreSQL
      TestMeetingAPIWriteErrorsLeaveNoSuccessPostgreSQL
      TestMeetingAPIInvalidUpdatesLeaveHistoryPostgreSQL
      TestMeetingAPIStorageRejectsInvalidInitialRolesPostgreSQL
      # Issue #1054. Contextual selection, bounded roster, bulk and lock ordering.
      TestMeetingSelectionContextsPostgreSQL
      TestMeetingSelectionDirectDMPostgreSQL
      TestMeetingSelectionLargeChannelPostgreSQL
      TestMeetingSelectionBulkLimitPostgreSQL
      TestMeetingSelectionBulkSemanticsPostgreSQL
      TestMeetingSelectionBulkRollbackPostgreSQL
      TestMeetingSelectionConstantQueriesPostgreSQL
      TestMeetingSelectionCurrentEligibilityPostgreSQL
      TestMeetingSelectionBulkConcurrentPostgreSQL
      TestMeetingSelectionBulkSimultaneousPostgreSQL
      TestMeetingSelectionBulkRevocationPostgreSQL
      TestMeetingSelectionBulkLostConversationPostgreSQL
      TestMeetingSelectionRoleSerializationPostgreSQL
      # Q-001: PATCH merges against the same locked version used by CAS.
      TestMeetingPatchStalePolicyPostgreSQL
      TestMeetingPatchLockedSnapshotPostgreSQL
      TestMeetingPatchCohostPartialPostgreSQL
      TestMeetingPatchAuthorizationPrecedencePostgreSQL
      TestMeetingPatchConcurrentHTTPPostgreSQL
    )
    ;;
  services/notification-service)
    # Issue #742. Its own variable for the same reason the other two have theirs:
    # the DSN is exported for this invocation only, so a plain `go test ./...`
    # keeps skipping every opt-in suite.
    dsn_var="NOTIFICATION_TEST_DATABASE_URL"
    package="./internal/storage"
    tests=(
      TestNotificationClaimIsExclusivePostgreSQL
      TestNotificationClaimDistributesDisjointWorkPostgreSQL
      TestNotificationClaimRespectsTheBatchSizePostgreSQL
      TestNotificationClaimOrderIsDeterministicPostgreSQL
      TestNotificationLeaseProtectsAClaimPostgreSQL
      TestNotificationExpiredLeaseIsRecoveredPostgreSQL
      TestNotificationBacklogSurvivesAWorkerRestartPostgreSQL
      TestNotificationClaimSkipsSuppressedAndTerminalEventsPostgreSQL
      TestNotificationClaimStopsAtTheAttemptCeilingPostgreSQL
      TestNotificationExhaustedClaimsAreRetiredPostgreSQL
      TestNotificationExhaustedReaperSparesALiveClaimPostgreSQL
      TestNotificationOutcomesAreCompareAndSetPostgreSQL
      TestNotificationRetryScheduleIsPersistedPostgreSQL
      TestNotificationLastErrorCannotHoldAPayloadPostgreSQL
      TestNotificationClaimReturnsReferencesOnlyPostgreSQL
      TestNotificationBacklogCountsOpenWorkPostgreSQL
      TestNotificationEvaluationIsExclusivePostgreSQL
      TestNotificationStaleClaimCannotFinalisePostgreSQL
      TestNotificationDueRetryIsNotStarvedByNewWorkPostgreSQL
      TestNotificationDueRetryOutranksFreshlyEvaluatedHistoryPostgreSQL
      TestNotificationEvaluationStampsAvailabilityPostgreSQL
      TestNotificationSuppressionStampsNoAvailabilityPostgreSQL
      TestNotificationFutureRetryStaysUnclaimedPostgreSQL
      TestMuteResolutionPostgreSQL
      # Issue #798. Do Not Disturb, read by the same batch statement.
      TestDoNotDisturbResolutionPostgreSQL
      # Issue #745. The push subscription contract: two unique indexes deciding
      # identity and endpoint ownership under concurrency, the generation that
      # keeps a late delivery answer off the endpoint that replaced the one it
      # describes, the lifecycle CHECK, and the authorisation query against the
      # real auth and chat schemas.
      TestPushSubscriptionRegistersPostgreSQL
      TestPushSubscriptionRetryIsIdempotentPostgreSQL
      TestPushSubscriptionReRegistersTheSameDevicePostgreSQL
      TestPushSubscriptionKeepsSeveralDevicesPostgreSQL
      TestPushSubscriptionEndpointCannotChangeOwnerPostgreSQL
      TestPushSubscriptionEndpointIsIsolatedAcrossWorkspacesPostgreSQL
      TestPushSubscriptionIsUnreachableByAnotherUserPostgreSQL
      TestPushSubscriptionConcurrentRegistrationStaysSinglePostgreSQL
      TestPushSubscriptionConcurrentEndpointClaimHasOneWinnerPostgreSQL
      TestPushSubscriptionConcurrentDisableAndRegisterStaysCoherentPostgreSQL
      TestPushSubscriptionSuccessResetsFailuresPostgreSQL
      TestPushSubscriptionGoneStatusesInvalidatePostgreSQL
      TestPushSubscriptionTransientFailuresDoNotInvalidatePostgreSQL
      TestPushSubscriptionInvalidationIsPerSubscriptionPostgreSQL
      TestPushSubscriptionLateResultsCannotReviveOrRewritePostgreSQL
      TestPushSubscriptionDisableRetainsTheRowPostgreSQL
      TestPushSubscriptionDisablePreservesAProviderVerdictPostgreSQL
      TestPushSubscriptionReRegistrationRevivesARetiredRowPostgreSQL
      TestPushSubscriptionHasNoDeviceCeilingPostgreSQL
      TestPushSubscriptionStartsAtAValidGenerationPostgreSQL
      TestPushSubscriptionIdenticalRetryKeepsTheGenerationPostgreSQL
      TestPushSubscriptionRotationAdvancesTheGenerationPostgreSQL
      TestPushSubscriptionReactivationAfterDisableAdvancesTheGenerationPostgreSQL
      TestPushSubscriptionReactivationAfterRetirementAdvancesTheGenerationPostgreSQL
      TestPushSubscriptionStaleResultCannotTouchANewGenerationPostgreSQL
      TestPushSubscriptionCurrentGenerationStillAppliesPostgreSQL
      TestPushSubscriptionRotationClearsSuccessHistoryPostgreSQL
      TestPushSubscriptionIdenticalRetryKeepsSuccessHistoryPostgreSQL
      TestPushSubscriptionSchemaRefusesIncoherentRowsPostgreSQL
      TestPushSubscriptionSchemaCarriesItsIndexesPostgreSQL
      TestPushSubscriptionMigrationRoundTripPostgreSQL
      TestPushPrincipalResolvesFromTheSessionPostgreSQL
      TestPushPrincipalRefusesAMismatchedSessionPostgreSQL
      TestPushPrincipalRefusesARetiredSessionPostgreSQL
      TestPushPrincipalRefusesALostMembershipPostgreSQL
      # Issue #746. The Web Push delivery ledger: a primary key deduplicating
      # under genuine concurrency with no read before any write, a fan-out whose
      # exclusions are a join rather than a filter in Go, and two cascades that
      # are the whole of this table's retention policy.
      # Issue #825. The reminder scheduler: a due-reminder claim two schedulers
      # cannot both take, a unique index deciding whether the nth reminder
      # already exists, one statement writing both the outbox row and the
      # schedule, a ceiling that produces the EXPIRED state 000049 declared, and
      # a claim predicate that refuses a reminder whose recipient answered.
      TestReminderWindowBoundaryIsExactPostgreSQL
      TestDueReminderIsScheduledAndTheWindowAdvancesPostgreSQL
      TestScheduledReminderEntersTheOrdinaryQueuePostgreSQL
      TestSeveralReminderCyclesUseTheExactWindowPostgreSQL
      # The claim's linearization point: two real transactions proving that a
      # PENDING -> terminal transition and the claim are serialized on the
      # recipient's own row, in both orders.
      TestReminderClaimLosesToACommittedTerminalTransitionPostgreSQL
      TestReminderClaimRefusesARecipientBeingResolvedConcurrentlyPostgreSQL
      TestReminderClaimHoldsTheLinearizationPointAgainstATransitionPostgreSQL
      TestOnlyAPendingRecipientProducesAReminderPostgreSQL
      TestResolvingOneRecipientLeavesTheOthersRemindedPostgreSQL
      TestADeletedMessageRemindsNobodyPostgreSQL
      TestAMessageThatNoLongerAsksRemindsNobodyPostgreSQL
      TestRepeatingAReminderPassCreatesNoSecondEventPostgreSQL
      TestConcurrentSchedulersProduceOneReminderEachPostgreSQL
      TestReminderSchedulingRespectsTheBatchSizePostgreSQL
      TestRemindersStopAtTheCeilingPostgreSQL
      TestTheCeilingDoesNotWithdrawAConfirmationRequestPostgreSQL
      TestAResolvedRecipientsReminderIsNotClaimablePostgreSQL
      TestAResolvedRecipientsReminderIsSuppressedPostgreSQL
      TestSuppressingResolvedRemindersSparesTheLiveOnesPostgreSQL
      TestOrdinaryNotificationsAreUnaffectedByTheReminderPredicatePostgreSQL
      TestUrgentReminderDedupeKeyMatchesSQLPostgreSQL
      TestPushDeliveryFanOutReturnsEveryActiveBrowserPostgreSQL
      TestPushDeliveryFanOutIsScopedToTheRecipientPostgreSQL
      TestPushDeliveryFanOutExcludesRetiredBrowsersPostgreSQL
      TestPushDeliveryFanOutExcludesDisabledBrowsersPostgreSQL
      TestPushDeliveryFanOutExcludesAlreadyDeliveredBrowsersPostgreSQL
      TestPushDeliveryLedgerIsPerNotificationPostgreSQL
      TestPushDeliveryConcurrentRecordsStaySinglePostgreSQL
      TestPushDeliveryReplayKeepsTheFirstRecordPostgreSQL
      TestPushDeliveryLedgerCascadesFromBothParentsPostgreSQL
      TestPushDeliveryLedgerRefusesIncoherentRowsPostgreSQL
      TestPushDeliveryLedgerMigrationRoundTripPostgreSQL
      # Issue #746 again: why a compare-and-set matched nothing. A 410 about an
      # endpoint the browser has already replaced must not retire the live
      # generation that replaced it, and only the database can decide that.
      TestPushDeliveryStale410DoesNotRetireARotatedSubscriptionPostgreSQL
      TestPushDeliveryClassifiesEveryCompareAndSetOutcomePostgreSQL
      TestPushDeliveryEveryOutcomeIsClassifiedPostgreSQL
      # Issue #870: the push preview's authorization, which is a WHERE clause
      # spanning five tables and chat.channel_visible_to_user. Nothing but a real
      # database can decide it, and the mock-level guard in
      # notification_outbox_store_test.go only proves the predicates are present
      # in the statement — not that they refuse what they are there to refuse.
      # Every read-access revocation the projection must honour is here.
      TestNotificationPresentationProjectsTheMessagePostgreSQL
      TestNotificationPresentationDMReadAccessPostgreSQL
      TestNotificationPresentationPreservesGroupKindWithAnyTitlePostgreSQL
      TestNotificationPresentationRevokedReadAccessPostgreSQL
      TestNotificationPresentationUsesTheOutboxRecipientPostgreSQL
      TestNotificationPresentationStopsWhenAccessIsRevokedPostgreSQL
      TestNotificationPresentationRefusesUnpublishableStatesPostgreSQL
      TestNotificationPresentationIsScopedToTheTenantPostgreSQL
      TestNotificationPresentationOfAnEmptyMessagePostgreSQL
      TestNotificationPresentationBoundsTheBodyPostgreSQL
      TestNotificationPresentationBoundsTheSenderAndContextPostgreSQL
      TestNotificationPresentationClaimSnapshotPostgreSQL
      TestNotificationPendingOmitsPresentationPostgreSQL
      TestNotificationClaimWithoutPreviewPostgreSQL
      # The rollout flag's cost, proved by EXPLAIN (ANALYZE) over the real claim:
      # with previews off the presentation subquery is not executed at all.
      TestNotificationPreviewClaimPlanPostgreSQL
      # SR-001: the recipient's global account, which is not their workspace
      # membership. Suspending somebody revokes their sessions and leaves the
      # membership and the push subscription standing, so these are distinct
      # from the workspace_members cases in RevokedReadAccess above and are
      # named so nobody has to work that out from the body.
      TestNotificationPresentationRejectsGloballySuspendedRecipientPostgreSQL
      TestNotificationPresentationRejectsDeletedRecipientPostgreSQL
      TestNotificationPresentationRetryRechecksGlobalAccountPostgreSQL
      TestPushDeliveryFanOutExcludesGloballyInactiveAccountsPostgreSQL
    )
    ;;
  services/file-service)
    dsn_var="FILE_TEST_DATABASE_URL"
    # The CQ-002 end-to-end proof lives with the preview service, because what it
    # asserts is that no outbound request leaves it. Both packages are named so one
    # profile still covers the whole RF-21 surface in this module.
    package="./internal/storage ./internal/linkpreview"
    tests=(
      TestLinkScanStorePostgreSQL
      TestLinkScanReconcilePostgreSQL
      TestLinkFetchDenylistPostgreSQL
      TestLinkScanReconcileEvidenceAgePostgreSQL
      TestLinkScanReconcileColumnAllowlistPostgreSQL
      TestPreviewRefusesADeniedURLPostgreSQL
      TestLinkFetchDenylistBackfillPostgreSQL
      TestLegacySafeWriterLosesToAConcurrentCondemnationPostgreSQL
    )
    ;;
  *)
    echo "No RF-21 PostgreSQL coverage is defined for $MODULE." >&2
    exit 1
    ;;
esac

# The list catches a renamed test; it cannot catch one that was never added.
#
# That is the hole the second Code Quality review found: the two regressions
# proving the first review's blockers passed when run by hand and were in no
# CI profile at all, because nothing compared the list against the tests that
# exist.
#
# The guard is a glob and not the whole package on purpose. Discovering every
# *_postgres_test.go would drag in the suites this file exists to keep apart —
# chat-service's own older suites drop and recreate the `chat` schema, and
# file-service's upload-admission suite takes advisory locks and does not
# finish. The link-safety files are one coherent suite that already runs
# together, so "everything in them is measured" is both true and worth
# asserting.
if [ -n "${required_glob:-}" ]; then
  declared="$(
    cd "$ROOT_DIR/$MODULE"
    # shellcheck disable=SC2086 # required_glob is a package constant, expanded on purpose.
    grep -hoE '^func (Test[A-Za-z0-9_]*PostgreSQL)' $required_glob |
      sed 's/^func //' | LC_ALL=C sort -u
  )"
  missing=""
  # Checking a here-string avoids a false missing test from SIGPIPE under pipefail.
  measured="$(printf '%s\n' "${tests[@]}")"
  while IFS= read -r test_name; do
    [ -n "$test_name" ] || continue
    grep -Fxq -- "$test_name" <<<"$measured" || missing="$missing $test_name"
  done <<<"$declared"
  if [ -n "$missing" ]; then
    echo "PostgreSQL tests in $required_glob are not measured by $MODULE:$missing" >&2
    echo "Add them to the list in $(basename "${BASH_SOURCE[0]}"), or this coverage is a lie." >&2
    exit 1
  fi
fi

# `go test -run` succeeds when a named test was renamed or removed. Refuse that
# silent coverage hole by checking every exact name before running the suite.
listed_tests="$({
  cd "$ROOT_DIR/$MODULE"
  go test $package -list '^Test'
})"
for test_name in "${tests[@]}"; do
  if ! grep -Fxq -- "$test_name" <<<"$listed_tests"; then
    echo "Required PostgreSQL test is missing from $MODULE: $test_name" >&2
    exit 1
  fi
done

run="^($(
  IFS='|'
  echo "${tests[*]}"
))\$"

mkdir -p "$(dirname "$PROFILE")"

echo "==> go test coverage RF-21 PostgreSQL $MODULE"
(
  cd "$ROOT_DIR/$MODULE"
  env "$dsn_var=$LINK_SAFETY_TEST_DATABASE_URL" \
    go test $package \
    -run "$run" \
    -v \
    -count=1 \
    -covermode=atomic \
    -coverprofile="$PROFILE"
)

# A -run that matches nothing still writes a profile, all counters zero. That is
# the failure mode a renamed test would cause, so it is refused here rather than
# surfacing later as an unexplained drop in total coverage.
if [ ! -s "$PROFILE" ] || ! awk 'NR > 1 && $3 > 0 { found = 1; exit } END { exit found ? 0 : 1 }' "$PROFILE"; then
  echo "RF-21 PostgreSQL coverage for $MODULE recorded no executed statements: ${tests[*]}" >&2
  exit 1
fi

# Ownership resets auth/chat schemas, so it must use a different database from
# Link Safety. Measure its existing integration tests here instead of running
# them again in the integration job and leaving their statements uncovered.
# The scheduled message suite (issues #1367, #1395) resets the chat schema too
# and shares that database: one `go test` run, one test after the other.
if [ "$MODULE" = "services/chat-service" ] && [ -n "${OWNERSHIP_COVERAGE_DATABASE_URL:-}" ]; then
  ownership_profile="${PROFILE%.out}.ownership.out"
  ownership_merged="${PROFILE%.out}.ownership-merged.out"
  (
    cd "$ROOT_DIR/$MODULE"
    env OWNERSHIP_TEST_DATABASE_URL="$OWNERSHIP_COVERAGE_DATABASE_URL" \
      CHAT_TEST_DATABASE_URL="$OWNERSHIP_COVERAGE_DATABASE_URL" \
      go test ./internal/storage -run '^(TestOwnership.*PostgreSQL$|TestScheduledStorePostgreSQL_)' -count=1 \
      -covermode=atomic -coverprofile="$ownership_profile"
  )
  if ! awk 'NR > 1 && $3 > 0 { found = 1 } END { exit found ? 0 : 1 }' "$ownership_profile"; then
    echo "Ownership PostgreSQL coverage recorded no executed statements." >&2
    exit 1
  fi
  awk -f "$ROOT_DIR/scripts/ci/merge-go-coverprofiles.awk" \
    "$PROFILE" "$ownership_profile" >"$ownership_merged"
  mv "$ownership_merged" "$PROFILE"
fi

echo "PostgreSQL coverage written to ${PROFILE#"$ROOT_DIR"/}."
