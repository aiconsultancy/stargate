import { addAbortSignal } from "node:stream";
import { buffer } from "node:stream/consumers";
import { SaxesParser } from "saxes";
import { fromBufferPromise } from "yauzl";

const manifestName = "[Content_Types].xml";

const contentTypesNamespace =
  "http://schemas.openxmlformats.org/package/2006/content-types";

export const excelMime =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export const wordMime =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export const officeDocumentTypes: ReadonlyMap<string, string> = new Map([
  [excelMime, `${excelMime}.main+xml`],
  [wordMime, `${wordMime}.main+xml`],
]);

const maxEntries = 1024;
const maxManifestBytes = 256 * 1024;

function decodeManifest(bytes: Uint8Array) {
  const [first, second] = bytes;

  // Recognise a UTF-16 byte-order mark or an encoded opening angle bracket.
  if ((first === 0xff && second === 0xfe) || (first === 0x3c && second === 0)) {
    return new TextDecoder("utf-16le", { fatal: true }).decode(bytes);
  }

  if ((first === 0xfe && second === 0xff) || (first === 0 && second === 0x3c)) {
    return new TextDecoder("utf-16be", { fatal: true }).decode(bytes);
  }

  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function documentPart(manifest: string, partType: string) {
  const parser = new SaxesParser({ xmlns: true });
  let part: string | undefined;

  parser.on("doctype", () => {
    throw new Error("Unexpected document type in Office manifest");
  });

  parser.on("opentag", ({ uri, local, attributes }) => {
    if (uri !== contentTypesNamespace) {
      return;
    }

    const type = attributes["ContentType"]?.value ?? "";

    if (/macroenabled|macrosheet|vbaproject/i.test(type)) {
      throw new Error("Office macros are unsupported");
    }

    if (local === "Override" && type === partType) {
      const path = attributes["PartName"]?.value;

      if (part || !path?.startsWith("/")) {
        throw new Error("Invalid Office document part name");
      }

      part = path.slice(1);
    }
  });

  parser.write(manifest).close();

  return part;
}

/** Check the package manifest and keep the original file bytes intact. */
export async function isOfficeDocument(
  data: Uint8Array,
  partType: string,
  signal: AbortSignal,
) {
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
        const manifest = await buffer(addAbortSignal(signal, stream));
        part = documentPart(decodeManifest(manifest), partType);
      }
    }

    return Boolean(
      part && names.has(part.toLowerCase()) && names.has("_rels/.rels"),
    );
  } finally {
    archive.close();
  }
}
