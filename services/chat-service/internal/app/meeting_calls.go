package app

// attachMeetingCalls opens the meeting call target of issue #1060 when its
// rollout gate is open (see config.MeetingCallsEnabled): admissions into a
// meeting's call, and the join window each reader is told. The authorization
// of meeting call leases ships in every build, so a call opened by one slot is
// renewed correctly by any slot that runs #1060.
func (b *bootstrap) attachMeetingCalls() {
	if !b.cfg.MeetingCallsEnabled {
		return
	}
	if b.services.call != nil {
		b.services.call.WithMeetingCalls(true)
	}
	if b.services.meeting != nil {
		b.services.meeting.WithMeetingCalls(true)
	}
}
