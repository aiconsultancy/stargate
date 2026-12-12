import { execFile } from "node:child_process";
import { createConnection } from "node:net";
import { parseArgs } from "node:util";
import { Result, Schema } from "effect";
import {
  firstLine,
  peerUid,
  readAcceptedLine,
  writeAcceptedLine,
} from "./officer-socket";
import { serveOfficerTools } from "./officer-stdio";

/** A GitHub repository as `owner/name`, never `.` or `..` as its name. */
const repositoryPattern =
  /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/u;

const Repository = Schema.String.check(Schema.isPattern(repositoryPattern));

const Request = Schema.Union([
  Schema.Struct({ operation: Schema.Literals(["available", "status"]) }),
  Schema.Struct({
    operation: Schema.Literals(["checkout", "remove"]),
    repository: Repository,
  }),
]);

type Request = typeof Request.Type;

const decodeRequest = Schema.decodeUnknownResult(Request, {
  onExcessProperty: "error",
});

const decodeJson = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Unknown),
);

const Entry = Schema.Struct({
  repository: Repository,
  checkedOut: Schema.Boolean,
  static: Schema.Boolean,
  pending: Schema.NullOr(Schema.Literals(["checkout", "remove"])),
});

const Message = Schema.String.check(Schema.isPattern(/^[^\n\r]{1,500}$/u));

const replyMembers = {
  done: {
    ok: Schema.Literal(true),
    repositories: Schema.Array(Entry),
    reload: Schema.Boolean,
  },
  refused: { ok: Schema.Literal(false), error: Message },
};

const Reply = Schema.Union([
  Schema.Struct(replyMembers.done),
  Schema.Struct(replyMembers.refused),
]);

type Reply = typeof Reply.Type;

/** The operator's action answers for the caller it was told about. */
const ActionReply = Schema.Union([
  Schema.Struct({ ...replyMembers.done, callerUid: Schema.Int }),
  Schema.Struct({ ...replyMembers.refused, callerUid: Schema.Int }),
]);

const decodeReply = Schema.decodeUnknownResult(Schema.fromJsonString(Reply), {
  onExcessProperty: "error",
});

const decodeActionReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(ActionReply),
  { onExcessProperty: "error" },
);

const requestBytes = 4096;
const replyBytes = 65_536;
const actionMilliseconds = 280_000;
const relayMilliseconds = 290_000;

const unavailable =
  "Could not reach the fleet's repository service. Report it to the operator.";

const tool = {
  name: "repos",
  description:
    "Check out, list or remove the repositories your fleet works on. `available` lists them; `status` lists your checkouts; `checkout` and `remove` change one `owner/name` repository and then reload your engine, so stand your crew down when told.",
  inputSchema: {
    type: "object",
    properties: {
      operation: {
        type: "string",
        enum: ["available", "status", "checkout", "remove"],
      },
      repository: {
        type: "string",
        pattern: repositoryPattern.source,
        description: "The `owner/name` repository, for checkout and remove.",
      },
    },
    required: ["operation"],
    additionalProperties: false,
  },
};

/** Validate a tool call; repository names are case-insensitive, as on GitHub. */
export function readRequest(args: unknown): Request | undefined {
  const decoded = decodeRequest(args);

  if (Result.isFailure(decoded)) {
    return undefined;
  }

  const request = decoded.success;

  return "repository" in request
    ? { ...request, repository: request.repository.toLowerCase() }
    : request;
}

function checkoutState(entry: typeof Entry.Type) {
  if (entry.pending === "checkout") {
    return "checked out, loads when your engine reloads";
  }

  if (entry.pending === "remove") {
    return "removed when your engine reloads";
  }

  return entry.checkedOut ? "checked out" : undefined;
}

function describe(entry: typeof Entry.Type) {
  const notes = [
    checkoutState(entry),
    entry.static ? "installed by the operator, cannot be removed" : undefined,
  ].filter((note) => note !== undefined);

  return `- ${entry.repository}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}`;
}

const standDown =
  "Tell your crew to stand down now, then end your turn: Stargate reloads your engine once all of you have stopped.";

/** The officer-facing text for a reply to a request. */
export function replyText(request: Request, reply: Reply) {
  if (!reply.ok) {
    return reply.error;
  }

  if (request.operation === "checkout") {
    return reply.reload
      ? `Checked out ${request.repository}. ${standDown}`
      : `Nothing to change: ${request.repository} is already checked out.`;
  }

  if (request.operation === "remove") {
    return reply.reload
      ? `Stargate removes ${request.repository} when your engine reloads. ${standDown}`
      : `Nothing to change: ${request.repository} is not checked out.`;
  }

  if (reply.repositories.length === 0) {
    return request.operation === "available"
      ? "Your fleet's initiatives list no repositories, and none of their projects link one."
      : "You have no repository checkouts.";
  }

  const heading =
    request.operation === "available"
      ? "Repositories your fleet works on:"
      : "Your checkouts:";

  return [heading, ...reply.repositories.map(describe)].join("\n");
}

async function relay(socket: string, request: Request): Promise<Reply> {
  const connection = createConnection(socket);

  connection.setTimeout(relayMilliseconds, () => {
    connection.destroy(new Error("Repository service timed out."));
  });

  try {
    connection.write(`${JSON.stringify(request)}\n`);
    const decoded = decodeReply(await firstLine(connection, replyBytes));

    return Result.isSuccess(decoded)
      ? decoded.success
      : { ok: false, error: unavailable };
  } catch {
    return { ok: false, error: unavailable };
  } finally {
    connection.destroy();
  }
}

async function callTool(socket: string, args: unknown) {
  const request = readRequest(args);

  if (!request) {
    return {
      isError: true,
      text: "Use operation available or status, or checkout or remove with an owner/name repository.",
    };
  }

  const reply = await relay(socket, request);

  return { isError: !reply.ok, text: replyText(request, reply) };
}

function runAction(command: string[], request: Request, uid: number) {
  const [executable, ...args] = command;

  if (!executable) {
    throw new Error("Repository action command is missing.");
  }

  const repository = "repository" in request ? request.repository : "-";

  return new Promise<string>((resolve, reject) => {
    execFile(
      executable,
      [...args, request.operation, repository, String(uid)],
      {
        timeout: actionMilliseconds,
        maxBuffer: replyBytes,
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
      },
      (error, stdout) => {
        if (error) {
          reject(new Error("Repository action is unavailable."));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

/**
 * Answer one officer on a systemd socket accepted on standard input: prove the
 * caller's UID, pass the operation, repository and UID to the operator's
 * action, and relay its answer only when it names the same caller.
 */
async function serveSocket(command: string[]) {
  if (process.platform !== "linux") {
    throw new Error("Systemd repository sockets need Linux.");
  }

  try {
    const uid = peerUid();

    if (uid === undefined) {
      return;
    }

    const line = decodeJson(await readAcceptedLine(requestBytes, 5000));

    const request = Result.isSuccess(line)
      ? readRequest(line.success)
      : undefined;

    if (!request) {
      throw new Error("The repository request is invalid.");
    }

    const { callerUid, ...reply } = decodeActionReply(
      await runAction(command, request, uid),
    );

    if (callerUid !== uid) {
      return;
    }

    await writeAcceptedLine(reply, replyBytes);
  } catch {
    await writeAcceptedLine(
      { ok: false, error: unavailable },
      replyBytes,
    ).catch(() => {});
  } finally {
    process.stdin.destroy();
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    options: { socket: { type: "string" } },
    allowPositionals: true,
  });

  if (positionals[0] === "serve" && positionals[1]?.startsWith("/")) {
    await serveSocket(positionals.slice(1));

    return;
  }

  if (
    positionals.length === 1 &&
    positionals[0] === "mcp" &&
    values.socket?.startsWith("/")
  ) {
    const socket = values.socket;

    await serveOfficerTools("stargate", [tool], (_name, args) =>
      callTool(socket, args),
    );

    return;
  }

  process.stderr.write(
    "Configure mcp --socket PATH, or serve -- ACTION_COMMAND on a systemd socket.\n",
  );
  process.exitCode = 1;
}

if (import.meta.main) {
  await main();
}
