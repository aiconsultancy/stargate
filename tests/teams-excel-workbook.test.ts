import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { isExcelWorkbook } from "../src/transports/teams/excel-workbook";

test.each([
  ["teams-workbook.xlsx", true],
  ["teams-non-workbook.zip", false],
  ["teams-macro-workbook.zip", false],
  ["teams-xlm-workbook.zip", false],
])("checks the workbook package in %s", async (name, valid) => {
  const data = await readFile(new URL(`./fixtures/${name}`, import.meta.url));

  const accepted = await isExcelWorkbook(data, AbortSignal.timeout(2000)).catch(
    () => false,
  );

  expect(accepted).toBe(valid);
});
