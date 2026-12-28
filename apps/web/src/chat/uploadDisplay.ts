import type { UploadProgress } from "../lib/api";
import type { AttachmentUploadItem } from "./useAttachmentUpload";

/**
 * Whole percent sent, floored so the label never reads 100% before the last
 * byte has left. `total` is always positive here: apiUpload drops any report
 * without a computable length.
 */
export function uploadPercent({ loaded, total }: UploadProgress): number {
  return Math.min(100, Math.floor((loaded / total) * 100));
}

/** What one queued file is doing, in the reader's words. */
export function uploadStateLabel(item: AttachmentUploadItem): string {
  if (item.status === "queued") return "Aguardando envio";
  if (item.status === "uploading") {
    return `Enviando arquivo…${item.progress ? ` ${uploadPercent(item.progress)}%` : ""}`;
  }
  if (item.status === "success") return "Pronto para enviar";
  return item.error ?? "";
}
