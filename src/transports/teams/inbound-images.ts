import {
  type Attachment,
  maxAttachmentBytes,
  maxAttachmentTotalBytes,
  maxAttachments,
} from "../../chat/attachments/attachments";
import { readAttachmentResponse } from "./inbound-body";
import { serviceUrlBase } from "./service-url";

type IncomingImage = {
  readonly contentType?: string | undefined;
  readonly contentUrl?: string | undefined;
};

/** Keep only authenticated Connector attachment views below this turn's service URL. */
export function imageView(service: string, value: string): string {
  const prefix = serviceUrlBase(service) + "/v3/attachments/";

  if (
    !value.startsWith(prefix) ||
    !/^[A-Za-z0-9_.:~+=-]{1,1536}\/views\/original$/.test(
      value.slice(prefix.length),
    ) ||
    new URL(value).href !== value
  ) {
    throw new Error("Invalid Teams image attachment address");
  }

  return value;
}

/** Teams marks a pasted inline image by its content type. */
export function isIncomingImage(contentType: string | undefined) {
  return contentType?.toLowerCase().startsWith("image/") === true;
}

export function incomingImageRefs(
  service: string,
  attachments: readonly IncomingImage[] = [],
) {
  const refs: string[] = [];
  let unavailable = false;

  for (const item of attachments) {
    if (!isIncomingImage(item.contentType)) {
      continue;
    }

    try {
      refs.push(imageView(service, item.contentUrl ?? ""));
    } catch {
      unavailable = true;
    }

    if (refs.length > maxAttachments) {
      return { refs: [], unavailable: true };
    }
  }

  return { refs, unavailable };
}

export async function downloadImages(
  service: string,
  refs: readonly string[],
  signal: AbortSignal,
  fetchImage: (url: string, signal: AbortSignal) => Promise<Response>,
): Promise<Attachment[]> {
  if (refs.length > maxAttachments) {
    throw new Error("Too many Teams images");
  }

  const files: Attachment[] = [];
  let remaining = maxAttachmentTotalBytes;

  for (const ref of refs) {
    signal.throwIfAborted();
    const response = await fetchImage(imageView(service, ref), signal);

    const data = await readAttachmentResponse(
      response,
      Math.min(maxAttachmentBytes, remaining),
      signal,
    );

    const info = await new Bun.Image(data, { maxPixels: 4096 ** 2 }).metadata();

    if (
      !["jpeg", "png", "webp", "gif"].includes(info.format) ||
      info.width > 4096 ||
      info.height > 4096
    ) {
      throw new Error("Unsupported Teams image");
    }

    const mime = "image/" + info.format;

    const declaredType = response.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase();

    if (
      declaredType &&
      declaredType !== "application/octet-stream" &&
      declaredType !== "image/*" &&
      declaredType !== mime
    ) {
      throw new Error("Teams image content type mismatch");
    }

    signal.throwIfAborted();
    files.push({
      name: `screenshot-${files.length + 1}.${info.format}`,
      mime,
      data,
      source: { id: ref },
    });
    remaining -= data.byteLength;
  }

  return files;
}
