import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { extname, join } from "node:path";
import { DateTime, Result, Schema } from "effect";
import { PreviewRefused } from "./preview-bundle";
import { previewStore } from "./preview-store";

const credentialsSchema = Schema.Struct({
  accountId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)),
  worker: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/)),
  apiToken: Schema.NonEmptyString,
  accessAudience: Schema.NonEmptyString,
  accessTeam: Schema.String.check(
    Schema.isPattern(/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/),
  ),
});

const assetSession = Schema.Struct({
  jwt: Schema.NonEmptyString,
  buckets: Schema.optional(Schema.Array(Schema.Array(Schema.String))),
});

const assetUpload = Schema.Struct({ jwt: Schema.optional(Schema.String) });

const envelope = Schema.Struct({
  success: Schema.Literal(true),
  result: Schema.Unknown,
});

interface Asset {
  hash: string;
  size: number;
  contentType: string;
  read: () => Buffer;
}

function asset(path: string, read: () => Buffer): Asset {
  const contentType = Bun.file(path).type || "application/octet-stream";
  const data = read();

  const hash = createHash("sha256")
    .update(extname(path) + "\0")
    .update(data)
    .digest("hex")
    .slice(0, 32);

  return { hash, size: data.length, contentType, read };
}

const assetLimit = 20_000;

function snapshot(store: ReturnType<typeof previewStore>, now: number) {
  const expirations: Record<string, number> = {};
  const assets = new Map<string, Asset>();

  function walk(directory: string, prefix: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const route = `${prefix}/${entry.name}`;

      if (entry.isDirectory()) {
        walk(path, route);
      } else if (entry.isFile()) {
        assets.set(
          route,
          asset(path, () => readFileSync(path)),
        );
      }

      if (assets.size >= assetLimit) {
        throw new PreviewRefused(
          "The Workers asset limit has been reached. Withdraw a preview and try again.",
        );
      }
    }
  }

  for (const { owner, name, directory, expires } of store.active(now)) {
    const key = `${owner}/${name}`;

    expirations[key] = expires;
    walk(directory, `/p/${key}`);
  }

  assets.set(
    "/_stargate_previews.json",
    asset("metadata.json", () => Buffer.from(JSON.stringify(expirations))),
  );

  return assets;
}

export async function cloudflareStore(
  root: string,
  credentialPath: string,
  baseUrl: string,
) {
  const credential = Schema.decodeUnknownResult(
    Schema.fromJsonString(credentialsSchema),
    { onExcessProperty: "error" },
  )(readFileSync(credentialPath, "utf8"));

  if (Result.isFailure(credential)) {
    throw new Error(
      "Provide a valid private Cloudflare Workers credentials file.",
    );
  }

  const { accountId, worker, apiToken, accessAudience, accessTeam } =
    credential.success;

  const compiled = await Bun.build({
    entrypoints: [join(import.meta.dir, "preview-cloudflare-worker.ts")],
    target: "browser",
    minify: true,
  });

  const module = compiled.outputs[0];

  if (!compiled.success || !module) {
    throw new Error("Could not build the Cloudflare preview Worker.");
  }

  const workerCode = await module.arrayBuffer();

  const storage = join(root, "cloudflare");
  const store = previewStore(storage, baseUrl);
  const pending = join(storage, "deployment-pending");

  // A broker restart can carry new Worker code or Access settings.
  writeFileSync(pending, "");

  const api = `https://api.cloudflare.com/client/v4/accounts/${accountId}`;
  const script = `/workers/scripts/${worker}`;
  let publishing = false;

  async function send(
    path: string,
    method: "POST" | "PUT",
    body: FormData | string,
    signal: AbortSignal,
    token = apiToken,
  ) {
    const headers = new Headers({ Authorization: `Bearer ${token}` });

    if (typeof body === "string") {
      headers.set("Content-Type", "application/json");
    }

    const response = await fetch(api + path, {
      method,
      body,
      headers,
      redirect: "error",
      signal,
    });

    const parsed: unknown = await response.json();

    if (!response.ok) {
      const message = `Cloudflare refused a preview deployment request (HTTP ${response.status}).`;

      if (response.status < 500 && ![408, 409, 429].includes(response.status)) {
        throw new PreviewRefused(message);
      }

      throw new Error(message);
    }

    return Schema.decodeUnknownSync(envelope)(parsed).result;
  }

  async function deploy() {
    const now = DateTime.toEpochMillis(DateTime.nowUnsafe());
    const assets = snapshot(store, now);

    const manifest = Object.fromEntries(
      Array.from(assets, ([path, { hash, size }]) => [path, { hash, size }]),
    );

    const signal = AbortSignal.timeout(80_000);

    const session = Schema.decodeUnknownSync(assetSession)(
      await send(
        `${script}/assets-upload-session`,
        "POST",
        JSON.stringify({ manifest }),
        signal,
      ),
    );

    const objects = new Map(
      Array.from(assets.values(), (file) => [file.hash, file]),
    );

    const buckets = session.buckets ?? [];
    let completion = buckets.length > 0 ? undefined : session.jwt;

    for (const bucket of buckets) {
      const body = new FormData();

      for (const hash of bucket) {
        const file = objects.get(hash);

        if (!file) {
          throw new Error("The Workers upload requested an unknown asset.");
        }

        body.append(
          hash,
          new Blob([file.read().toString("base64")], {
            type: file.contentType,
          }),
          hash,
        );
      }

      const reply = Schema.decodeUnknownSync(Schema.NullOr(assetUpload))(
        await send(
          "/workers/assets/upload?base64=true",
          "POST",
          body,
          signal,
          session.jwt,
        ),
      );

      completion = reply?.jwt ?? completion;
    }

    if (!completion) {
      throw new Error("Cloudflare did not complete the preview upload.");
    }

    const form = new FormData();

    const metadata = {
      main_module: "worker.js",
      compatibility_date: "2026-11-02",
      assets: {
        jwt: completion,
        config: {
          run_worker_first: true,
          html_handling: "auto-trailing-slash",
          not_found_handling: "none",
        },
      },
      bindings: [
        { name: "ASSETS", type: "assets" },
        {
          name: "PREVIEW_HOST",
          type: "plain_text",
          text: new URL(baseUrl).hostname,
        },
        { name: "ACCESS_AUD", type: "plain_text", text: accessAudience },
        { name: "ACCESS_TEAM", type: "plain_text", text: accessTeam },
      ],
    };

    form.append(
      "metadata",
      new Blob([JSON.stringify(metadata)], { type: "application/json" }),
    );
    form.append(
      "worker.js",
      new Blob([workerCode], {
        type: "application/javascript+module",
      }),
      "worker.js",
    );
    await send(script, "PUT", form, signal);
  }

  async function update<T>(owner: string, name: string, change: () => T) {
    if (publishing) {
      throw new PreviewRefused(
        "Another preview deployment is in progress. Try again shortly.",
      );
    }

    publishing = true;

    try {
      const alreadyPending = existsSync(pending);
      const undo = store.undo(owner, name);

      // Record the desired deployment before changing files.
      writeFileSync(pending, "");

      let result: T;

      try {
        result = change();
      } catch (error) {
        if (!alreadyPending) {
          rmSync(pending, { force: true });
        }

        throw error;
      }

      try {
        await deploy();
        rmSync(pending);

        return result;
      } catch (error) {
        if (error instanceof PreviewRefused) {
          undo();

          if (!alreadyPending) {
            rmSync(pending, { force: true });
          }

          throw error;
        }

        throw new PreviewRefused(
          "Cloudflare did not confirm the preview update. The publisher will retry it.",
        );
      }
    } finally {
      publishing = false;
    }
  }

  return {
    publish: (
      owner: string,
      name: string,
      files: ReadonlyMap<string, Buffer>,
    ) => update(owner, name, () => store.publish(owner, name, files)),
    unpublish: (owner: string, name: string) =>
      update(owner, name, () => store.unpublish(owner, name)),
    async collect(now: number) {
      if (publishing) {
        return;
      }

      store.collect(now);

      if (existsSync(pending)) {
        publishing = true;

        try {
          await deploy();
          rmSync(pending);
        } finally {
          publishing = false;
        }
      }
    },
  };
}
