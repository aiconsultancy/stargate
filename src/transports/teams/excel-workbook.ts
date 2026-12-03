import { addAbortSignal } from "node:stream";
import { text } from "node:stream/consumers";
import { SaxesParser } from "saxes";
import { fromBufferPromise } from "yauzl";

const manifestName = "[Content_Types].xml";

const contentTypesNamespace =
  "http://schemas.openxmlformats.org/package/2006/content-types";

const workbookContentType =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";

const maxEntries = 1024;
const maxManifestBytes = 256 * 1024;

function workbookPart(manifest: string) {
  const parser = new SaxesParser({ xmlns: true });
  let part: string | undefined;

  parser.on("doctype", () => {
    throw new Error("Unexpected document type in Excel manifest");
  });

  parser.on("opentag", ({ uri, local, attributes }) => {
    if (uri !== contentTypesNamespace) {
      return;
    }

    const type = attributes["ContentType"]?.value ?? "";

    if (/macroenabled|macrosheet|vbaproject/i.test(type)) {
      throw new Error("Excel macros are unsupported");
    }

    if (local === "Override" && type === workbookContentType) {
      const path = attributes["PartName"]?.value;

      if (part || !path?.startsWith("/")) {
        throw new Error("Invalid Excel workbook part name");
      }

      part = path.slice(1);
    }
  });

  parser.write(manifest).close();

  return part;
}

/** Check the package without expanding workbook data or changing the bytes. */
export async function isExcelWorkbook(data: Uint8Array, signal: AbortSignal) {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const archive = await fromBufferPromise(bytes, { strictFileNames: true });

  try {
    if (archive.entryCount < 3 || archive.entryCount > maxEntries) {
      return false;
    }

    const names = new Set<string>();
    let part: string | undefined;

    for await (const entry of archive.eachEntry()) {
      signal.throwIfAborted();
      const name = entry.fileName.toLowerCase();

      if (
        names.has(name) ||
        entry.isEncrypted() ||
        name.includes("vbaproject")
      ) {
        return false;
      }

      names.add(name);

      if (entry.fileName === manifestName) {
        if (entry.uncompressedSize > maxManifestBytes) {
          return false;
        }

        const stream = await archive.openReadStreamPromise(entry);
        part = workbookPart(await text(addAbortSignal(signal, stream)));
      }
    }

    return Boolean(
      part && names.has(part.toLowerCase()) && names.has("_rels/.rels"),
    );
  } finally {
    archive.close();
  }
}
