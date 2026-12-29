import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const folder = "src/redesign";
const sheets = readdirSync(folder).filter((file) => file.endsWith(".css"));

// Every message that scrolls in is an insertion below these. A :has() on one of
// them makes the browser look again, and restyle the page under it, each time.
const aroundTheMessages =
  /(?:&|:root|\bbody|#root|\.chat-app|\.chat-app__main|\.chat-msg-area|\.chat-msg-area__list)(?:\[[^\]]*\])*:has\(/g;

it("puts no :has() around the message list", () => {
  expect(sheets).toContain("phone.css");
  const found = sheets.flatMap((file) =>
    [...readFileSync(`${folder}/${file}`, "utf8").matchAll(aroundTheMessages)].map(
      ([rule]) => `${file} ${rule}`,
    ),
  );
  expect(found).toEqual([]);
});
