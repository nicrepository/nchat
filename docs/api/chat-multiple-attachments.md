# Multiple attachments in one chat message

Issue: not linked (local provisional branch uses issue `0`).

Channels, direct messages, and group conversations accept an ordered
`attachment_ids` array. Each file is uploaded independently to file-service,
but chat-service validates and associates the complete array in the same SQL
statement that creates the message. A rejected candidate therefore creates no
partial message.

`GET /api/chat/sidebar` publishes the effective message limits in `workspace`:

| Field                          |     Default | Meaning                                       |
| ------------------------------ | ----------: | --------------------------------------------- |
| `max_message_attachments`      |        `10` | Maximum ordered attachment IDs in one message |
| `max_message_attachment_bytes` | `536870912` | Maximum sum of plaintext `size_bytes`         |

Both values are server-authoritative. A client that does not receive the new
fields must limit itself to one attachment during a rolling deployment.

Uploads from the composer include multipart field `purpose=message_draft`.
file-service assigns `draft_expires_at`; the client may cancel an unpublished
draft with `DELETE /api/files/attachments/{attachmentID}`. Only its uploader
can cancel it, associated attachments cannot be cancelled, and all denied
outcomes use the same non-enumerating response. A bounded worker expires stale
drafts and queues their objects for durable cleanup.

Until its message is sent, an attachment belongs to its uploader alone: nobody
else can read its metadata, content or previews (`404`), and the destination's
attachment list leaves it out. Sending the message clears `draft_expires_at`,
and from then on the destination's own access rules apply.

For idempotency, zero or one attachment retains the `create.v1` request
fingerprint. Ordered batches use `create.v2`; changing either the caption or
the attachment order requires a new `Idempotency-Key`.

## Files on a scheduled message

A scheduled message (`POST …/scheduled-messages`) takes the same
`attachment_ids`, under the same rules and limits. Its files are drafts until it
is sent: `draft_expires_at` is moved to 30 days past the scheduled time in the
statement that creates or reschedules it. Cancelling it, or taking a file off
with `remove_attachment_ids`, expires those drafts at once. The send authorizes
every file again; one that is gone leaves the message `failed` with
`failure_reason: "attachment"`, listed in `attachment_ids` and absent from
`attachments`.
