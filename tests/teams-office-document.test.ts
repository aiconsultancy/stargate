import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import {
  excelMime,
  isOfficeDocument,
  officeDocumentTypes,
  wordMime,
} from "../src/transports/teams/office-document";

test.each([
  ["teams-workbook.xlsx", excelMime, true],
  ["teams-workbook-utf16le.xlsx", excelMime, true],
  ["teams-workbook-utf16be.xlsx", excelMime, true],
  ["teams-document.docx", wordMime, true],
  ["teams-document.docx", excelMime, false],
  ["teams-workbook.xlsx", wordMime, false],
  ["teams-non-workbook.zip", excelMime, false],
  ["teams-macro-workbook.zip", excelMime, false],
  ["teams-xlm-workbook.zip", excelMime, false],
])("checks the Office package %s for %s", async (name, mime, valid) => {
  const data = await readFile(new URL(`./fixtures/${name}`, import.meta.url));
  const partType = officeDocumentTypes.get(mime);

  if (!partType) {
    throw new Error("Missing Office format");
  }

  const accepted = await isOfficeDocument(
    data,
    partType,
    AbortSignal.timeout(2000),
  ).catch(() => false);

  expect(accepted).toBe(valid);
});
