import type { ResourceCallKind } from "../chat/callApi";
import type { fetchSidebarData } from "../chat/chatApi";
import type { Call } from "../chat/callState";

export type CallDirectory = Awaited<ReturnType<typeof fetchSidebarData>>;

/** Who the dedicated tab shows in its header. */
export interface CallTarget {
  id: string;
  name: string;
  avatarUrl: string | undefined;
}

/** The name a meeting's call goes by when the meeting itself cannot be read. */
export const MEETING_CALL_FALLBACK_TITLE = "Reunião";

/** The resource a call belongs to, or null for a direct call between two people. */
export function resourceCallKind(call: Call): ResourceCallKind | null {
  const type = call.target_type;
  return type === "channel" || type === "dm" || type === "meeting" ? type : null;
}

/**
 * Resolves the header target of a dedicated call tab. Null while it is not
 * known yet: a channel or group missing from the directory, or a meeting whose
 * title is still being read. `meetingTitle` is "" once that read failed.
 */
export function callTarget(
  call: Call,
  directory: CallDirectory,
  meetingTitle: string | undefined,
): CallTarget | null {
  switch (call.target_type) {
    case "meeting":
      return meetingTarget(call, meetingTitle);
    case "channel":
      return namedTarget(directory.channels.find((channel) => channel.id === call.target_id));
    case "dm":
      return namedTarget(directory.dms.find((dm) => dm.id === call.target_id));
    default:
      return directTarget(call, directory);
  }
}

function meetingTarget(call: Call, title: string | undefined): CallTarget | null {
  if (title === undefined) return null;
  return {
    id: call.target_id ?? "",
    name: title || MEETING_CALL_FALLBACK_TITLE,
    avatarUrl: undefined,
  };
}

// A channel/group name is never an individual's identity (issue #612): the
// avatar stays undefined, never a room-level picture.
function namedTarget(room: { id: string; name: string } | undefined): CallTarget | null {
  return room ? { id: room.id, name: room.name, avatarUrl: undefined } : null;
}

// The direct peer's real avatar (issue #612), already resolved by the existing
// DMCounterpart contract, only ever attached when the call is one person.
function directTarget(call: Call, directory: CallDirectory): CallTarget {
  const peerID = call.caller_id === directory.currentUserId ? call.callee_id : call.caller_id;
  const peer = directory.dms.find((dm) => dm.counterpart?.userId === peerID)?.counterpart;
  return { id: peerID, name: peer?.displayName ?? "Participante", avatarUrl: peer?.avatarUrl };
}
