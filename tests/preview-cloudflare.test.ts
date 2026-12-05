import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudflareStore } from "../scripts/preview-cloudflare";
import { previewWorker } from "../scripts/preview-cloudflare-worker";

test("the Cloudflare Worker checks the hostname, Access and expiry before serving assets", async () => {
  const assetPaths: string[] = [];
  let expiry = Date.now() + 60_000;

  const worker = previewWorker((request) =>
    Promise.resolve(request.headers.has("test-authorized")),
  );

  const env = {
    PREVIEW_HOST: "previews.example.com",
    ACCESS_AUD: "example-audience",
    ACCESS_TEAM: "https://example.cloudflareaccess.com",
    ASSETS: {
      fetch(request: Request | URL) {
        const path = new URL(request instanceof URL ? request : request.url)
          .pathname;

        assetPaths.push(path);

        return Promise.resolve(
          path === "/_stargate_previews.json"
            ? Response.json({ "captain/sample": expiry })
            : new Response("<h1>Preview</h1>"),
        );
      },
    },
  };

  const path = "https://previews.example.com/p/captain/sample/";
  const options = { headers: { "test-authorized": "yes" } };

  expect((await worker.fetch(new Request(path), env)).status).toBe(403);
  expect(
    (
      await worker.fetch(
        new Request(path.replace("previews", "other"), options),
        env,
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await worker.fetch(
        new Request(
          "https://previews.example.com/_stargate_previews.json",
          options,
        ),
        env,
      )
    ).status,
  ).toBe(404);
  expect(assetPaths).toEqual([]);

  const response = await worker.fetch(new Request(path, options), env);

  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("content-security-policy")).toContain(
    "worker-src blob:",
  );
  expect(await response.text()).toBe("<h1>Preview</h1>");
  expect(assetPaths).toEqual([
    "/_stargate_previews.json",
    "/p/captain/sample/",
  ]);

  expiry = 0;
  expect((await worker.fetch(new Request(path, options), env)).status).toBe(
    404,
  );
  expect(assetPaths.at(-1)).toBe("/_stargate_previews.json");
});

test("a replacement broker reconciles a withdrawal with an uncertain deployment", async () => {
  const root = await mkdtemp(join(tmpdir(), "sg-cloudflare-"));
  const credentials = join(root, "preview.json");
  let manifest: unknown;
  let interrupted = false;

  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      (
        input: Parameters<typeof fetch>[0],
        request?: Parameters<typeof fetch>[1],
      ) => {
        const url = new URL(input instanceof Request ? input.url : input);

        if (
          url.pathname.endsWith("/assets-upload-session") &&
          typeof request?.body === "string"
        ) {
          manifest = JSON.parse(request.body);

          return Promise.resolve(
            Response.json({
              success: true,
              result: { jwt: "already-uploaded" },
            }),
          );
        }

        if (interrupted) {
          return Promise.reject(new Error("Connection closed after upload"));
        }

        return Promise.resolve(Response.json({ success: true, result: {} }));
      },
      { preconnect: fetch.preconnect },
    ),
  );

  try {
    await writeFile(
      credentials,
      JSON.stringify({
        accountId: "a".repeat(32),
        worker: "example-previews",
        apiToken: "fixture-token",
        accessAudience: "fixture-audience",
        accessTeam: "https://example.cloudflareaccess.com",
      }),
    );

    const url = "https://previews.example.com/";
    const store = await cloudflareStore(root, credentials, url);

    await store.publish(
      "captain",
      "hello",
      new Map([["index.html", Buffer.from("hello")]]),
    );
    expect(manifest).toHaveProperty([
      "manifest",
      "/p/captain/hello/index.html",
    ]);

    interrupted = true;
    await expect(store.unpublish("captain", "hello")).rejects.toThrow(
      "The publisher will retry it.",
    );

    interrupted = false;
    const restarted = await cloudflareStore(root, credentials, url);

    await restarted.collect(Date.now());
    expect(manifest).not.toHaveProperty([
      "manifest",
      "/p/captain/hello/index.html",
    ]);
    expect(manifest).toHaveProperty(["manifest", "/_stargate_previews.json"]);
    expect(fetchMock).toHaveBeenCalledTimes(6);

    await restarted.collect(Date.now());
    expect(fetchMock).toHaveBeenCalledTimes(6);
  } finally {
    fetchMock.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
