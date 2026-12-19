#!/usr/bin/env bun
import { runCli } from "./app/cli";
import { start, startFailureMessage } from "./app/runtime";

const result = await runCli(process.argv.slice(2)).catch((error: unknown) => {
  // CLI helpers sanitize errors; never expose raw SDK or credential failures.
  console.error(
    error instanceof Error ? error.message : "Stargate CLI failed.",
  );
  process.exitCode = 1;
});

if (result?.command === "start") {
  try {
    await start(result.configPath);
  } catch (error) {
    // SDK failures can include tokens or prompts. Never echo their errors.
    console.error(startFailureMessage(error));
    process.exitCode = 1;
  }
}
