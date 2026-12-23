/**
 * The newest What's New edition this build carries (issue #1362).
 *
 * Kept apart from the edition's content and media so the shell can decide
 * whether to claim it without loading either. editions.test.ts holds it equal
 * to LATEST_EDITION.seq: bump both together, one per release that announces
 * something.
 */
export const LATEST_WHATS_NEW_SEQ = 1;
