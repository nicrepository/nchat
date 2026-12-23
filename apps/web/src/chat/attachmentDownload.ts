/**
 * Saving an attachment's bytes to the viewer's disk (RF-32; voice messages,
 * issue #740).
 *
 * Bytes come only from file-service's authenticated routes, whose Authorization
 * header no anchor can send: the original content, or — for audio — the same
 * attachment re-encoded as MP3 (issue #1360), so a voice message recorded as
 * WebM, OGG or MP4 saves as a file any player opens. file-service re-checks the
 * caller's access to the conversation and the malware-scan verdict on every
 * request, so this module decides nothing about permission — it only turns an
 * already-authorised response into a file the browser saves.
 *
 * The object URL exists for the length of the click that created it and is
 * revoked in the same task: nothing produced here can be shared, bookmarked or
 * replayed, and no storage key, bucket path or signed URL is ever seen by this
 * layer at all.
 */

import { useState } from "react";

import { ApiRequestError } from "../lib/api";
import { isAudioAttachment } from "./attachmentAudioRules";
import type { ChannelAttachment } from "./chatTypes";
import { fetchAttachmentContent, fetchAttachmentMP3 } from "./filesApi";

/**
 * The document converter's input ceiling (converter.MaxAudioInputBytes in
 * file-service): larger audio is saved as stored.
 */
export const MAX_MP3_DOWNLOAD_BYTES = 50 * 1024 * 1024;

/** Whether Baixar saves this attachment as MP3 rather than as stored. */
export function downloadsAsMP3(attachment: ChannelAttachment): boolean {
  return (
    isAudioAttachment(attachment) &&
    attachment.size > 0 &&
    attachment.size <= MAX_MP3_DOWNLOAD_BYTES
  );
}

/**
 * The name Baixar saves under: the stored name, with the extension replaced by
 * .mp3 when the bytes are MP3 — the same rule file-service applies to its own
 * Content-Disposition (withMP3Extension).
 */
export function attachmentDownloadFilename(attachment: ChannelAttachment): string {
  if (!downloadsAsMP3(attachment)) return storedFilename(attachment);
  const dot = attachment.filename.lastIndexOf(".");
  const base = dot >= 0 ? attachment.filename.slice(0, dot) : attachment.filename;
  return `${base || "audio"}.mp3`;
}

function storedFilename(attachment: ChannelAttachment): string {
  return attachment.filename || "arquivo";
}

/**
 * Fetches one approved attachment and hands it to the browser as a download.
 *
 * Audio is fetched as MP3. The conversion is serialised and size-bounded on
 * the server, so a busy or failed one falls back to the original — the person
 * still gets the file. A refusal of access does not: the original would be
 * refused for the same reason.
 *
 * Rejects on any other failure — the caller decides what to say about it,
 * since a server message may carry detail that does not belong in the UI.
 */
export async function saveAttachmentToDisk(attachment: ChannelAttachment): Promise<void> {
  if (!downloadsAsMP3(attachment)) {
    saveBlob(await fetchAttachmentContent(attachment.id), storedFilename(attachment));
    return;
  }
  let mp3: Blob;
  try {
    mp3 = await fetchAttachmentMP3(attachment.id);
  } catch (error) {
    if (refusesAccess(error)) throw error;
    saveBlob(await fetchAttachmentContent(attachment.id), storedFilename(attachment));
    return;
  }
  saveBlob(mp3, attachmentDownloadFilename(attachment));
}

function refusesAccess(error: unknown): boolean {
  return error instanceof ApiRequestError && [401, 403, 404].includes(error.status);
}

function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    // An attribute value React never renders as markup and the browser never
    // resolves as a path.
    anchor.download = filename;
    anchor.click();
  } finally {
    URL.revokeObjectURL(url);
  }
}

export type AttachmentDownloadState = "idle" | "loading" | "failed";

/**
 * One attachment's Baixar, with the state every surface that offers it shows:
 * busy while the bytes travel, a failure afterwards. Shared by the message card
 * and the details panel's recent files (issue #897), so both save the same
 * name through the same route and neither can start a second download while
 * one is running.
 *
 * Offer it only for a clean attachment; file-service refuses anything else
 * regardless, and a refusal lands here as "failed".
 */
export function useAttachmentDownload(attachment: ChannelAttachment): {
  state: AttachmentDownloadState;
  download: () => Promise<void>;
} {
  const [state, setState] = useState<AttachmentDownloadState>("idle");

  const download = async () => {
    if (state === "loading") return;
    setState("loading");
    try {
      await saveAttachmentToDisk(attachment);
      setState("idle");
    } catch {
      // No server text is surfaced: it may carry detail that does not belong
      // in the UI, and every failure means the same thing here.
      setState("failed");
    }
  };

  return { state, download };
}
