import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { Result, Schema } from "effect";
import {
  crewOpenCodeInput,
  crewPiParameters,
} from "../src/coordination/crew/input/crew-tool-input";
import {
  crewInputSchema,
  crewOptionsSchema,
} from "../src/coordination/crew/execution/engine";
import { crewMessageMetadataKey } from "../src/coordination/crew/message-protocol";
import { piCrewExtension } from "../src/coordination/crew/pi/pi-extension";
import {
  MAX_CREW_PROJECTS,
  projectsSchema,
} from "../src/coordination/crew/input/project-options";
import {
  CrewRecovery,
  recoveryRequestSchema,
} from "../src/coordination/crew/execution/recovery-rpc";
import {
  MissingTaskResult,
  type ResultAPI,
  type ResultMessage,
  readTaskResult,
} from "../src/coordination/crew/execution/result";
import type { CrewTask } from "../src/coordination/crew/execution/state";
import { settingsIssues } from "../src/config/settings-schema";
import { crewTaskTextLimit } from "../src/shared/crew-status";
import { settingsCanonical } from "./settings-cases";

const team = {
  captain: { id: "captain" },
  crew: [{ id: "worker", role: "Builder", permissionProfile: "coding" }],
};

const options = {
  namespace: "fixture",
  stateDirectory: "/state",
  captainDirectory: "/captain",
  projectDirectory: "/project",
  worktrees: { worker: "/crew/worker" },
  mesijCommand: "/bin/mesij",
  team,
};

const resume = {
  op: "resume",
  taskID: "task_fixture",
  expected: {
    workerSessionID: "session",
    originCaptainID: "captain",
    inputID: "input",
    idleAt: 1,
  },
};

test("crew SDK advertisements retain frozen input and Pi contracts", () => {
  const values = [
    [
      crewOpenCodeInput()["~standard"].jsonSchema.input({
        target: "draft-2020-12",
      }),
      "93348f7add15926ad0420cb4e3a4caae547997f1056be47b0a44732b195119c8",
    ],
    [
      crewPiParameters(),
      "e7a4621ed2532f0192b2fbad86dd714e85d0a6585541e8e00d0aa4a917e6132c",
    ],
    [
      CrewRecovery.methods.run.input["~standard"].jsonSchema.input({
        target: "draft-2020-12",
      }),
      "e1dbb81c0306c43bd4c237c5926ec4a77c73fdd42760efb0182248d074e4f573",
    ],
  ] as const;

  // Dispatch adds humanRequest and handoff. Recovery is unchanged.
  for (const [json, hash] of values) {
    expect(
      createHash("sha256").update(settingsCanonical(json)).digest("hex"),
    ).toBe(hash);
  }

  expect(Schema.isSchema(CrewRecovery.methods.run.input)).toBe(true);
});

test("dispatch advertises an optional human request and validates the hand-off", async () => {
  const standard = crewOpenCodeInput()["~standard"];

  const input = {
    op: "dispatch",
    crew: "worker",
    text: "Publish the staged edits",
    humanRequest: true,
    publicationBranch: "feature/example",
    handoff: {
      requestID: "req-42",
      sessionID: "ses_worker",
      head: "a".repeat(40),
      fingerprint: "b".repeat(64),
    },
  };

  expect(await standard.validate(input)).toEqual({ value: input });
  expect(
    await standard.validate({
      ...input,
      handoff: { ...input.handoff, head: "short" },
    }),
  ).toHaveProperty("issues");
});

test("crew envelope preserves native field transforms but not top-level defaults", async () => {
  const standard = crewOpenCodeInput()["~standard"];

  const expected = {
    status: "uncertain",
    workerSessionID: "session",
    originCaptainID: "captain",
    inputID: "input",
  };

  const input = {
    op: "abandon",
    taskID: "task_fixture",
    expected,
    reason: " inspect ",
    key: "fixture",
    acknowledgeUnconfirmedStop: true,
  };

  expect(await standard.validate(input)).toEqual({
    value: { ...input, reason: "inspect" },
  });
  expect(
    await standard.validate({
      ...input,
      expected: { ...expected, controlID: undefined },
    }),
  ).toEqual({
    value: {
      ...input,
      expected: { ...expected, controlID: null },
      reason: "inspect",
    },
  });

  const invalid = Schema.decodeUnknownResult(crewInputSchema)({
    op: "reset",
    crew: "worker",
    expected: {
      head: "a".repeat(40),
      fingerprint: "b".repeat(64),
      taskID: null,
    },
    acknowledgeDiscard: false,
  });

  if (Result.isSuccess(invalid)) {
    throw new Error("False acknowledgement accepted");
  }

  expect(invalid.failure.message).toContain('["acknowledgeDiscard"]');
});

test("crew defaults and optional protection preserve input distinctions", () => {
  const decode = Schema.decodeUnknownSync(crewInputSchema);
  expect(decode({ op: "dispatch", crew: "worker", text: " raw " })).toEqual({
    op: "dispatch",
    crew: "worker",
    text: " raw ",
    queue: false,
  });
  expect(decode({ op: "wait", taskID: "task_fixture" })).toEqual({
    op: "wait",
    taskID: "task_fixture",
    afterNoticeID: 0,
  });
  expect(decode({ op: "workspace", crew: "worker" })).toEqual({
    op: "workspace",
    crew: "worker",
    patch: false,
  });
  const absent = Schema.decodeUnknownSync(crewOptionsSchema)(options);
  expect(Object.hasOwn(absent, "exclusiveWorkerInput")).toBe(false);
  expect(
    Schema.decodeUnknownSync(crewOptionsSchema)({
      ...options,
      exclusiveWorkerInput: false,
    }).exclusiveWorkerInput,
  ).toBe(false);

  const explicit = Schema.decodeUnknownSync(crewOptionsSchema)({
    ...options,
    exclusiveWorkerInput: undefined,
  });

  expect(Object.hasOwn(explicit, "exclusiveWorkerInput")).toBe(true);

  const abandoned = decode({
    op: "abandon",
    taskID: "task_fixture",
    expected: {
      status: "uncertain",
      workerSessionID: "session",
      originCaptainID: "captain",
      inputID: "input",
    },
    reason: " inspect ",
    key: "fixture",
    acknowledgeUnconfirmedStop: true,
  });

  expect(abandoned).toMatchObject({
    reason: "inspect",
    expected: { controlID: null },
  });

  for (const idleAt of [1, Number.MAX_SAFE_INTEGER]) {
    expect(
      decode({ ...resume, expected: { ...resume.expected, idleAt } }),
    ).toMatchObject({ expected: { idleAt } });
  }

  for (const idleAt of [
    0,
    -1,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    null,
    undefined,
    "1",
  ]) {
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(crewInputSchema)({
          ...resume,
          expected: { ...resume.expected, idleAt },
        }),
      ),
    ).toBe(true);
  }
});

test("project raw-key rejection precedes record stripping and path rules stay distinct", () => {
  expect(
    Result.isSuccess(
      Schema.decodeUnknownResult(crewOptionsSchema)({
        ...options,
        projectDirectory: "/project/../project",
      }),
    ),
  ).toBe(true);
  expect(
    Result.isFailure(
      Schema.decodeUnknownResult(projectsSchema)({
        other: {
          projectDirectory: "/project/../project",
          worktrees: { worker: "/crew/worker" },
        },
      }),
    ),
  ).toBe(true);

  for (const key of ["__proto__", "constructor", "prototype", "default"]) {
    const raw = JSON.parse(
      `{"${key}":{"projectDirectory":"/other","worktrees":{"worker":"/other/worker"}}}`,
    );

    expect(
      Result.isFailure(Schema.decodeUnknownResult(projectsSchema)(raw)),
    ).toBe(true);
  }

  expect(
    Result.isFailure(
      Schema.decodeUnknownResult(projectsSchema)(
        Object.create({ foreign: true }),
      ),
    ),
  ).toBe(true);
  expect(Schema.decodeUnknownSync(projectsSchema)(Object.create(null))).toEqual(
    {},
  );
});

test("the project registry schema accepts at most MAX_CREW_PROJECTS keys", () => {
  const registry = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [
        `p${index + 1}`,
        {
          projectDirectory: `/projects/p${index + 1}`,
          worktrees: { worker: `/crew/worker/p${index + 1}` },
        },
      ]),
    );

  const decode = Schema.decodeUnknownResult(projectsSchema);

  expect(Result.isSuccess(decode(registry(MAX_CREW_PROJECTS)))).toBe(true);

  const over = decode(registry(MAX_CREW_PROJECTS + 1));

  if (Result.isSuccess(over)) {
    throw new Error("An oversized project registry was accepted");
  }

  expect(settingsIssues(over.failure.issue).issues).toEqual([
    expect.objectContaining({
      message: `Configure at most ${MAX_CREW_PROJECTS} additional projects; default is the existing context.`,
    }),
  ]);
});

test("OpenCode envelope is strict and raw; Pi keeps union/default requirements and coercion", async () => {
  const standard = crewOpenCodeInput()["~standard"];
  expect(
    await standard.validate({ op: "dispatch", crew: "worker", text: " raw " }),
  ).toEqual({ value: { op: "dispatch", crew: "worker", text: " raw " } });
  const json = standard.jsonSchema.input({ target: "draft-2020-12" });
  expect(json).toMatchObject({
    type: "object",
    required: ["op"],
    additionalProperties: false,
  });

  for (const key of ["anyOf", "oneOf", "allOf"]) {
    expect(json).not.toHaveProperty(key);
  }

  expect(
    await standard.validate({
      ...resume,
      expected: { ...resume.expected, status: "uncertain" },
    }),
  ).toHaveProperty("issues");

  const extension = piCrewExtension(
    { authorize() {}, async run() {} },
    async () => ({}),
  );

  const tool = extension.tools?.find((tool) => tool.name === "stargate_crew");

  if (!tool) {
    throw new Error("Missing native crew tool");
  }

  expect(tool.parameters).toHaveProperty("oneOf");

  const parse = (
    input: Parameters<typeof validateToolArguments>[1]["arguments"],
  ): unknown =>
    validateToolArguments(tool, {
      type: "toolCall",
      id: "fixture",
      name: "stargate_crew",
      arguments: input,
    });

  expect(() =>
    parse({ op: "dispatch", crew: "worker", text: "raw" }),
  ).toThrow();
  expect(
    parse({ op: "dispatch", crew: "worker", text: "raw", queue: "false" }),
  ).toEqual({ op: "dispatch", crew: "worker", text: "raw", queue: false });
  expect(
    parse({ op: "wait", taskID: "task_fixture", afterNoticeID: "1" }),
  ).toEqual({ op: "wait", taskID: "task_fixture", afterNoticeID: 1 });
});

test("portable recovery RPC stays nested-strict and excludes resume", async () => {
  const validate = CrewRecovery.methods.run.input["~standard"].validate;

  const input = {
    sessionID: "captain",
    request: { op: "inspect" as const, crew: "worker" },
  };

  expect(await validate(input)).toEqual({ value: input });

  for (const request of [
    resume,
    { ...input.request, extra: true },
    {
      op: "inspect",
      crew: "worker",
      requestStatus: { key: "fixture", extra: true },
    },
  ]) {
    expect(await validate({ sessionID: "captain", request })).toHaveProperty(
      "issues",
    );
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(recoveryRequestSchema)({
          sessionID: "captain",
          request,
        }),
      ),
    ).toBe(true);
  }
});

test("recovery acknowledgements retain field paths in native and Standard input", async () => {
  const operations = [
    [
      {
        op: "reset",
        crew: "worker",
        expected: {
          head: "a".repeat(40),
          fingerprint: "b".repeat(64),
          taskID: null,
        },
      },
      "acknowledgeDiscard",
    ],
    [
      {
        op: "abandon",
        taskID: "task_fixture",
        expected: {
          status: "uncertain",
          workerSessionID: "session",
          originCaptainID: "captain",
          inputID: "input",
        },
        reason: "inspected",
        key: "fixture",
      },
      "acknowledgeUnconfirmedStop",
    ],
  ] as const;

  const codec = CrewRecovery.methods.run.input;
  const decode = Schema.decodeUnknownResult(codec);

  for (const [request, field] of operations) {
    expect(
      await codec["~standard"].validate({
        sessionID: "captain",
        request: { ...request, [field]: true },
      }),
    ).toHaveProperty("value");

    for (const acknowledgement of [
      {},
      { [field]: undefined },
      { [field]: false },
    ]) {
      const input = {
        sessionID: "captain",
        request: { ...request, ...acknowledgement },
      };

      const parsed = decode(input);

      if (Result.isSuccess(parsed)) {
        throw new Error("Invalid recovery acknowledgement accepted");
      }

      const expected = expect.arrayContaining([
        expect.objectContaining({ path: ["request", field] }),
      ]);

      expect(settingsIssues(parsed.failure.issue).issues).toEqual(expected);
      expect(await codec["~standard"].validate(input)).toMatchObject({
        issues: expected,
      });
    }
  }
});

test("automatic evidence retains MissingTaskResult identity, code-point clipping and raw resume proof", async () => {
  const task: CrewTask = {
    id: "task_fixture",
    crewID: "worker",
    workerSessionID: "session",
    originCaptainID: "captain",
    originInputID: null,
    inputID: "input",
    status: "uncertain",
    result: null,
    released: 0,
    notifying: 0,
  };

  const input: ResultMessage = {
    id: "input",
    type: "user",
    time: { created: 1 },
    text:
      "Stargate task envelope: " +
      JSON.stringify({
        taskID: task.id,
        crewID: task.crewID,
        originCaptainID: task.originCaptainID,
        inputID: task.inputID,
      }),
    metadata: {
      [crewMessageMetadataKey]: {
        taskID: task.id,
        originCaptainID: task.originCaptainID,
      },
    },
  };

  let data: ResultMessage[] = [input];

  const api: ResultAPI = {
    message: {
      async list() {
        return { data, cursor: {} };
      },
    },
  };

  const signal = new AbortController().signal;
  await expect(readTaskResult(api, task, signal)).rejects.toBeInstanceOf(
    MissingTaskResult,
  );

  const underLimit = `a${"😀".repeat(32_000)}`;

  const final: ResultMessage = {
    id: "final",
    type: "assistant",
    agent: "worker",
    finish: "stop",
    time: { created: 3, completed: 4 },
    content: [{ type: "text", text: ` ${underLimit} ` }],
  };

  data = [final, input];
  expect(await readTaskResult(api, task, signal)).toBe(underLimit);

  const atLimit = `a${"😀".repeat(crewTaskTextLimit - 1)}`;
  data = [
    { ...final, content: [{ type: "text", text: ` ${atLimit}😀 ` }] },
    input,
  ];

  const clipped = await readTaskResult(api, task, signal);
  expect(Array.from(clipped)).toHaveLength(crewTaskTextLimit);
  expect(clipped).toBe(atLimit);
  expect(clipped.isWellFormed()).toBe(true);

  data = [
    final,
    {
      id: "wrong-resume",
      type: "synthetic",
      time: { created: 2 },
      metadata: {
        [crewMessageMetadataKey]: {
          taskID: task.id,
          sourceTaskID: task.id,
          originCaptainID: task.originCaptainID,
          resumeIdleAt: "invalid",
        },
      },
    },
    input,
  ];
  await expect(readTaskResult(api, task, signal)).rejects.toThrow(
    "A later input follows this task",
  );
});
