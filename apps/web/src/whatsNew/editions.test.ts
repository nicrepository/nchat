import { describe, expect, it } from "vitest";

import { LATEST_EDITION } from "./editions";
import { LATEST_WHATS_NEW_SEQ } from "./whatsNewEdition";

describe("What's New catalog (issue #1362)", () => {
  it("claims the edition it shows", () => {
    expect(LATEST_WHATS_NEW_SEQ).toBe(LATEST_EDITION.seq);
  });

  it("keeps an edition short and every picture described", () => {
    expect(LATEST_EDITION.items.length).toBeGreaterThan(0);
    expect(LATEST_EDITION.items.length).toBeLessThanOrEqual(5);
    for (const item of LATEST_EDITION.items) {
      expect(item.title.trim()).not.toBe("");
      expect(item.body.trim()).not.toBe("");
      if (!item.media) continue;
      expect(item.media.alt.trim()).not.toBe("");
      if (item.media.kind === "video") {
        expect(item.media.poster).toBeTruthy();
        expect(item.media.sources.length).toBeGreaterThan(0);
      }
    }
  });
});
