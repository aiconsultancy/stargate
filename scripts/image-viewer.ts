import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { extname, join } from "node:path";
import { Schema } from "effect";
import { PreviewRefused, previewNamePattern } from "./preview-bundle";

const sizeLimit = 10 * 1024 * 1024;
const imageName = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,169}\.(png|jpe?g|gif|webp)$/iu;

const decodeReceipt = Schema.decodeUnknownSync(
  Schema.Struct({ url: Schema.String, expiresAt: Schema.String }),
);

function escapeText(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function validateViewerImageName(name: string) {
  if (!imageName.test(name)) {
    throw new PreviewRefused("Use a plain PNG, JPEG, GIF or WebP file name.");
  }
}

export async function readViewerImage(staging: string, name: string) {
  validateViewerImageName(name);

  const file = await open(
    join(staging, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );

  try {
    const before = await file.stat();

    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      before.size === 0 ||
      before.size > sizeLimit
    ) {
      throw new PreviewRefused(
        "Stage one regular image under 10 MiB without links.",
      );
    }

    const data = Buffer.alloc(before.size + 1);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    const after = await file.stat();

    if (
      bytesRead !== before.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    ) {
      throw new PreviewRefused(
        "The image changed while it was read. Try again after it is ready.",
      );
    }

    return data.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

export async function publishViewerImage(
  socket: string,
  name: string,
  fileName: string,
  data: Uint8Array,
  signal: AbortSignal,
) {
  if (
    !previewNamePattern.test(name) ||
    !imageName.test(fileName) ||
    data.byteLength < 1 ||
    data.byteLength > sizeLimit
  ) {
    throw new PreviewRefused(
      "Choose a valid preview name and a PNG, JPEG, GIF or WebP under 10 MiB.",
    );
  }

  const extension = extname(fileName).toLowerCase();
  const expected = extension === ".jpg" ? "jpeg" : extension.slice(1);

  const image = await new Bun.Image(data, { maxPixels: 64_000_000 })
    .metadata()
    .catch(() => {});

  if (image?.format !== expected || image.width * image.height > 64_000_000) {
    throw new PreviewRefused(
      "The image format does not match its extension, or it is too large to display.",
    );
  }

  const asset = `original${extension}`;
  const title = escapeText(fileName);

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Image viewer</title>
<style>
:root { color-scheme: light; font-family: system-ui, sans-serif; color: #17212d; background: #f2f4f6; }
* { box-sizing: border-box; }
body { margin: 0; }
header { background: #fff; border-bottom: 1px solid #d5dce2; }
.toolbar { max-width: 100rem; margin-inline: auto; padding: 1rem clamp(1rem, 3vw, 2.5rem); display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .75rem 1.5rem; }
.heading { min-width: 0; }
h1 { margin: 0; font-size: clamp(1.05rem, 2vw, 1.35rem); line-height: 1.3; overflow-wrap: anywhere; }
.dimensions { margin: .25rem 0 0; color: #526170; font-size: .875rem; font-variant-numeric: tabular-nums; }
.actions { display: flex; flex-wrap: wrap; gap: .35rem; }
.actions a { display: inline-flex; min-height: 44px; align-items: center; padding: 0 .75rem; color: #154e85; text-decoration-thickness: .075em; text-underline-offset: .2em; }
.actions a:hover { background: #e8f0f8; }
a:focus-visible { outline: 2px solid #154e85; outline-offset: 3px; }
main { padding: clamp(1rem, 3vw, 2.5rem); }
figure { margin: 0 auto; width: fit-content; max-width: 100%; }
img { display: block; max-width: 100%; max-height: calc(100dvh - 9rem); width: auto; height: auto; object-fit: contain; background: #fff; border: 1px solid #d5dce2; }
</style>
</head>
<body>
<header><div class="toolbar">
<div class="heading"><h1>${title}</h1><p class="dimensions">${image.width} × ${image.height} px</p></div>
<nav class="actions" aria-label="Original image"><a href="${asset}">Open original</a></nav>
</div></header>
<main><figure><img src="${asset}" width="${image.width}" height="${image.height}" alt="${title}"></figure></main>
</body>
</html>`;

  const page = Buffer.from(html);

  if (page.length + data.byteLength > sizeLimit) {
    throw new PreviewRefused(
      "The original and its viewer together exceed the 10 MiB preview limit.",
    );
  }

  const response = await fetch("http://preview.local/", {
    method: "POST",
    unix: socket,
    signal,
    body: JSON.stringify({
      action: "publish",
      name,
      files: [
        { path: "index.html", base64: page.toString("base64") },
        { path: asset, base64: Buffer.from(data).toString("base64") },
      ],
    }),
  });

  if (!response.ok) {
    await response.body?.cancel();
    throw new PreviewRefused(
      "The preview service did not publish the image. Check the preview name and your publishing access.",
    );
  }

  const receipt = decodeReceipt(await response.json());

  return { ...receipt, width: image.width, height: image.height, fileName };
}
