import { expect, test } from "@playwright/test";

import { openDocumentPreview, textLine } from "../helpers/documentPreview";

const formats = [
  {
    extension: "docx",
    contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  },
  { extension: "odt", contentType: "application/vnd.oasis.opendocument.text" },
  { extension: "rtf", contentType: "application/rtf" },
];

test.describe("Text documents read as pages (#1209)", () => {
  for (const { extension, contentType } of formats) {
    test(`${extension} is read, searched and never downloaded to be shown`, async ({
      page,
    }, testInfo) => {
      const { viewer, requests } = await openDocumentPreview(page, testInfo, {
        id: `office-${extension}`,
        filename: `ata.${extension}`,
        contentType,
        pages: [
          [textLine(0, "Ata da reuniao")],
          [textLine(0, "Pauta")],
          [textLine(18, "Próxima reunião em março")],
        ],
      });
      const pages = viewer.getByRole("region", { name: "Páginas do documento" });
      const position = viewer.getByRole("toolbar", { name: "Controles do documento" });

      // The pages follow each other in one scroll, and the counter follows them.
      await expect(viewer.getByRole("img", { name: "Página 2", exact: true })).toBeAttached();
      await expect(position).toContainText("1 de 3");
      await pages.press("End");
      await expect(viewer.getByRole("img", { name: "Página 3", exact: true })).toBeInViewport();
      await expect(position).toContainText("3 de 3");

      await page.keyboard.press("ControlOrMeta+f");
      await page.getByRole("textbox", { name: "Pesquisar no documento" }).fill("reuniao");
      await expect(viewer.getByRole("search").getByText("2 de 2")).toBeVisible();
      await expect(viewer.locator('[data-pdf-page="3"] mark')).toHaveText("reunião");
      expect(requests.original).toBe(0);
    });
  }
});
