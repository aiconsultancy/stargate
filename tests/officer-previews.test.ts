import { expect, test } from "bun:test";
import {
  link,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { decodeBundle } from "../scripts/preview-bundle";
import { previewStore } from "../scripts/preview-store";

const script = "scripts/officer-previews.ts";

const originalImage = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

test("an officer can publish, replace and withdraw only its own static mockup", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sg-preview-")));
  const sockets = join(root, "sockets");
  const storage = join(root, "data");
  const staging = join(root, "mockups");
  const demo = join(staging, "demo");
  const index = join(demo, "index.html");
  const live = join(storage, "public", "p");
  const baseUrl = "http://previews.example.com:8080/";

  await mkdir(demo, { recursive: true });

  for (const captain of ["atlas", "rhea"]) {
    await mkdir(join(sockets, captain), { recursive: true });
  }

  const broker = Bun.spawn(
    [
      process.execPath,
      script,
      "broker",
      storage,
      sockets,
      baseUrl,
      "atlas",
      "rhea",
    ],
    {
      stdout: "ignore",
      stderr: "inherit",
    },
  );

  const call = (captain: string, message: unknown) =>
    fetch("http://preview.local/", {
      method: "POST",
      unix: join(sockets, captain, "publish.sock"),
      body: JSON.stringify(message),
    });

  async function mcp(tool: string, name: string, fileName?: string) {
    const input = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: tool,
        arguments: { name, ...(fileName && { fileName }) },
      },
    });

    const child = Bun.spawn(
      [
        process.execPath,
        script,
        "mcp",
        join(sockets, "atlas", "publish.sock"),
        staging,
      ],
      {
        stdin: new Blob([`${input}\n`]),
        stdout: "pipe",
        stderr: "inherit",
      },
    );

    const reply = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);

    return reply;
  }

  try {
    let ready: Response | undefined;

    for (let attempt = 0; attempt < 100 && !ready; attempt += 1) {
      ready = await call("atlas", { action: "unpublish", name: "ready" }).catch(
        () => undefined,
      );

      if (!ready) {
        await Bun.sleep(20);
      }
    }

    expect(ready?.status).toBe(200);
    await writeFile(index, "<h1>First version</h1>");
    await writeFile(join(demo, "robots.txt"), "User-agent: *");
    await writeFile(join(demo, "site.webmanifest"), "{}");

    await writeFile(join(demo, "bundle.js.map"), "private source");

    await mkdir(join(demo, "@slot~example"));
    await writeFile(join(demo, "@slot~example", "feed.xml"), "<feed/>");
    await writeFile(join(demo, "x".repeat(77) + ".js.map"), "private source");

    await writeFile(join(staging, "example diagram.png"), originalImage);
    expect(
      await mcp("image", "example-diagram", "example diagram.png"),
    ).toContain(`${baseUrl}p/atlas/example-diagram/`);
    expect(
      await mcp("publish", "example-diagram", "example diagram.png"),
    ).toContain(`${baseUrl}p/atlas/example-diagram/`);
    const viewer = join(live, "atlas", "example-diagram");
    expect(await readFile(join(viewer, "index.html"), "utf8")).toContain(
      '<img src="original.png"',
    );
    expect(await readFile(join(viewer, "original.png"))).toEqual(originalImage);
    expect(await mcp("image", "outside", "../example diagram.png")).toContain(
      "plain PNG",
    );

    const first = await mcp("publish", "demo");
    expect(first).toContain(`${baseUrl}p/atlas/demo/`);
    expect(first).toContain("expiresAt");

    await expect(
      readFile(join(live, "atlas", "demo", "bundle.js.map")),
    ).rejects.toThrow();
    expect(
      await readFile(join(live, "atlas", "demo", "index.html"), "utf8"),
    ).toContain("First version");

    await writeFile(index, "<h1>Revised</h1>");
    expect(await mcp("publish", "demo")).toContain(`${baseUrl}p/atlas/demo/`);
    expect(
      await readFile(join(live, "atlas", "demo", "index.html"), "utf8"),
    ).toContain("Revised");

    const other = await call("rhea", { action: "unpublish", name: "demo" });
    expect(other.status).toBe(200);
    expect(
      await readFile(join(live, "atlas", "demo", "index.html"), "utf8"),
    ).toContain("Revised");

    const hardlink = join(demo, "hardlinked.html");
    await link(index, hardlink);
    expect(await mcp("publish", "demo")).toContain("without hard links");
    await rm(hardlink);

    await symlink(index, join(demo, "linked.html"));
    expect(await mcp("publish", "demo")).toContain(
      "regular files and directories only",
    );
    expect(await mcp("publish", "../demo")).toContain(
      "lower-case preview name",
    );
    expect(await mcp("unpublish", "demo")).toContain("unpublished");
    await expect(
      readFile(join(live, "atlas", "demo", "index.html")),
    ).rejects.toThrow();
  } finally {
    broker.kill();
    await broker.exited;
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test("a held publish keeps its name in order while other names and ping proceed", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sg-preview-")));
  const staging = join(root, "staging");
  const socket = join(root, "preview.sock");

  const store = previewStore(
    join(root, "data"),
    "https://previews.example.com/",
  );

  const publishArrived = Promise.withResolvers<void>();
  const releasePublish = Promise.withResolvers<void>();
  const brokerCalls: string[] = [];

  await mkdir(join(staging, "demo"), { recursive: true });
  await writeFile(join(staging, "demo", "index.html"), "<h1>Demo</h1>");
  await writeFile(join(staging, "diagram.png"), originalImage);

  const broker = Bun.serve({
    unix: socket,
    async fetch(request) {
      const command = (await request.json()) as
        | {
            action: "publish";
            name: string;
            files: Parameters<typeof decodeBundle>[0];
          }
        | { action: "unpublish"; name: string };

      brokerCalls.push(`${command.action}:${command.name}`);

      if (command.action === "publish") {
        publishArrived.resolve();
        await releasePublish.promise;

        return Response.json(
          store.publish("atlas", command.name, decodeBundle(command.files)),
        );
      }

      return Response.json(store.unpublish("atlas", command.name));
    },
  });

  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--no-install",
      script,
      "mcp",
      socket,
      staging,
    ],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit", timeout: 5000 },
  );

  const output = createInterface({ input: Readable.from(child.stdout) });
  const replies = output[Symbol.asyncIterator]();

  function request(id: number, method: string, params?: object) {
    return `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
  }

  function call(id: number, tool: string, args: object) {
    return request(id, "tools/call", { name: tool, arguments: args });
  }

  async function send(...requests: string[]) {
    await child.stdin.write(requests.join(""));
    await child.stdin.flush();
  }

  async function reply() {
    const next = await replies.next();

    if (next.done) {
      throw new Error("The preview tool closed stdout before replying.");
    }

    return JSON.parse(next.value) as { id: number; result: object };
  }

  try {
    await send(call(1, "publish", { name: "demo" }));
    await Promise.race([
      publishArrived.promise,
      child.exited.then(() => {
        throw new Error("The preview tool exited before reaching the broker.");
      }),
    ]);

    await send(
      call(2, "image", { name: "demo", fileName: "diagram.png" }),
      ...Array.from({ length: 8 }, (_, index) =>
        call(index + 3, "unpublish", { name: "demo" }),
      ),
      call(11, "image", { name: "demo", fileName: "../diagram.png" }),
      request(12, "ping"),
      call(13, "unpublish", { name: "other" }),
    );

    const whileHeld = [
      await reply(),
      await reply(),
      await reply(),
      await reply(),
    ];

    expect(whileHeld.find(({ id }) => id === 10)).toMatchObject({
      result: {
        isError: true,
        content: [
          {
            type: "text",
            text: "Too many waiting calls for this key (limit 8). Try again later.",
          },
        ],
      },
    });
    expect(whileHeld.find(({ id }) => id === 11)).toMatchObject({
      result: {
        isError: true,
        content: [
          {
            type: "text",
            text: "Use a plain PNG, JPEG, GIF or WebP file name.",
          },
        ],
      },
    });
    expect(whileHeld.find(({ id }) => id === 12)?.result).toEqual({});
    expect(whileHeld.find(({ id }) => id === 13)?.result).toMatchObject({
      isError: false,
    });
    expect(brokerCalls).toEqual(["publish:demo", "unpublish:other"]);

    await child.stdin.end();
    releasePublish.resolve();

    for (let id = 1; id <= 9; id += 1) {
      expect(await reply()).toMatchObject({ id, result: { isError: false } });
    }

    expect(await child.exited).toBe(0);
    expect(brokerCalls).toEqual([
      "publish:demo",
      "unpublish:other",
      "publish:demo",
      ...Array.from({ length: 7 }, () => "unpublish:demo"),
    ]);
    expect(Array.from(store.active(Date.now()))).toEqual([]);
  } finally {
    releasePublish.resolve();
    output.close();
    child.kill();
    await child.exited;
    await broker.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);

test("the publisher validates contributed paths and retires expired links", async () => {
  const data = Buffer.from("<h1>Demo</h1>").toString("base64");

  for (const path of [
    "../index.html",
    "/index.html",
    ".env/index.html",
    "secret.env",
    "dir\\index.html",
  ]) {
    expect(() => decodeBundle([{ path, base64: data }])).toThrow();
  }

  expect(() => decodeBundle([{ path: "index.html", base64: "??" }])).toThrow();

  const root = await mkdtemp(join(tmpdir(), "sg-store-"));

  try {
    const store = previewStore(root, "http://127.0.0.1:8090/");

    const receipt = store.publish(
      "atlas",
      "demo",
      decodeBundle([{ path: "index.html", base64: data }]),
    );

    const content = join(root, "public", "p", "atlas", "demo", "index.html");
    expect(await readFile(content, "utf8")).toContain("Demo");
    store.collect(Date.parse(receipt.expiresAt) + 1);
    await expect(readFile(content)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a replaced bundle gets a full grace interval and resubmission can reuse a capped slot", async () => {
  const root = await mkdtemp(join(tmpdir(), "sg-retention-"));

  try {
    const store = previewStore(root, "https://previews.example.com/");
    const output = new Map([["index.html", Buffer.from("<h1>Demo</h1>")]]);
    const first = store.publish("atlas", "demo", output);
    const bundles = join(root, "bundles");
    const [old] = await readdir(bundles);

    if (!old) {
      throw new Error("The initial bundle was not stored");
    }

    const oldBundle = join(bundles, old);

    const past = new Date(
      Date.parse(first.expiresAt) - 8 * 24 * 60 * 60 * 1000,
    );

    await utimes(oldBundle, past, past);
    const replacement = store.publish("atlas", "demo", output);

    const publishedAt =
      Date.parse(replacement.expiresAt) - 7 * 24 * 60 * 60 * 1000;

    expect(replacement.url).toBe(first.url);
    store.collect(publishedAt + 30_000);
    expect(await readFile(join(oldBundle, "index.html"), "utf8")).toContain(
      "Demo",
    );
    store.collect(publishedAt + 65_000);
    await expect(readFile(join(oldBundle, "index.html"))).rejects.toThrow();

    for (let index = 1; index < 20; index += 1) {
      store.publish("atlas", `demo-${index}`, output);
    }

    expect(() => store.publish("atlas", "extra", output)).toThrow(
      "20 live previews",
    );
    expect(store.publish("atlas", "demo", output).url).toBe(first.url);
    expect(store.unpublish("atlas", "missing").unpublished).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
