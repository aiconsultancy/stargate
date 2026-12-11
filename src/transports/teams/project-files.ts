import { Result, Schema } from "effect";
import type { TeamsConfig } from "../../config";
import type { TeamsActivity } from "./activity";
import {
  ManagedIdentityTokenProvider,
  type TokenProvider,
  untilAborted,
} from "./connector";
import { readAttachmentResponse } from "./inbound-body";

export type ProjectFilesConfig = NonNullable<
  NonNullable<TeamsConfig["projectChatAccess"]>["routes"][number]["teamsFiles"]
>;

const graph = "https://graph.microsoft.com";
const maxBytes = 4 * 1024 * 1024;
const maxText = 24_000;

export class ProjectFileOutsideLibrary extends Error {
  public constructor() {
    super("File is outside the approved project library");
  }
}

const chatMessage = Schema.Struct({
  id: Schema.String,
  chatId: Schema.String,
  lastEditedDateTime: Schema.optional(Schema.NullOr(Schema.String)),
  deletedDateTime: Schema.optional(Schema.NullOr(Schema.String)),
  from: Schema.Struct({ user: Schema.Struct({ id: Schema.String }) }),
  attachments: Schema.Array(
    Schema.Struct({
      contentType: Schema.String,
      contentUrl: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});

const driveItem = Schema.Struct({
  name: Schema.String,
  webUrl: Schema.String,
  parentReference: Schema.Struct({ driveId: Schema.String }),
  "@microsoft.graph.downloadUrl": Schema.String,
  size: Schema.Number,
  file: Schema.Struct({ mimeType: Schema.String }),
});

function filePath(library: URL, reference: string) {
  const url = URL.parse(reference);

  if (!url || url.origin !== library.origin || url.username || url.password) {
    return;
  }

  const libraryPath = library.pathname.replace(/\/$/, "");
  const serverPath = url.pathname.replace(/^\/:\w:\/r\//, "/");
  const root = decodeURIComponent(libraryPath);
  const decoded = decodeURIComponent(serverPath);

  if (!decoded.startsWith(`${root}/`)) {
    return;
  }

  const parts = decoded.slice(root.length + 1).split("/");

  if (
    parts.some(
      (part) =>
        !part || part === "." || part === ".." || /[\p{Cc}\\:]/u.test(part),
    )
  ) {
    return;
  }

  return parts.map((part) => encodeURIComponent(part)).join("/");
}

async function pdfText(data: Uint8Array, signal: AbortSignal) {
  if (Buffer.from(data.subarray(0, 5)).toString() !== "%PDF-") {
    throw new Error("Invalid project PDF");
  }

  signal.throwIfAborted();

  const process = Bun.spawn(["pdftotext", "-f", "1", "-l", "32", "-", "-"], {
    stdin: new Blob([Uint8Array.from(data)]),
    stdout: "pipe",
    stderr: "ignore",
    signal,
  });

  try {
    const output = await readAttachmentResponse(
      new Response(process.stdout),
      maxText * 4,
      signal,
    );

    if ((await process.exited) !== 0) {
      throw new Error("Invalid project PDF");
    }

    return new TextDecoder("utf-8", { fatal: true }).decode(output);
  } finally {
    if (process.exitCode === null) {
      process.kill("SIGKILL");
    }
  }
}

export class TeamsProjectFiles {
  private readonly library: URL;
  private readonly token: TokenProvider;

  public constructor(
    private readonly config: ProjectFilesConfig,
    token?: TokenProvider,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.library = new URL(config.libraryUrl);
    this.token =
      token ??
      new ManagedIdentityTokenProvider({
        clientId: config.graphClientId,
        resource: graph,
      });
  }

  public async read(
    activity: TeamsActivity,
    actorId: string,
    signal: AbortSignal,
  ) {
    const { conversation, id } = activity;
    const token = await untilAborted(this.token.getToken(), signal);
    const headers = { authorization: `Bearer ${token}` };

    const message = await this.fetcher(
      `${graph}/v1.0/chats/${encodeURIComponent(conversation.id)}/messages/${encodeURIComponent(id)}`,
      {
        signal,
        headers,
        redirect: "error",
      },
    );

    const raw = await readAttachmentResponse(message, 256 * 1024, signal);

    const decoded = Schema.decodeUnknownResult(chatMessage)(
      JSON.parse(new TextDecoder().decode(raw)),
    );

    if (Result.isFailure(decoded)) {
      throw new Error("Could not verify the original project chat message");
    }

    const source = decoded.success;

    if (
      source.chatId !== conversation.id ||
      source.id !== id ||
      source.from.user.id.toLowerCase() !== actorId ||
      source.lastEditedDateTime ||
      source.deletedDateTime
    ) {
      throw new Error("Could not verify the original project chat message");
    }

    const attachments = source.attachments.filter(
      (item) => item.contentType === "reference",
    );

    if (attachments.length > 3) {
      throw new Error("Too many project files");
    }

    const files: { name: string; text: string }[] = [];
    let used = 0;

    for (const attachment of attachments) {
      const path =
        attachment.contentUrl && filePath(this.library, attachment.contentUrl);

      if (!path) {
        throw new ProjectFileOutsideLibrary();
      }

      const response = await this.fetcher(
        `${graph}/v1.0/drives/${encodeURIComponent(this.config.driveId)}/root:/${path}?$select=name,size,file,webUrl,parentReference,@microsoft.graph.downloadUrl`,
        {
          headers,
          signal,
          redirect: "error",
        },
      );

      const info = await readAttachmentResponse(response, 32 * 1024, signal);

      const item = Schema.decodeUnknownResult(driveItem)(
        JSON.parse(new TextDecoder().decode(info)),
      );

      if (
        Result.isFailure(item) ||
        item.success.size <= 0 ||
        item.success.size > maxBytes
      ) {
        throw new Error("Project file is unavailable or too large");
      }

      const file = item.success;

      if (
        file.parentReference.driveId !== this.config.driveId ||
        filePath(this.library, file.webUrl) !== path
      ) {
        throw new Error("Graph item is outside the configured project library");
      }

      const download = URL.parse(file["@microsoft.graph.downloadUrl"]);

      if (
        download?.protocol !== "https:" ||
        download.port ||
        download.username ||
        download.password ||
        (download.origin !== this.library.origin &&
          !/^[a-z0-9-]+\.files\.1drv\.com$/.test(download.hostname))
      ) {
        throw new Error("Unexpected project file download URL");
      }

      const mime = file.file.mimeType;

      if (
        mime !== "application/pdf" &&
        ![
          "text/plain",
          "text/markdown",
          "text/csv",
          "application/json",
        ].includes(mime)
      ) {
        throw new Error("Project file type is unsupported");
      }

      const bytes = await readAttachmentResponse(
        await this.fetcher(download, { signal, redirect: "error" }),
        maxBytes,
        signal,
      );

      const text =
        mime === "application/pdf"
          ? await pdfText(bytes, signal)
          : new TextDecoder("utf-8", { fatal: true }).decode(bytes);

      const content = text.trim();
      used += content.length;

      if (!content || used > maxText || content.includes("\0")) {
        throw new Error("Project file text is unavailable or too large");
      }

      files.push({ name: file.name.slice(0, 200), text: content });
    }

    return files;
  }
}
