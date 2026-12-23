import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Schema } from "effect";
import { ircSchema } from "../src/config";
import { openStore } from "../src/app/open-store";
import {
  engineerProbeTag,
  probePrompt,
} from "../src/transports/irc/engineer-probe";
import { type IrcMessage, parseMessage } from "../src/transports/irc/protocol";
import { IrcShip } from "../src/transports/irc/ship";
import { silent } from "./agent-dispatch-fixture";
import wire from "./fixtures/engineer-probe-wire.json";
import { until } from "./irc-fixture";

/**
 * The probe against a real Ergo (plaintext loopback, temporary config and
 * accounts). Skipped when the binary is absent (CI); set STARGATE_ERGO_BIN
 * to an `ergo` inside an unpacked release. Never touches another server.
 */
const binary =
  process.env["STARGATE_ERGO_BIN"] ??
  join(homedir(), ".local/share/ergo/current/ergo");

const cleanup: (() => unknown)[] = [];

afterAll(async () => {
  for (const close of cleanup.splice(0).reverse()) {
    await close();
  }
});

async function freePort() {
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });

  const { port } = listener;
  listener.stop(true);

  return port;
}

/** A raw client that negotiates what the installer does. */
async function raw(port: number) {
  const lines: IrcMessage[] = [];
  let buffer = "";

  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port,
    socket: {
      data(connection, data) {
        buffer += data.toString();
        let index = buffer.indexOf("\r\n");

        while (index >= 0) {
          const message = parseMessage(buffer.slice(0, index));
          buffer = buffer.slice(index + 2);

          if (message?.command === "PING") {
            connection.write(`PONG :${message.params[0] ?? ""}\r\n`);
          } else if (message) {
            lines.push(message);
          }

          index = buffer.indexOf("\r\n");
        }
      },
    },
  });

  const send = (line: string) => socket.write(`${line}\r\n`);

  const wait = (match: (m: IrcMessage) => boolean, what: string) =>
    until(() => lines.some(match), 5000, what);

  return {
    lines,
    send,
    async register(nick: string, password: string) {
      send("CAP REQ :message-tags account-tag");
      send(`NICK ${nick}`);
      send(`USER ${nick} 0 * :test`);
      await wait((m) => m.command === "CAP" && m.params[1] === "ACK", "caps");
      send("CAP END");
      await wait((m) => m.command === "001", "welcome");
      send(`PRIVMSG NickServ :REGISTER ${password}`);
      await wait(
        (m) => m.command === "NOTICE" && /logged in/.test(m.params[1] ?? ""),
        "account",
      );
    },
    close() {
      send("QUIT :done");
      socket.end();
    },
  };
}

test.skipIf(!existsSync(binary))(
  "irc ergo: the officer answers the Engineer's private probe",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "stargate-probe-ergo-"));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const port = await freePort();

    const defaults = await Bun.file(
      join(dirname(realpathSync(binary)), "default.yaml"),
    ).text();

    const config = defaults
      .replace(/"127\.0\.0\.1:6667":.*\n/, `"127.0.0.1:${port}":\n`)
      .replace(/ +"\[::1\]:6667":.*\n/, "")
      .replace(/ +":6697":\n[\s\S]*?min-tls-version: 1\.2\n/, "")
      .replace("motd: ergo.motd", 'motd: ""')
      .replace(
        "languages:\n    # whether to load languages\n    enabled: true",
        "languages:\n    # whether to load languages\n    enabled: false",
      );

    await writeFile(join(directory, "ircd.yaml"), config);

    const server = spawn(binary, ["run", "--conf", "ircd.yaml"], {
      cwd: directory,
      stdio: "ignore",
    });

    cleanup.push(() => server.kill("SIGTERM"));
    const deadline = Date.now() + 10_000;

    for (;;) {
      try {
        (await raw(port)).close();
        break;
      } catch {
        if (Date.now() > deadline) {
          throw new Error("Ergo did not start");
        }

        await delay(50);
      }
    }

    const setup = await raw(port);
    await setup.register("officer", "officer-password-1");
    setup.close();
    const engineer = await raw(port);
    await engineer.register("chief-engineer", "engineer-password-1");
    const stranger = await raw(port);
    await stranger.register("stranger", "stranger-password-1");

    const store = openStore(join(directory, "stargate.sqlite"));
    cleanup.push(() => store.close());

    const ship = await IrcShip.create(
      Schema.decodeUnknownSync(ircSchema)({
        id: "officer-irc",
        server: { host: "127.0.0.1", port, tls: false },
        account: "officer",
        passwordEnv: "STARGATE_IRC_OFFICER",
        channels: ["#officer"],
        features: { questions: false },
        engineerProbe: { account: "chief-engineer", minIntervalSeconds: 10 },
        backend: {
          type: "opencode",
          url: "http://localhost:4096",
          directory: "/workspace",
        },
      }),
      store,
      silent,
      { env: { STARGATE_IRC_OFFICER: "officer-password-1" } },
    );

    cleanup.push(() => ship.close());
    const [registration] = ship.registrations;

    if (!registration) {
      throw new Error("missing registration");
    }

    const prompts: string[] = [];

    registration.engineerProbe.bind({
      probe: {
        model: async () => ({ providerID: "example", id: "model" }),
        echo: async (prompt, expected) => {
          prompts.push(prompt);

          return `generated ${prompt.slice(-32)}`.includes(expected);
        },
      },
      blocked: async () => false,
    });

    ship.start(() => true);
    await until(() => registration.client.registered, 10_000, "officer up");
    expect(registration.client.hasCap("account-tag")).toBe(true);
    expect(registration.client.hasCap("message-tags")).toBe(true);

    const replies = (from: typeof engineer) =>
      from.lines.filter((m) => m.command === "TAGMSG");

    // Another account's request is ignored; the server's account tag decides.
    stranger.send(
      `@${engineerProbeTag}=ask,${"f".repeat(32)} TAGMSG ${registration.client.nick}`,
    );
    await delay(500);
    expect(replies(stranger)).toEqual([]);

    engineer.send(
      wire.request.line.replace("example-officer", registration.client.nick),
    );
    await until(() => replies(engineer).length === 1, 5000, "probe answered");
    const [reply] = replies(engineer);

    expect(reply?.params[0]).toBe("chief-engineer");
    expect(reply?.tags.get(engineerProbeTag)).toBe(`ok,${wire.nonce},ok`);
    expect(reply?.tags.get("account")).toBe("officer");
    expect(prompts).toEqual([probePrompt(wire.nonce)]);
    expect(JSON.stringify(reply)).not.toContain("generated");
    engineer.close();
    stranger.close();
  },
);
