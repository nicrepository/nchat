# Conversation read state

The chat backend is the source of truth for unread counts. It stores one read
state per user, workspace and conversation, and derives the unread count from
it.

Mention highlighting is intentionally not part of this contract. It remains a
client-side hint because mention parsing currently exists only in the web app.

Issue: #1082 (read state decoupled from the viewport tail). How this contract
evolves for read receipts (#687): [ADR-0006](../adr/0006-read-cursor-source-of-truth.md).

## Canonical order

Every message listing returns messages in `(created_at, id)` order, and the read
cursor is a position in that same order. `created_at` is compared as an instant
(never as text — RFC 3339 drops trailing zeros, so `10:00:00Z` and
`10:00:00.1Z` sort the wrong way as strings, and two notations of one instant
are equal); ties fall to the message id. Clients must not infer order from the
UUID alone.

## Read state rows

A row of `chat.conversation_read_state` holds two independent claims. Migration
`000069` adds the second one; nothing is inferred from the values.

| Claim           | Columns                                                       | Meaning                                                                                                                           |
| --------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Legacy boundary | `last_read_at` (`last_read_message_id` is informational only) | Everything created at or before `last_read_at` is read. Every row written before #1082, and what a previous release writes.       |
| Message cursor  | `cursor_created_at`, `cursor_message_id` (both or neither)    | That message and everything before it in canonical order are read. Only this release writes it; a previous release never sees it. |

A message is read when **either** claim covers it. Both are prefixes of the same
total order, so their union is simply the later of the two. A read never moves
either back, so it never moves the union back; the only operation that can is
the reader's own [mark as unread](#marking-a-conversation-unread-issue-1316),
under a new `unread_epoch`. A writer that only knows the boundary can therefore
neither corrupt nor reinterpret the cursor: whatever it writes can only add to
what is read, never turn `(now(), id)` into a message position.

When this release advances the cursor to message `c`, it also raises the
boundary to `c.created_at − 1µs` (never lowering it). `created_at` has
microsecond resolution, so that boundary covers exactly the messages strictly
before `c`'s instant — a subset of what the cursor covers. A reader that only
knows the boundary sees a conservative read point, never a message that was not
read.

Migration `000080` (#1217) adds a third claim in shadow: `read_seq`, the
greatest `message_seq` a read has accepted, and `read_seq_advanced_at`, the
database instant of its last strict advance (both or neither). The same write
sets them from the resolved message, or for a mark-all from the greatest
`message_seq` the caller can see, and leaves them alone when that message has
no sequence yet. The read write response exposes this cumulative shadow claim
to the authenticated reader (#1218), and so does `read_cursor.updated` (#1222).
`unread_count` and `read_through` are defined by the two legacy claims alone.
`read_seq` is a cumulative claim, not proof that any message was seen, and its
instant is not a read receipt time (ADR-0006 §6.2.1).

Marking a conversation unread leaves `read_seq` and its instant alone: they
record what a read has accepted, which a rewind does not undo. From then on
`read_seq` can cover messages that count as unread, so it says nothing about
unread in either direction.

Migration `000084` (#1221) adds `unread_seq`, the unread frontier in
`message_seq` order. Every read and mark as unread writes it next to the claims
above; nothing reads it unless the capability in
[Unread by message_seq](#unread-by-message_seq-issue-1221-off-by-default) is on.

## Sidebar response

`GET /api/chat/sidebar` includes, on every channel and DM row:

| Field                  | Type                 | Meaning                                                                    |
| ---------------------- | -------------------- | -------------------------------------------------------------------------- |
| `unread_count`         | non-negative integer | Active messages from other users neither claim covers                      |
| `unread_mention_count` | non-negative integer | How many of those mention the reader (#1393)                               |
| `read_through`         | object or `null`     | The read point `unread_count` is counted from; `null` when never read here |

A row may also carry `exposure_context` (string, #1226): an opaque value for the
individual exposures of #1364, to be sent back unchanged with each one. It is
there only while `CHAT_MESSAGE_EXPOSURE_ENABLED` is on, which is **off by default
and must stay off**, the database's collection gate is open, the reader was given
notice of the policy's scope, and the policy allows receipts in that type of
conversation. When any of it cannot be checked, the sidebar is served without it. It belongs to one session, reader and conversation, and is replaced
when access is revoked or the policy changes. Without it a client collects
nothing. It goes back in
[Individual exposures](#individual-exposures-post-exposures-issue-1364-off-by-default).

and, once at the top level, `"precise_read_cursor": true` — the capability that
says this server takes message positions (below), and `"mark_unread": true` —
the capability that says this server implements `POST …/unread` and
`unread_epoch` ordering (issue #1316). A server without them omits the fields.

Every row and read-state response also carries `unread_epoch` (non-negative
integer, default `0`). `unread_count` is capped at `100` on the server (rendered
as `99+` in the web client) so rewinding a large conversation stays bounded.

`unread_mention_count` (#1393) travels wherever `unread_count` does, is counted
from the same point and has the same cap. A mention is a `mention` row of the
reader's own in `chat.notification_outbox`, so what counts is what notified:
individual mentions, `@all` in a group and webhook mentions. A message withheld
by a link scan counts once it is published; one removed, and one in a
conversation the reader can no longer see, does not. A retention job on that
table must keep the rows of unread messages, or the count drops. A server that
predates the field omits it, and the web client then keeps the single badge
with the `@` it remembers locally. A client that predates it ignores it.

`read_through` is `{ "created_at": "<RFC 3339>", "message_id": "<uuid>" | null }`:
the later of the two claims — the cursor as a message position, or, when the
boundary is later, the boundary as an instant (`message_id: null`, everything
created at or before it — its informational id is never exposed as a
position). `created_at` keeps its full sub-second fraction.

No field says which messages a count included or how fresh it is: the newest
message a count happened to see is no clock — a late commit can land before
it, and a deletion can move it back. The one ordering a client can rely on is
the read point's: within one `unread_epoch` it never moves back, and a higher
epoch always wins (see Web client).

Messages sent by the caller never count. Messages withheld by link scanning
(`pending_link_scan`) and removed messages do not count. Channels, direct
conversations and groups use the same rule:
`created_at > last_read_at AND (cursor IS NULL OR (created_at, id) > cursor)`.

## Advancing the read point

| Target             | Endpoint                                   |
| ------------------ | ------------------------------------------ |
| Channel            | `POST /api/chat/channels/{channelID}/read` |
| Direct or group DM | `POST /api/chat/dm/{conversationID}/read`  |

The body is optional. When supplied, its strict JSON shape is:

```json
{
  "last_read_message_id": "00000000-0000-4000-8000-000000000000",
  "read_cursor": "message",
  "unread_epoch": 0
}
```

`unread_epoch` is optional. When supplied, the server only advances the read
claims when the row's current `unread_epoch` still equals it, preventing an
in-flight read from undoing a newer manual "mark as unread". A refused read
moves no claim, `read_seq` included, and still answers `200` with the current
state, whose `unread_epoch` tells the client it was late. Without the field —
a client older than #1316 — a read is not guarded: one that names a message past
the rewound cursor moves it forward again.

The guard compares against a **stored row**, so it applies only to the update of
one. When the reader has no row for the conversation yet, there is nothing to
compare: the read is accepted under any non-negative `unread_epoch`, creates the
row at epoch `0`, and answers `unread_epoch: 0`. If the client sent another
value, chat-service takes that answer for a late read and announces no
`conversation.read`, although the read was stored. With a row, the same request
is refused and changes nothing. If another request creates the row first, the
insert becomes an update and the guard applies.

`read_cursor: "message"` is the protocol marker: the client means "a message
position". Any other value is `400`, and a previous release — whose decoder
refuses unknown fields — answers `400` to the marker itself instead of
recording `now()` for a request it does not understand. That refusal needs a
body the old decoder reads, which it does only when the length is known
([below](#unknown-body-length-and-pods-before-1218)). The marker is optional for
this release.

`last_read_message_id` means "I have read through this message". In one
statement the server authorizes the caller for the conversation, resolves the
message inside that conversation and workspace and visible to the caller, and
moves the cursor to that message's own `(created_at, id)` — never the request
time or anything else the client sends.

An absent body or `{}` means "mark the whole conversation read". The server
reads at most 64 KiB regardless of Content-Length, including chunked bodies.
Only a single JSON object with unique, exact field names and non-null values —
strings, and an integer for `unread_epoch` — is accepted when a body is present.
`read_cursor: "message"` requires `last_read_message_id`; `unread_epoch` alone is
a guarded mark-all. For mark-all, the server resolves the newest message
visible to the caller at that moment and advances to it under the same rule.
Messages that arrive afterwards
— including one at the same microsecond with a later id — stay unread. Marking
an empty conversation read succeeds and writes nothing.

A read only moves the cursor forward in canonical order, and the boundary only
up. The comparison runs in PostgreSQL against the latest committed row
(`INSERT … ON CONFLICT … DO UPDATE … WHERE`), so duplicate, out-of-order and
concurrent requests from several tabs, devices or releases all leave the
greatest point: tab A at 120, tab B at 150 and a late tab A at 130 end at 150.

A successful call answers `200 OK` with the read state as it stands after the
write — including a call that moved nothing:

```json
{
  "data": {
    "unread_count": 2,
    "unread_mention_count": 1,
    "read_through": { "created_at": "2026-07-15T10:03:00.123456Z", "message_id": "…" },
    "unread_epoch": 0,
    "read_seq": "1547",
    "read_seq_advanced_at": "2026-07-15T10:04:00.123456Z"
  }
}
```

`read_seq` is a signed, base-10 string to preserve the full PostgreSQL BIGINT
range in JavaScript, including negative historical sequences. It and
`read_seq_advanced_at` are both `null` until a sequenced message has been
accepted. The latter is an RFC 3339 UTC instant of the database's last strict
advance; retries and stale writes preserve it. The pair can lag the legacy
read point during rollout or partial backfill. It describes the reader's
cumulative claim. The client never sends a sequence: since #1217 the server
resolves it from the authorized `last_read_message_id`. Declaring individual
exposure depends on D-1 (ADR-0006 §14.3).

A missing conversation, an unauthorized one, and a message outside it, not
visible to the caller or nonexistent all return the same non-enumerating `404`.

A refused body is `400` and writes nothing. The message tells the cases apart:

| Case                                                                                        | Message                                     |
| ------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Malformed or oversized JSON, unknown or repeated field, `null` or a value of the wrong type | `invalid request body`                      |
| `last_read_message_id` is not a UUID                                                        | `last_read_message_id must be a valid UUID` |
| `read_cursor` is not `"message"`                                                            | `read_cursor must be "message"`             |
| `read_cursor: "message"` without `last_read_message_id`                                     | `read_cursor requires last_read_message_id` |
| `unread_epoch` is negative                                                                  | `unread_epoch must be non-negative`         |

Access is decided by the write statement's snapshot. If the caller loses access
after it — leaves the DM, is removed from the private channel or the workspace
— the read-back finds nothing and the answer is the same `404`, with no
`conversation.read` event. `404` therefore means "no access now". It does not
undo a write that statement had already made while the caller could read the
conversation, which covers only messages visible to them at that moment.

`POST …/read` has a per-user budget of its own — 180 requests a minute, per
replica — sized from the web client's write cadence (below) and separate from
the ten-a-minute budget of pin, mute and ownership actions. Past it, the
answer is `429` with `Retry-After: 60`.

### Rollout

The migration is expand-only (two nullable columns and a pair check), so both
releases run against it during blue/green:

- **Old writes after new.** A previous release updates only the boundary
  (`now()`, informational id). The cursor is untouched, and the union is still
  the later of the two — a write can only add reads, never reinterpret one.
- **Old reads after new.** A previous release reads the boundary, which this
  release keeps at `cursor − 1µs`: what it reports read is a subset of what
  was read.
- **Rollback.** Rolling the migration back drops the cursor columns; every row
  reads by its boundary, which never covers a message the reader did not read.
- **Old frontend, new backend.** No marker, same body: accepted as before.
- **New frontend, old backend.** The sidebar carries no `precise_read_cursor`,
  so the client preserves the server count and sends no automatic read writes.
  Explicit manual "mark the whole conversation read" remains available. A
  loaded timeline may contain gaps, so seeing all loaded rows is insufficient.
  Were a position
  sent anyway, the marker makes the old backend refuse it, provided the request
  reaches it with a known length.

`000080` is expand-only as well. A release before #1217 never names its
columns, so it keeps reading and writing the claims above and `read_seq` just
stops advancing — the shadow claim can lag what the other two cover. Undoing
it follows one order: every slot on a release before #1217 (so before #1316
too), no client depending on the two fields, the down of `000084`, the down of
`000081`, the down of `000080`, then any down of `000079`/`000078` (production runbook, message
sequence). No down is safe while a binary or a client depends on its columns, and
the down of `000084` refuses to run in that case.
Without `000080`, the read endpoint of a #1217+ pod fails, and the values are
lost for good. Without `000081`, a #1316+ pod fails on the read and unread
endpoints and on the sidebar.

#### Response fields and body validation (#1218)

- **Old pods omit the fields.** During the rollout, or after an application
  rollback, a pod before #1218 answers without `read_seq` and
  `read_seq_advanced_at`. A client must treat absent as `null`, and must expect
  consecutive answers to differ.
- **New pods can answer `null`.** Sequencing may not be activated, the message
  may not be backfilled yet, or only older releases may have written the row.
- **Exposed is not activated.** The fields announce no capability. Unread and
  `read_through` keep the legacy order whatever they hold, and no client may
  derive unread or a receipt from them before D-1 and D-8 are resolved.
- **Validation is stricter.** These bodies were accepted before and are now
  `400`: `last_read_message_id: null`, `read_cursor` without an id,
  `read_cursor: null`, a bare `null`, a repeated field and a field name in
  another letter case. Without an id, the first four used to mark the whole
  conversation read; of a repeated field, the last value won.
  Until every pod is new, the same request can get either answer, so a client
  must already send only the accepted shapes.
- **Shapes the web client has sent stay valid:** no body, `last_read_message_id`
  alone (#623), the id with `read_cursor: "message"` (#1082), and either a
  position or a mark-all with `unread_epoch` (#1316). `{}` is still a mark-all. A client outside this repository that sends a refused shape must
  be fixed before the rollout; watch the `400` rate of the endpoint during it.
  That rate says nothing about the case below.

#### Unknown body length and pods before #1218

A pod before #1218 reads the body only when `Content-Length` is positive. A
request whose length it does not know — `Transfer-Encoding: chunked` on HTTP/1.1,
or HTTP/2 without `content-length` — has its body **ignored**: the pod can mark
the whole conversation read and answer `200`. This is SEC-02; #1218 fixes it only
in the pods that run it.

- **`read_cursor` does not protect.** The marker is in the body the old pod never
  reads. The same holds for any field added later, an exposure origin included,
  and for `unread_epoch`: a pod with #1316 but before #1218 ignores that guard
  too, so the mark-all can also undo a manual mark as unread.
- **`400` monitoring does not detect it.** The failure is a `200` with a
  well-formed read state, the same answer as a mark-all the reader asked for.
- **While such pods can receive traffic**, a client that sends a position must use
  a body of known size, and the `Content-Length` must survive every hop to the
  backend. What counts is the request the pod receives, not the one the client
  sent: an ingress or proxy can re-frame it.
- **Browser code cannot set `Content-Length`.** It is a forbidden request header;
  the browser derives it from the body. Send a complete value, such as the string
  from `JSON.stringify` that the web client uses, and never a `ReadableStream`.
  That fixes only the browser's side of the path.
- **Rolling back to a release before #1218 brings SEC-02 back**, so #1218 is the
  rollback floor (production runbook, section 16g).
- **No capability for individual exposure may be announced** while a slot that can
  receive traffic, the rollback target included, runs a release before #1218.

**The ingress does not protect an old pod.** In a local test of Traefik v3.6.25,
over HTTP/1.1 and HTTP/2, a known `Content-Length` was preserved, and a body of
unknown length reached the backend as `chunked`, the case an old pod ignores. The
real path in `nchat-dev` has not been validated. That validation is a gate before
the rollout: production runbook, section 16g.

## Unread by message_seq (issue #1221, off by default)

`CHAT_MESSAGE_SEQ_UNREAD_ENABLED` changes what unread is derived from and the
order messages are listed in. It is **off by default**, proposed and not approved
(ADR-0006 §14.3.4). Off, everything else in this document holds and none of the
fields below is sent, except the capability itself, as `false`.

On, a message is unread when it is active, was sent by someone else and has
`message_seq > unread_seq`. Dates decide nothing: a message committed or
published late is unread, and is listed last. `unread_mention_count` counts the
mentions among those same messages.

| Where                                 | Field                       | Meaning                                                                                               |
| ------------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------- |
| Sidebar, top level                    | `message_seq_unread`        | Boolean, always sent. `true`: this server derives unread by sequence and takes `read_order`           |
| Sidebar rows, read and unread answers | `first_unread_seq`          | Sequence of the first unread message, exact whatever `unread_count` (capped at 100). Absent when none |
| `read_through`                        | `message_seq`               | The sequence of that read point                                                                       |
| Messages and `message.created`        | `message_seq`               | The message's place in the timeline                                                                   |
| `POST …/read` body                    | `read_order: "message_seq"` | The position was read in a timeline in sequence order                                                 |

Every sequence is a signed base-10 string, as `read_seq` is.

`read_order` qualifies `last_read_message_id` and means nothing without it; any
other value is `400`. A server
before #1221 refuses the field, so a client sends it only to one that announced
`message_seq_unread: true`, and only for a message that carried a `message_seq`.
It never sends the sequence itself. Without `read_order`, the position means what
it always did, "everything up to here by `(created_at, id)`": the frontier then
stops below the first message with a lower sequence that the reader had not
reached, so nothing is hidden, and something already read may stay unread.

`POST …/unread` moves the frontier to just below the chosen message and
increments `unread_epoch`. `read_seq` does not move. The position is written
without comparison, as in the legacy order (#1373).

**Pagination.** `next_cursor` stays opaque and now carries its order. A page
continues in the order its cursor started in, whatever the capability is by then,
so turning it on or off neither repeats nor skips a message. A server before
#1221 answers `400` to a cursor by sequence: start again from the newest page.
Messages listed by sequence all carry `message_seq`, and the others carry none; a
client keeps a loaded window in one order and replaces it when the order changes.

## Marking a conversation unread (issue #1316)

| Target             | Endpoint                                     |
| ------------------ | -------------------------------------------- |
| Channel            | `POST /api/chat/channels/{channelID}/unread` |
| Direct or group DM | `POST /api/chat/dm/{conversationID}/unread`  |

Strict JSON body:

```json
{ "message_id": "00000000-0000-4000-8000-000000000000" }
```

This is the documented exception to migration `000069`'s forward-only rule.
In one statement, using the same read authorization as `POST …/read`, the
server:

- resolves `message_id` inside the authorized conversation and visible to the caller;
- finds the immediately preceding visible message in canonical `(created_at, id)` order (or `NULL` when marking from the first message);
- sets `cursor_created_at`/`cursor_message_id` to that preceding message (or `NULL`);
- sets `last_read_at` to one microsecond below that **preceding** message, not the chosen one. Only when there is no preceding message is it one microsecond below the chosen message. A previous release, which reads only `last_read_at`, therefore also counts the preceding message as unread, if someone else sent it;
- sets the informational `last_read_message_id` to the preceding message (or `NULL`);
- increments `unread_epoch` (starting at `1` for a new row).

The position is written as is, never compared with the current one. The
consequences below are the behaviour inherited from #1316. They are recorded
here, not approved as a product decision (ADR-0006 §14.4):

- **It can move the read point forward.** Choosing a message past the cursor
  marks everything before it as read. With the cursor at message 2 of 9, unread
  from 7 leaves 3 unread, and 3 to 6 count as read without having been seen. This
  blocks production (DR-I-001).
- **It is not idempotent.** Every accepted call writes the position again,
  increments `unread_epoch` and emits `conversation.unread`, even for the same
  message. There is no idempotency key and no expected epoch.
- **A late retry is applied as a new request.** It can undo a read made after the
  original call. It also makes the server refuse reads still in flight under the
  previous epoch. If the reader has since marked an earlier message, it moves the
  cursor forward and hides unread messages. A client must not retry
  automatically, and after an unknown outcome should refetch the sidebar first.
  The web client sends each request once.

Missing conversation, unauthorized access, and a message outside it or not
visible to the caller all answer the same non-enumerating `404`. Malformed JSON,
unknown fields, or invalid UUIDs answer `400`. Success answers `200 OK` with the
`{ "data": { "unread_count", "unread_mention_count", "read_through", "unread_epoch" } }` part of the
answer to a read (`unread_count` capped at `100`; [known
limit](#web-client) for the first unread message). It carries no `read_seq`: this
write neither moves nor reads the shadow claim.

`POST …/unread` has a dedicated per-user rate limit (30 req/min per replica).
It never re-sends push notifications or sounds for old messages.

After a `200`, chat-service emits the user-scoped WebSocket event
`conversation.unread` (same routing and cross-instance remote re-authorization
as `conversation.read`):

```json
{ "type": "conversation.unread", "target_type": "dm", "target_id": "…", "recipient_user_id": "…" }
```

Receiving sessions refetch the sidebar without withdrawing notifications or
firing alerts. In the web client, marking a conversation unread suspends
automatic viewport read advancement until a new user interaction occurs
(scrolling, typing/sending, clicking the scroll navigation button, or leaving
and re-entering the conversation).

## Other sessions of the reader

A read answered `200` is announced to the reader's own sessions — other tabs
and other devices — as the user-scoped WebSocket event `conversation.read`. A
write that persisted but was answered `404` (access lost between the
statements, above) is not announced, and neither is a read refused for its older
`unread_epoch`:

```json
{ "type": "conversation.read", "target_type": "dm", "target_id": "…", "recipient_user_id": "…" }
```

It names the conversation and nothing more: no cursor and no count. A session
that receives it refetches its read state (the server stays the only source of
truth for the badge) and withdraws the notifications it is still showing for
that conversation, so a message read on one device stops calling for attention
on the others. It crosses chat-service instances on the Valkey bus like
`conversation.available`, and a remote instance re-checks that the reader can
still access the conversation before delivering it. Best-effort: a session that
misses it converges on its next refetch.

### The reader's cursor: `read_cursor.updated` (issue #1222)

Beside the two events above, a write that **changed the stored row** sends the
resulting position to the reader's own sessions, and to nobody else:

```json
{
  "type": "read_cursor.updated",
  "workspace_id": "…",
  "target_type": "channel",
  "target_id": "…",
  "recipient_user_id": "…",
  "read_cursor": {
    "unread_epoch": 3,
    "read_through": { "created_at": "2026-07-15T10:03:00.123456Z", "message_id": "…" },
    "read_seq": "1547"
  }
}
```

The envelope also has `schema_version`, `event_id`, `source_instance_id` and
`created_at`, like every event. `recipient_user_id` is the receiving user.

| Field          | Meaning                                                                                                                                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unread_epoch` | The epoch of this position                                                                                                                                                                                                |
| `read_through` | Same contract as in the HTTP answers; `null` means nothing is read. With `message_seq`, the position is that sequence ([#1221](#unread-by-message_seq-issue-1221-off-by-default)); without it, `(created_at, message_id)` |
| `read_seq`     | The cumulative claim, a base-10 string. Absent means "not said here", as in the answer to `POST …/unread`, never "none"                                                                                                   |

**When.** After the write committed, from the state read back from the database:
never the requested position, and never a write that failed or was answered
`404`. If another write landed in between, the event carries that newer state.

| Operation                                                                              | `read_cursor.updated` | Legacy event                   |
| -------------------------------------------------------------------------------------- | --------------------- | ------------------------------ |
| Read or mark-all that advances any claim                                               | Yes                   | `conversation.read`            |
| Duplicate or late read, mark-all with nothing left, empty conversation                 | No                    | `conversation.read`, as before |
| Read refused for its older `unread_epoch`                                              | No                    | None                           |
| Read stored, but answered under another epoch (no row before, or a rewind overtook it) | Yes                   | None                           |
| `POST …/unread`, repeated or not (every accepted call raises the epoch)                | Yes                   | `conversation.unread`          |

**Applying it.** Events can be repeated, late, out of order or lost. Compare
`(unread_epoch, read_through)`: the higher epoch wins even with an earlier
position, and within one epoch the later position wins. `read_seq` is compared
by itself and never moves back. Positions with and without `message_seq` are in
different orders and do not compare: refetch the sidebar. The event carries no
count, so it never changes a badge by itself, and a client never answers it with a
write. There is no replay: a missed event is repaired by the next refetch or
reconnect, and a failed publish leaves the stored state alone.

**Delivery.** All the reader's sessions in that workspace: directly on the
instance that wrote, and through the Valkey bus on the others, which check the
reader's access again before delivering. An instance where the reader has no
session drops the event without that query.

**Mixed versions.** The legacy events are unchanged. The web client applies this
one since #1223 ([how](#web-client)); an older one ignores the type and follows
the legacy event. An instance before #1222 does not relay it (it logs `dropped
invalid remote bus event`), and sessions there still get the legacy event, which
still refetches.

### Read counts hint: `read_counts.invalidated` (issue #1222, off by default)

Tells the subscribers of a conversation that its read counts may be out of date.
It carries the route and nothing else — no reader, no count, no sequence range:

```json
{
  "type": "read_counts.invalidated",
  "workspace_id": "…",
  "target_type": "channel",
  "target_id": "…"
}
```

`CHAT_READ_COUNTS_INVALIDATION_ENABLED` opens it, and it is **off by default,
with nothing consuming it yet**. It must stay off until exposures are
collected (#1364) under the workspace's policy (#1226): without a name it still tells the other person in a direct
conversation who has just read, and when. Closed, an instance neither publishes
the signal nor delivers one from another instance.

- **Source.** A commit that recorded a message as individually exposed for the
  first time (#1364), so nothing sends it while exposures are off. A policy change
  and the removal of a deleted account's exposures (#1226) are ready to send it too
  and nothing runs them. The payload never says whose exposure it was. Reading,
  marking all as read and marking as unread never do: the cumulative cursor is not
  what read counts count.
- **Coalescing.** Each instance gathers conversations and sends at most one signal
  per conversation per 2 s window, after the commits it stands for. The bound is
  **per instance**: with R instances a subscriber can get R signals per window.
- **Limits.** At most 4096 conversations wait at once; others are skipped until
  their next change. What is waiting at shutdown is dropped, and the bus half of a
  flush has 5 s and stops at the first failure.
- **Authorization.** Only subscribers get it, and each one's access is checked
  again at delivery on every instance, as for `message.acknowledgement_updated`.
- **Applying it.** Fetch the counts again; never increment. It has no version, and
  how to order the answers is D-6, still open.

## Individual exposures: `POST …/exposures` (issue #1364, off by default)

```http
POST /api/chat/channels/{channelID}/exposures
POST /api/chat/dm/{conversationID}/exposures

{ "exposure_context": "<opaque>", "message_ids": ["<uuid>", "…"] }
```

Records which messages were individually shown to the caller. It is separate from
`POST …/read`: it moves no cursor, changes no unread count and ignores
`unread_epoch`, and reading, marking all as read or marking as unread never
creates or erases an exposure. `CHAT_MESSAGE_EXPOSURE_ENABLED` opens the routes
together with `exposure_context` in the sidebar. It is **off everywhere and must
stay off** until the collection gate of
[`chat-read-exposure-1364.md`](../architecture/chat-read-exposure-1364.md), §13,
is met. On its own it collects nothing: the gate is kept in the database (E7).

| Status | When                                                                                                                                                      |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `204`  | Accepted, duplicates and ids that do not count included. No body                                                                                          |
| `400`  | Malformed body or id, unknown field, more than 8 KiB, or not 1 to 100 ids. The whole batch is refused                                                     |
| `401`  | No valid session                                                                                                                                          |
| `404`  | Capability off, collection gate closed, unknown conversation, or no access to it. The same answer for all                                                 |
| `409`  | The caller has access, but the context is missing or not the current one, the policy allows no receipts there, or they were not given notice of its scope |
| `429`  | More than 60 requests a minute per user and replica, with `Retry-After`. A budget of its own, not that of `/read`                                         |

- **Who and where** come from the session and the route. The body names neither.
- **All or nothing.** Access, session, policy and context are checked by the statement
  that writes. On `404` and `409` nothing is recorded.
- **Ids that do not count** are ignored in silence: from another conversation, unknown,
  the caller's own, system, deleted, or without `message_seq`. The answer never
  says which or how many, since that would let a caller probe ids.
- **Retries are safe.** Recording is a union, so repeating a batch changes nothing.
- **Time.** Only a direct conversation keeps when, to the minute and by the server's
  clock.

The context must be the one the sidebar gave **when the message was on screen**. A
client never attaches a newer one to an older exposure: that would undo the
protection against a revocation it did not hear about. The web client sends every
2 s, at most one request at a time per conversation, keeps what is pending in
`sessionStorage`, and after a reload or a reconnection waits for a sidebar to
confirm the context. On `404` and `409` it drops what it held under that context and
fetches the sidebar once. The full rules are in §9.3 of the document above.

**Mixed versions.** A pod that predates the route answers `404` and records nothing.

**A permanently deleted account** (#1226) is refused with its session. A request
already authorized when the deletion committed records nothing and gets `204`.

**Who may consult them.** No endpoint does yet. #1224 and #1225 start from
`storage.ReceiptCTEs`: only the author of an active user message, with access to the
conversation now and a policy that allows it, whatever their role. Readers who left
are counted and never named. The contract is §8.5 of the document above. `reader_id`
stays in the server.

`chat_message_exposure_requests_total{result}` counts requests: `recorded` (at least
one new exposure was committed), `unchanged`, `denied`, `stale`, `invalid`,
`rate_limited` or `error`. It carries no reader, conversation, message or context, and
neither do the logs.

## Web client

The server is authoritative; the client keeps a projection in between.

- **Seen, not opened.** Opening a conversation reads nothing. A row counts as
  read when the tab is visible, the window has focus, the opening position has
  settled, nothing but the reader owns the scroll — no navigation, prepend
  restoration or jump (a deep link, a quote, a pin) is carrying it — and at
  least half of the row, or half of the viewport for a row taller than it, is
  exposed in the timeline's scroll area. Only mounted rows are measured.
- **Events by their own box.** Every conversation event draws a row — one this
  build has no copy for falls back to "Evento da conversa" — and is
  read only by its own exposure, never by a neighbour's. The reader's own
  messages never move the cursor.
- **Monotonic.** The client cursor is the latest position seen. Scrolling up,
  restoring an older viewport position, a deep link into history and row reflow
  never move it back.
- **Two views of one cursor.** The timeline's scroll control counts the unread
  messages it holds past the cursor; the sidebar row counts against the
  server's base (below), so the two can differ while a timeline holds a gap. The
  timeline also adopts a later server `read_through` (read on another device)
  without writing it back; the count at opening only places the "Novas
  mensagens" boundary. **Known defect (DR-I-002), blocks production:** that count
  is capped at `100`, so with more unread messages the boundary lands on the
  hundredth from the end and the older unread ones stay above it.
- **Capability.** Progressive positions are sent only to a server that
  advertises `precise_read_cursor`, as the newest sidebar payload says — any
  refetch, a reconnect's included, can change it. It is checked again when a
  queued position is about to be sent, and a position the server no longer
  takes is dropped there. A `400` to a position already on the wire is taken as
  that downgrade: nothing is acknowledged or retried, and the sidebar is
  fetched again. Against a server without the capability, the server count
  stands and only an explicit manual action marks the whole conversation read.
- **Access.** Once a sidebar payload stops listing a conversation it listed
  before, no read write leaves for it, queued ones included, until a payload
  lists it again (#1219). What was queued is dropped for good: access coming
  back does not send it. A `404` to a write asks for one sidebar refetch, which
  tells lost access from a single message that is gone. This only saves
  requests: the server authorizes every write.
- **Downgrade and upgrade.** A sidebar payload without `precise_read_cursor`
  replaces the row's precise state wholesale: its `unread_count` becomes the
  count, and no earlier snapshot, local read or pending "mark as read" is
  carried into it — showing more unread for a while is the safe side. The
  first precise payload afterwards starts a fresh precise state. **Known gap
  (DR-I-006):** the absence of `mark_unread` is not treated this way. After a
  rollback to a pod without `unread_epoch`, an open tab whose row is at epoch 1 or
  more reads the missing field as epoch `0`, discards every answer as older, and
  its count freezes. Until the client handles it, reload the open tabs.
- **Coalesced writes.** Per conversation, writes are debounced (400 ms): the
  window is armed by the first position after a quiet spell and never pushed
  back, so a reader scrolling without pause still gets a write every window.
  At most one write is in flight; the greatest position read meanwhile is sent
  one window after it settles — at most one write per window plus a round
  trip, never one per message, however fast the network. "Mark as read" is
  tracked separately from the cursor and invents no position: the count shows
  zero until the server answers with the point it resolved. A write refused for
  good (`4xx`) is not retried; the next read writes again. A `429` is not an acknowledgement:
  the greatest position (or the "mark as read") is kept, and nothing is sent
  for the 60 s the server asked for. Then it is sent once by itself, so an idle
  reader's cursor is still saved; if that retry is refused too, only the next
  read, flush or page exit sends it — one automatic retry until a write
  succeeds, never a loop. A logout or account switch drops it.
- **Transient failures (#1220).** No response, `408` or `5xx` keeps the greatest
  position and sends it again after a jittered exponential backoff
  (1 s doubling to 30 s), at most five times by itself; reading on raises the
  position and never shortens the wait. After that it goes out on the next read
  or tab hide, or on a reconnect: the socket resubscribing or the browser's
  `online` asks for one sidebar refetch, and only its answer — with access,
  epoch and capability — releases the position, once. Any write that comes due
  before that answer waits for it and is checked again on the way out; if the
  refetch fails, the position is kept and backs off like any other. A "mark as read" that
  failed this way is not sent again: it may have landed, and later it would read
  messages that arrived since.
- **Across a reload (#1220, ADR-0006).** The greatest position not known to be
  saved is mirrored to the tab's `sessionStorage` as it changes, one record for
  the user and workspace: per conversation, the target, the message id and
  timestamp, the `unread_epoch` and the backoff — no message content, no token.
  It leaves the record when it is saved, refused for good or dropped. The next
  page takes it back only from its first sidebar answer, and only for the same
  `current_user_id` and workspace, a conversation still listed, a server with
  `precise_read_cursor`, the same `unread_epoch` and a point past the server's;
  the rest is erased. A `429` or transient window still running is waited out
  first, and a position whose retries were spent gets one attempt per load. Any
  end of the auth session erases the record, whatever page it happens on. A
  "mark as read" is never stored. It does not outlive the tab: closing it inside
  a backoff loses that position, and the messages show as unread again.
- **Identity on refresh.** The refresh token is a cookie every tab shares, so
  a refresh can hand a tab another account's access token. After a refresh,
  writes wait until a sidebar fetch confirms the same `current_user_id`; a
  different user, or no answer, is handled as a session change — pending
  positions are dropped and the sidebar loads again.
- **Confirmed read frontier.** Within one `unread_epoch`, the furthest read point
  any server answer or event confirmed never moves back, and a higher epoch replaces it
  even with an earlier point; the writer holds the same rule for its
  acknowledgements. An answer — a refetch's or a write's, normal or terminal —
  whose point is behind it was computed before that point was written,
  whatever order the requests started in: its count is ignored. An answer from
  further ahead becomes the row's base — the answer to each of this session's
  writes included, even while the reader is already further on. At
  the base's point, an answer to a request started after the base arrived is
  taken whatever it says (its count may fall after a deletion, or grow); two
  concurrent answers cannot be ordered, so the higher count stands.
- **Read cursor events (#1223).** `read_cursor.updated` moves the confirmed
  frontier and nothing else. It is applied only when `recipient_user_id` and
  `workspace_id` are the ones on screen and the sidebar already lists the
  conversation; a frame with any part it cannot read is dropped whole. While a
  refreshed token is unconfirmed no event is applied, and one refetch is asked for
  instead.
  - _Order._ A higher epoch replaces the frontier, even with an earlier point or
    `null`; within an epoch only a later point does. A repeated or late event
    changes nothing and asks for nothing. `event_id` and the envelope's
    `created_at` decide nothing. `read_seq` is kept apart as the greatest value
    stated, compared as an integer of any size; absent leaves it alone, and nothing
    is derived from it.
  - _Count._ The frontier is held beside the row's base, not in it. The badge, the
    mentions and the arrivals stay as they were until an answer at that frontier
    or past it becomes the base; an answer from behind it is ignored, as below.
    The one exception is a "mark as read" still unanswered when a newer epoch
    arrives: its optimistic zero ends, and the last server count shows again.
  - _One refetch._ The legacy event sent just before has usually started it. The
    cursor event relies on a refetch already out instead of queueing another, and
    one more follows only if that one fails or answers from before the event.
  - _Pending writes._ A newer epoch drops the conversation's queued positions,
    "mark as read", timers, retries and stored copy; within an epoch, only the
    positions the point covers. A later position is kept and sent as usual. No
    event causes a write.
  - _Open timeline._ It adopts the point like any other server point: the
    control's count follows, nothing scrolls, nothing is marked as seen. A newer
    epoch suspends automatic reading at once. Until its count arrives, a timeline
    that does not hold the point counts the unread messages it has loaded.
  - _Different orders._ A point with `message_seq` and one without are not
    compared. The row keeps what it has and refetches; the answer to a request sent
    after that is taken, whatever its timestamps say.
  - _Missed events._ Nothing is replayed: a reconnect, `online` or `pageshow`
    refetches, as before, and a late event is then behind the answer.
  - `read_counts.invalidated` is not consumed.
- **Reconciliation.** Whenever the row holds a count it could not settle — a
  refused answer, the higher of two concurrent ones, or a realtime message
  that arrived while the request that answered was out — it asks for one
  sidebar refetch, sent after it, which settles it. Refetches are coalesced,
  and the refetch's own answer asks again only if something new happened
  while it was out: no polling, no loop.
- **Page lifecycle.** When the tab is hidden, a debounced write is sent at once
  (`keepalive`). On `pagehide`, every pending write is sent as `keepalive` even
  beside one already in flight — safe because the server never moves a point
  backwards and the acknowledgement above drops whichever answer is older.
  Neither gets past a backoff: that conversation is skipped and keeps its write,
  for this page or, after a reload, the next.
  A `pagehide` with `persisted` (back/forward cache) does not end the writer;
  the matching `pageshow` refetches the sidebar. `sendBeacon` is not used: the
  endpoint needs the Authorization header.
- **Session scope.** The writer and the sidebar's read state live for one
  authenticated session: a login, logout or account switch (`onAuthChange` with
  `"session"`) disposes the writer — dropping its timers and pending writes —
  and reloads the sidebar from scratch, so nothing read, projected or pending
  under the previous identity (even the same user signing in again) reaches the
  new one; an answer to a request the previous session started is ignored. A
  refresh rotation (`"refresh"`) is the same session with a new token: the
  writer, its pending writes and the read state carry on.
- **The count is the server's.** The row shows `unread_count` plus realtime
  arrivals since, until the reader's cursor passes them or a later base
  accounts for them. Reading takes nothing off it: the browser cannot prove
  which messages a count included — a message it holds may have been deleted
  without an event reaching it, and a late commit or a deep link across a gap
  holds messages the count never saw. Reading moves the cursor; the writer
  persists it; the server's answer to that write is the next count. So the
  badge follows the server's acknowledgement of what was read, one window
  plus a round trip behind the reader (400 ms + RTT for the first read after
  a quiet spell, then a write per window while reading continues) — never the
  tail, and never lower than what is unread. Examples: 5 unread, 2 read → 5
  until the write answers 3. m1 deleted without an event, a refetch says 4, m1
  to m3 read → 4 until the write answers 2. A base of 3 (m3b, m4, m5) with m3
  read across a gap → 3.
- **Mentions.** A mention known with its position clears when a read point
  passes it. A mention without a position — restored from the local cache — is
  kept as unknown, and only a zero the server stated — its own count, or the
  reader's explicit "mark as read" — clears it; a projected zero does not.
