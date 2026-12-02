import { afterAll, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Schema } from "effect";
import pino from "pino";
import type {
  AgentBackend,
  PromptSourceContext,
} from "../src/backends/backend";
import { ircSchema } from "../src/config";
import { Gateway } from "../src/gateway/gateway";
import { IrcClient } from "../src/transports/irc/client";
import { IrcDelivery } from "../src/transports/irc/delivery";
import {
  formatMessage,
  type IrcMessage,
  parseMessage,
} from "../src/transports/irc/protocol";
import { IrcShip } from "../src/transports/irc/ship";
import { openStore } from "../src/app/open-store";
import { until } from "./irc-fixture";

/**
 * Local integration against a real Ergo server with a temporary config,
 * TLS from a throwaway CA and fresh accounts. Skipped when the Ergo binary
 * or openssl is absent (CI); set STARGATE_ERGO_BIN to use another binary.
 * Never touches the operator's server, config or accounts.
 */
const binary =
  process.env["STARGATE_ERGO_BIN"] ??
  join(homedir(), ".local/share/ergo/current/ergo");

const available =
  existsSync(binary) &&
  spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0;

const rateProof = process.env["STARGATE_ERGO_RATE_TEST"] === "1";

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

  const port = listener.port;
  listener.stop(true);

  return port;
}

async function listening(port: number) {
  try {
    const socket = await Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: { data() {} },
    });

    socket.end();

    return true;
  } catch {
    return false;
  }
}

function openssl(directory: string, ...args: string[]) {
  const result = spawnSync("openssl", args, {
    cwd: directory,
    stdio: "ignore",
  });

  if (result.status !== 0) {
    throw new Error("openssl failed");
  }
}

/** A raw test client: plaintext, optional NickServ identity, tag caps. */
async function raw(port: number) {
  const lines: IrcMessage[] = [];
  let buffer = "";

  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port,
    socket: {
      data(socket, data) {
        buffer += data.toString();
        let index = buffer.indexOf("\r\n");

        while (index >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const message = parseMessage(line);

          if (message?.command === "PING") {
            socket.write(`PONG :${message.params[0] ?? ""}\r\n`);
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
    wait,
    async register(nick: string, password: string, caps = false) {
      if (caps) {
        send("CAP REQ :message-tags server-time account-tag");
      }

      send(`NICK ${nick}`);
      send(`USER ${nick} 0 * :test`);

      if (caps) {
        send("CAP END");
      }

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

test.skipIf(!available)(
  "irc ergo: TLS + SASL captain, invited crew and a plain-text reply",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "stargate-ergo-"));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    openssl(
      directory,
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      "ca.key",
      "-out",
      "ca.pem",
      "-days",
      "1",
      "-subj",
      "/CN=Stargate Test CA",
    );
    openssl(
      directory,
      "req",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      "server.key",
      "-out",
      "server.csr",
      "-subj",
      "/CN=127.0.0.1",
    );
    await writeFile(
      join(directory, "ext.cnf"),
      "subjectAltName=IP:127.0.0.1\n",
    );
    openssl(
      directory,
      "x509",
      "-req",
      "-in",
      "server.csr",
      "-CA",
      "ca.pem",
      "-CAkey",
      "ca.key",
      "-CAcreateserial",
      "-out",
      "server.pem",
      "-days",
      "1",
      "-extfile",
      "ext.cnf",
    );
    const plain = await freePort();
    const secure = await freePort();

    const defaults = await Bun.file(
      join(dirname(realpathSync(binary)), "default.yaml"),
    ).text();

    const config = defaults
      .replace(/"127\.0\.0\.1:6667":.*\n/, `"127.0.0.1:${plain}":\n`)
      .replace(/ +"\[::1\]:6667":.*\n/, "")
      .replace(/ +":6697":\n/, `        "127.0.0.1:${secure}":\n`)
      .replace("cert: fullchain.pem", "cert: server.pem")
      .replace("key: privkey.pem", "key: server.key")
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

    cleanup.push(() => {
      server.kill("SIGTERM");
    });
    const deadline = Date.now() + 10_000;

    while (!(await listening(secure)) || !(await listening(plain))) {
      if (Date.now() > deadline) {
        throw new Error("Ergo did not start");
      }

      await delay(50);
    }

    // Accounts and the invite-only ship channel, as the operator sets them up.
    const passwords = {
      STARGATE_IRC_GALACTICA: "captain-password-1",
      STARGATE_IRC_GALACTICA_CHIEF: "chief-password-1",
    };

    const founder = await raw(plain);
    await founder.register("galactica", passwords.STARGATE_IRC_GALACTICA);
    founder.send("JOIN #galactica");
    founder.send("PRIVMSG ChanServ :REGISTER #galactica");
    await founder.wait(
      (m) => m.command === "NOTICE" && /registered/.test(m.params[1] ?? ""),
      "channel registration",
    );
    founder.send("MODE #galactica +i");
    founder.send("MODE #galactica +I jack!*@*");
    await delay(200);
    founder.close();
    const chiefSetup = await raw(plain);
    await chiefSetup.register(
      "galactica-chief",
      passwords.STARGATE_IRC_GALACTICA_CHIEF,
    );
    chiefSetup.close();
    const jack = await raw(plain);
    await jack.register("jack", "jack-password-1", true);
    jack.send("JOIN #galactica");
    await jack.wait((m) => m.command === "JOIN", "jack joined");

    const store = openStore(join(directory, "stargate.sqlite"));
    cleanup.push(() => store.close());

    const ship = await IrcShip.create(
      Schema.decodeUnknownSync(ircSchema)({
        id: "galactica-irc",
        server: {
          host: "127.0.0.1",
          port: secure,
          tls: true,
          caFile: join(directory, "ca.pem"),
          network: "ErgoTest",
        },
        account: "galactica",
        displayName: "Galactica",
        passwordEnv: "STARGATE_IRC_GALACTICA",
        channels: ["#galactica"],
        // One worker isolates wire framing from overlapping delivery polls.
        concurrency: 1,
        // Exercise plain-line tags here; fake-wire tests cover BATCH tags.
        features: { multiline: false, questions: false },
        fleetPolicy: {
          role: "captain",
          humanAccounts: ["jack"],
          agentAccounts: ["galactica", "galactica-chief"],
          assignedCheckout: "/workspace",
          capabilities: ["read_code"],
        },
        crew: [
          {
            id: "chief",
            displayName: "Chief",
            account: "galactica-chief",
            passwordEnv: "STARGATE_IRC_GALACTICA_CHIEF",
            channels: ["#galactica"],
            backend: {
              type: "opencode",
              url: "http://localhost:4096",
              directory: "/workspace",
            },
          },
        ],
        backend: {
          type: "opencode",
          url: "http://localhost:4096",
          directory: "/workspace",
          sessionID: "ses_captain",
        },
      }),
      store,
      pino({ level: "silent" }),
      { env: passwords, timing: { reclaimMs: 500 } },
    );

    const prompts: string[] = [];
    const contexts: (PromptSourceContext | undefined)[] = [];
    const firstReply = Promise.withResolvers<void>();
    cleanup.push(() => firstReply.resolve());

    const backend: AgentBackend = {
      sessionID: "ses_captain",
      async createSession() {
        return "ses_captain";
      },
      async prompt(
        _session,
        text,
        _signal,
        _onText,
        _onInput,
        _files,
        context,
      ) {
        prompts.push(text.split("\n\n").at(-1) ?? text);
        contexts.push(context);

        if (prompts.length === 1) {
          await firstReply.promise;
        }

        return `## Status\n\nAll **green**. ${"Details follow. ".repeat(40)}`;
      },
      async close() {},
    };

    const controller = new AbortController();
    const [captain, chief] = ship.registrations;

    if (!captain || !chief) {
      throw new Error("missing registration");
    }

    const worker = new Gateway(
      captain.settings,
      captain.identity,
      store,
      backend,
      captain.delivery,
      captain.log,
      undefined,
      undefined,
      captain.transport,
    ).work(controller.signal);

    ship.start(() => true);
    cleanup.push(async () => {
      firstReply.resolve();
      controller.abort();
      await worker;
      await ship.close();
    });
    await until(
      () => captain.client.inChannel("#galactica"),
      10_000,
      "captain joined over TLS",
    );
    expect(captain.client.hasCap("labeled-response")).toBe(true);

    // Without the private CA the certificate is refused.
    const untrusted = new IrcClient({
      host: "127.0.0.1",
      port: secure,
      tls: true,
      account: "galactica",
      password: passwords.STARGATE_IRC_GALACTICA,
      nick: "galactica",
      channels: [],
      log: pino({ level: "silent" }),
      timing: { reconnectMinMs: 50, reconnectMaxMs: 100 },
    });

    const refused = new AbortController();
    const attempts = untrusted.run(refused.signal);
    await expect(untrusted.waitReady(1500)).rejects.toThrow("unavailable");
    refused.abort();
    await attempts;
    // The crew connection is refused (+i) until the captain invites it.
    await until(
      () => chief.client.inChannel("#galactica"),
      10_000,
      "crew joined",
    );

    // Ergo 2.19.1 sends subscriber updates as 761/766, not METADATA messages.
    jack.send("CAP REQ :batch draft/metadata-2 echo-message");
    await jack.wait(
      (m) =>
        m.command === "CAP" &&
        m.params[1] === "ACK" &&
        (m.params.at(-1)?.includes("draft/metadata-2") ?? false),
      "metadata negotiated",
    );
    jack.send("METADATA * SUB status");
    await jack.wait((m) => m.command === "770", "status subscribed");
    const observer = await raw(plain);
    cleanup.push(() => observer.close());
    await observer.register("observer", "synthetic-observer-password", true);
    observer.send("CAP REQ :batch draft/metadata-2");
    await observer.wait(
      (m) =>
        m.command === "CAP" &&
        m.params[1] === "ACK" &&
        (m.params.at(-1)?.includes("draft/metadata-2") ?? false),
      "observer metadata negotiated",
    );
    observer.send("METADATA * SUB status");
    await observer.wait((m) => m.command === "770", "observer subscribed");
    await captain.client.invite("observer", "#galactica");

    jack.send(
      "@+stargate/morning-summary PRIVMSG #galactica :galactica: status?",
    );

    const isRequest = (m: IrcMessage) =>
      m.command === "PRIVMSG" &&
      m.params[1] === "galactica: status?" &&
      m.tags.has("msgid");

    await jack.wait(isRequest, "request echo");
    const request = jack.lines.find(isRequest)?.tags.get("msgid");

    if (!request) {
      throw new Error("request echo has no server message ID");
    }

    await jack.wait(
      (m) =>
        m.command === "761" &&
        m.params[1] === "galactica" &&
        m.params[2] === "status" &&
        m.params[4] === "Galactica is thinking…",
      "captain waiting status",
    );
    observer.send("JOIN #galactica");
    await observer.wait(
      (m) =>
        m.command === "761" &&
        m.params[1] === "galactica" &&
        m.params[4] === "Galactica is thinking…",
      "late joining subscriber gets current status",
    );
    firstReply.resolve();
    await until(
      () =>
        jack.lines.filter(
          (m) => m.command === "PRIVMSG" && m.source?.startsWith("galactica!"),
        ).length >= 2,
      15_000,
      "captain reply",
    );
    expect(prompts).toEqual(["status?"]);

    const history = await captain.client.recentChannelHistory(
      "#galactica",
      new Date(Date.now() - 60_000).toISOString(),
      controller.signal,
    );

    expect(
      history.messages.find(isRequest)?.tags.has("+stargate/morning-summary"),
    ).toBe(true);

    const reply = jack.lines.filter(
      (m) => m.command === "PRIVMSG" && m.source?.startsWith("galactica!"),
    );

    expect(reply[0]?.params[1]).toBe("Status");
    expect(reply[0]?.tags.get("account")).toBe("galactica");
    expect(
      reply.every((message) => message.tags.get("+draft/reply") === request),
    ).toBe(true);
    expect(reply[1]?.params[1]?.startsWith("All green. Details follow.")).toBe(
      true,
    );
    await until(
      () => store.queueCounts(captain.key).done === 1,
      15_000,
      "delivery confirmed",
    );
    await jack.wait(
      (m) =>
        m.command === "766" &&
        m.params[1] === "galactica" &&
        m.params[2] === "status",
      "captain status cleared",
    );
    const stopCrewStatus = chief.client.startStatus();
    await jack.wait(
      (m) =>
        m.command === "761" &&
        m.params[1] === "galactica-chief" &&
        m.params[4] === "Chief is thinking…",
      "crew waiting status",
    );
    stopCrewStatus();
    await jack.wait(
      (m) =>
        m.command === "766" &&
        m.params[1] === "galactica-chief" &&
        m.params[2] === "status",
      "crew status cleared",
    );

    if (rateProof) {
      // Real wall-clock proof against the unchanged ten-SET/two-minute limiter.
      const setupRate = await raw(plain);
      await setupRate.register("status-rate", "synthetic-rate-password");
      setupRate.close();

      const rateClient = new IrcClient({
        host: "127.0.0.1",
        port: plain,
        tls: false,
        account: "status-rate",
        password: "synthetic-rate-password",
        nick: "status-rate",
        channels: ["#galactica"],
        statusName: "Rate bot",
        log: pino({ level: "silent" }),
      });

      const rateConnection = new AbortController();
      const rateRunning = rateClient.run(rateConnection.signal);
      cleanup.push(async () => {
        rateConnection.abort();
        await rateRunning;
      });
      await rateClient.waitReady(5000);
      await captain.client.invite("status-rate", "#galactica");
      rateClient.join("#galactica");
      await until(
        () => rateClient.inChannel("#galactica"),
        5000,
        "rate client joined",
      );
      const boundary = jack.lines.length;
      const active = new AbortController();

      const working = new IrcDelivery(rateClient).working(
        "#galactica",
        "synthetic-request",
        active.signal,
      );

      cleanup.push(async () => {
        active.abort();
        await working;
      });
      await jack.wait(
        (m) => m.command === "761" && m.params[1] === "status-rate",
        "long-turn initial status",
      );
      await delay(125_000);
      active.abort();
      await working;
      await jack.wait(
        (m) => m.command === "766" && m.params[1] === "status-rate",
        "long-turn terminal clear retains quota",
      );

      const values = jack.lines
        .slice(boundary)
        .filter((m) => m.command === "761" && m.params[1] === "status-rate");

      expect(values.length).toBeGreaterThanOrEqual(7);
      expect(
        values.every(
          (m) =>
            m.params[2] === "status" && m.params[4]?.startsWith("Rate bot is "),
        ),
      ).toBe(true);
    }

    // Reply to the human request's thread root without mentioning the captain.
    // The delivery ACK is on another socket. A round trip on Jack's socket
    // Consumes all earlier lines before the second request's boundary.
    jack.send("PING :thread-boundary");
    await jack.wait(
      (message) =>
        message.command === "PONG" &&
        message.params.at(-1) === "thread-boundary",
      "main reply read boundary",
    );
    const offset = jack.lines.length;
    jack.send(
      formatMessage("PRIVMSG", ["#galactica", "threaded status?"], {
        "+draft/reply": request,
      }),
    );
    await until(
      () => store.queueCounts(captain.key).done === 2,
      15_000,
      "thread delivery confirmed",
    );

    const threaded = jack.lines
      .slice(offset)
      .filter(
        (message) =>
          message.command === "PRIVMSG" &&
          message.source?.startsWith("galactica!"),
      );

    expect(threaded.length).toBeGreaterThanOrEqual(2);
    expect(threaded.map((message) => message.tags.get("+draft/reply"))).toEqual(
      threaded.map(() => request),
    );
    expect(contexts[1]?.source.replyParent).toBe(request);
    const answerID = threaded[0]?.tags.get("msgid");

    if (!answerID) {
      throw new Error("thread answer has no server msgid");
    }

    expect(captain.client.anchor(answerID)).toBe(request);
    expect(captain.client.requestAnchor(answerID)).toBe(
      contexts[1]?.source.message,
    );
    // A direct message: WHOIS proves the nick holds jack's account first.
    jack.send("PRIVMSG galactica :private status?");
    await until(
      () =>
        jack.lines.some(
          (m) =>
            m.command === "PRIVMSG" &&
            m.params[0] === "jack" &&
            m.source?.startsWith("galactica!"),
        ),
      15_000,
      "direct reply",
    );
    expect(prompts).toEqual(["status?", "threaded status?", "private status?"]);
    jack.close();
  },
  rateProof ? 210_000 : 60_000,
);
