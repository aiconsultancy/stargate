import { spawnSync } from "node:child_process";

// Replay tokens for failures Tear has already found and shrunk. Each must still
// Reproduce its planted bug, so a broken model or runner fails `mise run test-tear`.
const pins = [
  {
    file: "tests/tear/gateway-delivery.tear.ts",
    test: "gateway-delivery",
    variant: ["--plant-bug"],
    token: "tpbt1_VFBCVAEBsxiADk5zZUMBAAANAAAAAEKMgoE",
    failure: "assert:ack-before-persist",
  },
  {
    file: "tests/tear/gateway-delivery.tear.ts",
    test: "gateway-delivery",
    variant: ["--bug-name", "rerun-on-delivery-retry"],
    token: "tpbt1_VFBCVAEBAxkeFdZKI4UDAAANAAAAAAAJDQAAAAAABw0AAAAA2rlZ6w",
    failure: "assert:cancelled-queued-ran",
  },
  {
    file: "tests/tear/session-isolation.tear.ts",
    test: "session-isolation",
    variant: ["--plant-bug"],
    token:
      "tpbt1_VFBCVAEBAxkeFdZKI4UEAAAQAAAAAAADEAAAAAAABhAAAAAAAAcQAAAAALqIMcU",
    failure: "assert:allow-overlap-pinned-session",
  },
  {
    file: "tests/tear/session-isolation.tear.ts",
    test: "session-isolation",
    variant: ["--bug-name", "requeue-uncertain-followup"],
    token:
      "tpbt1_VFBCVAEB2oQN9tTHx08EAAAQAAAAAAAGEAAAAAAACxAAAAAAAA4QAAAAAOfRLOY",
    failure: "assert:requeue-uncertain-followup",
  },
];

let failed = 0;

for (const pin of pins) {
  const args = [
    "--no-install",
    "tear",
    "test",
    pin.file,
    "--test",
    pin.test,
    ...pin.variant,
    "--replay",
    pin.token,
    "--twice",
  ];

  const result = spawnSync("bunx", args, { encoding: "utf8" });
  const output = `${result.stdout}${result.stderr}`;

  const reproduced =
    result.status === 1 &&
    output.includes("reproduced the failure") &&
    output.includes(pin.failure);

  if (!reproduced) {
    failed++;
    process.stderr.write(
      `pin ${pin.token} no longer reproduces ${pin.failure} (exit ${result.status})\n${output}\n`,
    );
  } else {
    process.stdout.write(`pin reproduces ${pin.failure}\n`);
  }
}

if (failed > 0) {
  process.exit(1);
}
