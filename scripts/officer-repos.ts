import { parseArgs } from "node:util";
import { Result, Schema } from "effect";
import { relayLine } from "./officer-socket";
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

/**
 * The broker answers within 285 seconds: 5 to read the request, 275 for the
 * action and 5 more for it to stop after SIGTERM. The relay waits 290 seconds
 * and the officer's client 300.
 */
const actionMilliseconds = 275_000;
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
  const decoded = decodeReply(
    await relayLine(socket, request, {
      milliseconds: relayMilliseconds,
      maximum: replyBytes,
    }).catch(() => null),
  );

  return Result.isSuccess(decoded)
    ? decoded.success
    : { ok: false, error: unavailable };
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

/**
 * Answer one officer on a systemd socket accepted on standard input: pass the
 * operation, repository and proven UID to the operator's action, and relay its
 * answer only when it names the same caller.
 */
async function serveSocket(command: string[]) {
  const { runOperatorCommand, serveAcceptedRequest } =
    await import("./officer-socket-host");

  await serveAcceptedRequest({
    requestBytes,
    replyBytes,
    failure: { ok: false, error: unavailable },
    async handle(uid, line) {
      const json = decodeJson(line);

      const request = Result.isSuccess(json)
        ? readRequest(json.success)
        : undefined;

      if (!request) {
        throw new Error("The repository request is invalid.");
      }

      const repository = "repository" in request ? request.repository : "-";

      const { callerUid, ...reply } = decodeActionReply(
        await runOperatorCommand(
          command,
          [request.operation, repository, String(uid)],
          { milliseconds: actionMilliseconds, maximum: replyBytes },
        ),
      );

      return callerUid === uid ? reply : undefined;
    },
  });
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
