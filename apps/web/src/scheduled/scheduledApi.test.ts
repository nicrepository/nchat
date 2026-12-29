import { beforeEach, expect, it, vi } from "vitest";

import { createScheduled, listScheduled, updateScheduled } from "./scheduledApi";

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("../lib/authClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/authClient")>()),
  authenticatedFetch: fetchMock,
}));

const raw = {
  id: "s1",
  body_text: "oi",
  body_format: "v3",
  priority: "standard",
  send_at: "2030-01-01T09:00:00Z",
  status: "scheduled",
};
const plain = {
  bodyText: "oi",
  bodyFormat: "v3",
  priority: "standard" as const,
  sendAt: new Date("2030-01-01T09:00:00Z"),
};
const sent = () => JSON.parse(fetchMock.mock.lastCall![1].body);
const plainBody = {
  body_text: "oi",
  body_format: "v3",
  priority: "standard",
  send_at: "2030-01-01T09:00:00Z",
};

beforeEach(() => fetchMock.mockReset().mockResolvedValue({ data: raw }));

it("sends a plain message without a field an older server would refuse", async () => {
  await createScheduled("channel", "c1", {
    ...plain,
    referencedMessageId: "",
    attachmentIds: [],
    acknowledgementRequired: false,
  });
  expect(sent()).toEqual(plainBody);
  await updateScheduled("s1", { ...plain, removeAttachmentIds: [] });
  expect(sent()).toEqual(plainBody);
});

it("sends everything the message carries, and what is taken off it", async () => {
  await createScheduled("dm", "d1", {
    ...plain,
    parentMessageId: "p",
    referencedMessageId: "r",
    attachmentIds: ["f"],
    acknowledgementRequired: true,
    persistentNotifications: true,
  });
  expect(sent()).toEqual({
    ...plainBody,
    parent_message_id: "p",
    referenced_message_id: "r",
    attachment_ids: ["f"],
    acknowledgement_required: true,
    persistent_notifications: true,
  });
  await updateScheduled("s1", { ...plain, removeReference: true, removeAttachmentIds: ["f"] });
  expect(sent()).toEqual({ ...plainBody, remove_reference: true, remove_attachment_ids: ["f"] });
});

it("reads what each message carries, the gone message included", async () => {
  fetchMock.mockResolvedValue({
    data: {
      scheduled_messages: [
        raw,
        {
          ...raw,
          attachment_ids: ["f", "gone"],
          attachments: [{ id: "f", filename: "a.png", content_type: "image/png", size: 3 }],
          parent: { available: false },
          acknowledgement_required: true,
        },
      ],
    },
  });
  const [first, second] = await listScheduled("channel", "c1");
  expect(first.attachments).toBeUndefined();
  expect(first.parent).toBeUndefined();
  expect(second.attachments).toHaveLength(1);
  expect(second).toMatchObject({
    attachmentIds: ["f", "gone"],
    parent: { available: false },
    acknowledgementRequired: true,
  });
});
