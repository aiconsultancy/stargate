import { addAbortSignal } from "node:stream";
import { buffer } from "node:stream/consumers";
import { SaxesParser } from "saxes";
import { type Entry, fromBufferPromise } from "yauzl";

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
const maxPartBytes = 8 * 1024 * 1024;
const maxOfficeBytes = 24 * 1024 * 1024;

export class OfficeDocumentLimit extends Error {}

function decodeXml(bytes: Uint8Array) {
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

/** Inspect selected XML parts in memory without extracting files to disk. */
export async function readOfficeDocument<T>(
  data: Uint8Array,
  partType: string,
  signal: AbortSignal,
  read: (
    part: string,
    readXml: (name: string) => Promise<string>,
  ) => T | Promise<T>,
) {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);

  const archive = await fromBufferPromise(bytes, {
    autoClose: false,
    strictFileNames: true,
  });

  let remaining = maxOfficeBytes;

  async function load(entry: Entry, limit: number) {
    signal.throwIfAborted();

    if (entry.uncompressedSize > limit || entry.uncompressedSize > remaining) {
      throw new OfficeDocumentLimit(
        "Office XML part exceeds the extraction limit",
      );
    }

    remaining -= entry.uncompressedSize;
    const stream = await archive.openReadStreamPromise(entry);
    const content = await buffer(addAbortSignal(signal, stream));

    if (Bun.hash.crc32(content) !== entry.crc32) {
      throw new Error("Office XML part failed its integrity check");
    }

    return decodeXml(content);
  }

  try {
    if (archive.entryCount < 3 || archive.entryCount > maxEntries) {
      return;
    }

    const entries = new Map<string, Entry>();

    for await (const entry of archive.eachEntry()) {
      signal.throwIfAborted();
      const name = entry.fileName.toLowerCase();

      if (
        entries.has(name) ||
        entry.isEncrypted() ||
        name.includes("vbaproject")
      ) {
        return;
      }

      entries.set(name, entry);
    }

    const manifest = entries.get(manifestName.toLowerCase());

    if (!manifest || manifest.uncompressedSize > maxManifestBytes) {
      return;
    }

    const part = documentPart(await load(manifest, maxManifestBytes), partType);

    if (
      !part ||
      !entries.has(part.toLowerCase()) ||
      !entries.has("_rels/.rels")
    ) {
      return;
    }

    return await read(part, (name) => {
      const entry = entries.get(name.toLowerCase());

      if (!entry) {
        throw new Error("Office XML part is missing");
      }

      return load(entry, maxPartBytes);
    });
  } finally {
    archive.close();
  }
}

/** Check the package manifest and keep the original file bytes intact. */
export async function isOfficeDocument(
  data: Uint8Array,
  partType: string,
  signal: AbortSignal,
) {
  return (
    (await readOfficeDocument(data, partType, signal, () => true)) === true
  );
}
