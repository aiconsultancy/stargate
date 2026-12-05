import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DateTime, Result, Schema } from "effect";
import {
  decodeOfficerRequest,
  officerProtocolVersion,
  officerRequestLines,
} from "./officer-stdio";
import {
  PreviewRefused,
  bundleSchema,
  decodeBundle,
  maxRequestBytes,
  previewName,
  previewNamePattern,
  readBundle,
} from "./preview-bundle";
import { publishViewerImage, readViewerImage } from "./image-viewer";
import { cloudflareStore } from "./preview-cloudflare";
import { previewStore } from "./preview-store";

const nameSchema = Schema.Struct({ name: previewName });

const decodeName = Schema.decodeUnknownResult(nameSchema, {
  onExcessProperty: "error",
});

const commandSchema = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("publish"),
    name: previewName,
    files: bundleSchema,
  }),
  Schema.Struct({ action: Schema.Literal("unpublish"), name: previewName }),
]);

const decodeCommand = Schema.decodeUnknownResult(commandSchema, {
  onExcessProperty: "error",
});

const decodeImage = Schema.decodeUnknownResult(
  Schema.Struct({ name: previewName, fileName: Schema.String }),
  { onExcessProperty: "error" },
);

const decodeBrokerError = Schema.decodeUnknownResult(
  Schema.Struct({ error: Schema.String }),
);

const toolSchema = {
  type: "object",
  properties: { name: { type: "string", pattern: previewNamePattern.source } },
  required: ["name"],
  additionalProperties: false,
};

const viewerToolSchema = {
  ...toolSchema,
  properties: { ...toolSchema.properties, fileName: { type: "string" } },
};

const tools = [
  {
    name: "image",
    description:
      "Publish one staged PNG, JPEG, GIF or WebP in a viewer with a link to its original bytes. Use only for an audience with access to the private preview origin. The link expires in seven days.",
    inputSchema: { ...viewerToolSchema, required: ["name", "fileName"] },
  },
  {
    name: "publish",
    description:
      "Publish a staged static mockup directory, or supply fileName for a staged image viewer. Reuse the name to update its URL and renew its seven-day lifetime.",
    inputSchema: viewerToolSchema,
  },
  {
    name: "unpublish",
    description: "Withdraw your live preview of this name.",
    inputSchema: toolSchema,
  },
];

async function callTool(
  socket: string,
  staging: string,
  tool: string,
  args: unknown,
) {
  const signal = AbortSignal.timeout(90_000);

  if (
    tool === "image" ||
    (tool === "publish" &&
      typeof args === "object" &&
      args !== null &&
      "fileName" in args)
  ) {
    const input = decodeImage(args);

    if (Result.isFailure(input)) {
      throw new PreviewRefused(
        "Supply a preview name and a staged image file name.",
      );
    }

    const { name, fileName } = input.success;
    const data = await readViewerImage(staging, fileName);

    return publishViewerImage(socket, name, fileName, data, signal);
  }

  const parsed = decodeName(args);

  if (Result.isFailure(parsed)) {
    throw new PreviewRefused(
      "Use a lower-case preview name with letters, digits or hyphens.",
    );
  }

  const { name } = parsed.success;

  const command =
    tool === "publish"
      ? { action: tool, name, files: await readBundle(staging, name, signal) }
      : { action: tool, name };

  const response = await fetch("http://preview.local/", {
    method: "POST",
    unix: socket,
    body: JSON.stringify(command),
    signal,
  });

  const value: unknown = await response.json();

  if (!response.ok) {
    const error = decodeBrokerError(value);
    throw new PreviewRefused(
      Result.isSuccess(error)
        ? error.success.error
        : "The preview service rejected the request.",
    );
  }

  return value;
}

async function serveMcp(socket: string, staging: string) {
  for await (const line of officerRequestLines(8192)) {
    const parsed = decodeOfficerRequest(line);

    if (Result.isFailure(parsed)) {
      console.log(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32_600, message: "Invalid request" },
        }),
      );
      continue;
    }

    const { id, method, params } = parsed.success;

    if (id === undefined) {
      continue;
    }

    const reply = { jsonrpc: "2.0", id };

    if (method === "initialize") {
      console.log(
        JSON.stringify({
          ...reply,
          result: {
            protocolVersion: officerProtocolVersion(params?.protocolVersion),
            capabilities: { tools: {} },
            serverInfo: { name: "stargate_serve", version: "1" },
          },
        }),
      );
    } else if (method === "tools/list") {
      console.log(JSON.stringify({ ...reply, result: { tools } }));
    } else if (method === "ping") {
      console.log(JSON.stringify({ ...reply, result: {} }));
    } else if (
      method === "tools/call" &&
      (params?.name === "publish" ||
        params?.name === "unpublish" ||
        params?.name === "image")
    ) {
      let text: string;
      let isError = false;

      try {
        text = JSON.stringify(
          await callTool(socket, staging, params.name, params.arguments),
        );
      } catch (error) {
        isError = true;
        text =
          error instanceof PreviewRefused
            ? error.message
            : "Could not read the staged mockup or reach the preview service. Check the staging directory and fleet service.";
      }

      console.log(
        JSON.stringify({
          ...reply,
          result: { isError, content: [{ type: "text", text }] },
        }),
      );
    } else {
      console.log(
        JSON.stringify({
          ...reply,
          error: { code: -32_601, message: "Method or tool not found" },
        }),
      );
    }
  }
}

function systemFailure(operation: string, error: unknown) {
  const code =
    error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : "unknown";

  console.error(`The preview publisher could not ${operation} (${code}).`);
}

async function serveBroker(
  root: string,
  sockets: string,
  baseUrl: string,
  owners: string[],
  cloudflareCredentials?: string,
) {
  const url = new URL(baseUrl);

  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    (url.protocol !== "https:" && url.protocol !== "http:")
  ) {
    throw new Error(
      "Use a dedicated HTTP or HTTPS origin without a path for the preview base URL.",
    );
  }

  const store = cloudflareCredentials
    ? await cloudflareStore(root, cloudflareCredentials, url.href)
    : previewStore(root, url.href);

  async function collect() {
    try {
      await store.collect(DateTime.toEpochMillis(DateTime.nowUnsafe()));
    } catch (error) {
      systemFailure("reconcile or clean up previews", error);
    }
  }

  void collect();

  for (const owner of owners) {
    const socket = join(sockets, owner, "publish.sock");
    const prior = lstatSync(socket, { throwIfNoEntry: false });

    if (prior) {
      if (!prior.isSocket()) {
        throw new Error(
          "The preview publisher path already exists and is not a socket.",
        );
      }

      unlinkSync(socket);
    }

    Bun.serve({
      unix: socket,
      maxRequestBodySize: maxRequestBytes,
      async fetch(request, server) {
        if (cloudflareCredentials) {
          server.timeout(request, 90);
        }

        if (request.method !== "POST") {
          return new Response(null, { status: 405 });
        }

        const data: unknown = await request.json().catch(() => null);
        const result = decodeCommand(data);

        if (Result.isFailure(result)) {
          return Response.json(
            { error: "Invalid preview request." },
            { status: 400 },
          );
        }

        const command = result.success;

        try {
          return Response.json(
            command.action === "publish"
              ? await store.publish(
                  owner,
                  command.name,
                  decodeBundle(command.files),
                )
              : await store.unpublish(owner, command.name),
          );
        } catch (error) {
          if (error instanceof PreviewRefused) {
            return Response.json({ error: error.message }, { status: 400 });
          }

          systemFailure("update its managed storage", error);

          return Response.json(
            { error: "Could not update the preview." },
            { status: 500 },
          );
        }
      },
    });
    chmodSync(socket, 0o660);
  }

  setInterval(() => void collect(), 15_000);
}

if (import.meta.main) {
  const [mode, first, second, base, ...argumentsAfterBase] = Bun.argv.slice(2);

  const credentials =
    mode === "broker-cloudflare" ? argumentsAfterBase.shift() : undefined;

  const owners = argumentsAfterBase;

  if (
    mode === "mcp" &&
    first &&
    second &&
    isAbsolute(first) &&
    isAbsolute(second) &&
    base === undefined
  ) {
    await serveMcp(first, second);
  } else if (
    (mode === "broker" ||
      (mode === "broker-cloudflare" &&
        credentials &&
        isAbsolute(credentials) &&
        base?.startsWith("https://"))) &&
    first &&
    second &&
    isAbsolute(first) &&
    isAbsolute(second) &&
    base?.endsWith("/") &&
    owners.length > 0 &&
    owners.every((owner) => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(owner)) &&
    new Set(owners).size === owners.length
  ) {
    await serveBroker(first, second, base, owners, credentials);
  } else {
    console.error(
      "Usage: officer-previews.ts mcp <socket> <staging> | broker <storage> <sockets> <base-url/> <captain>... | broker-cloudflare <storage> <sockets> <HTTPS-base-url/> <credentials-file> <captain>...",
    );
    process.exitCode = 2;
  }
}
