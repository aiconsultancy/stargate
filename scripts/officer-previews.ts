import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DateTime, Result, Schema } from "effect";
import { serveOfficerTools } from "./officer-stdio";
import {
  PreviewRefused,
  bundleSchema,
  decodeBundle,
  maxRequestBytes,
  previewName,
  previewNamePattern,
  readBundle,
} from "./preview-bundle";
import {
  publishViewerImage,
  readViewerImage,
  validateViewerImageName,
} from "./image-viewer";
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

function previewInput(
  tool: string,
  args: unknown,
): { name: string; fileName?: string } {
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

    validateViewerImageName(input.success.fileName);

    return input.success;
  }

  const parsed = decodeName(args);

  if (Result.isFailure(parsed)) {
    throw new PreviewRefused(
      "Use a lower-case preview name with letters, digits or hyphens.",
    );
  }

  return parsed.success;
}

async function callTool(
  socket: string,
  staging: string,
  tool: string,
  { name, fileName }: ReturnType<typeof previewInput>,
) {
  const signal = AbortSignal.timeout(90_000);

  if (fileName !== undefined) {
    const data = await readViewerImage(staging, fileName);

    return publishViewerImage(socket, name, fileName, data, signal);
  }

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
  await serveOfficerTools("stargate_serve", tools, {
    prepare(tool, args) {
      try {
        const input = previewInput(tool, args);

        return {
          key: input.name,
          async run() {
            try {
              return {
                isError: false,
                text: JSON.stringify(
                  await callTool(socket, staging, tool, input),
                ),
              };
            } catch (error) {
              return {
                isError: true,
                text:
                  error instanceof PreviewRefused
                    ? error.message
                    : "Could not read the staged mockup or reach the preview service. Check the staging directory and fleet service.",
              };
            }
          },
        };
      } catch (error) {
        if (error instanceof PreviewRefused) {
          return { isError: true, text: error.message };
        }

        throw error;
      }
    },
  });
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
