import type { Editor } from "@tiptap/core";

// message_service.go measures the serialized body in Unicode code points.
export const MAX_BODY_RUNES = 40_000;
export const MAX_LIST_DEPTH = 6;
// Even the shortest list item takes a marker and a line break.
const MAX_ITEMS = Math.ceil(MAX_BODY_RUNES / 3);
const MAX_CLIPBOARD_HTML = 512 * 1024;

type Fragment = Editor["state"]["doc"]["content"];

function listDepth(content: Fragment): number {
  let depth = 0;
  content.forEach((node) => {
    if (node.isTextblock) return;
    const level = node.type.name === "listItem" ? 1 : 0;
    depth = Math.max(depth, level + listDepth(node.content));
  });
  return depth;
}

export function canIndent(editor: Editor): boolean {
  const { $from, $to } = editor.state.selection;
  const range = $from.blockRange($to, (node) => node.firstChild?.type.name === "listItem");
  if (!range || range.startIndex === 0) return false;
  const depth = Math.ceil(range.depth / 2);
  for (let index = range.startIndex; index < range.endIndex; index++) {
    if (depth + listDepth(range.parent.child(index).content) >= MAX_LIST_DEPTH) return false;
  }
  return true;
}

export function pasteTooLarge(data: DataTransfer | null) {
  if (!data || data.files?.length) return false;
  const plain = data.getData("text/plain");
  return (
    data.getData("text/html").length > MAX_CLIPBOARD_HTML ||
    plain.length > MAX_BODY_RUNES * 2 ||
    Array.from(plain).length > MAX_BODY_RUNES
  );
}

export function fitsComposer(content: Fragment, parentDepth: number) {
  let items = 0;
  content.descendants((node) => {
    if (node.type.name === "listItem") items++;
    return !node.isTextblock;
  });
  return items <= MAX_ITEMS && listDepth(content) + parentDepth <= MAX_LIST_DEPTH;
}
