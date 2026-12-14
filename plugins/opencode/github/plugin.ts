import { Plugin } from "@opencode/plugin";
import { fromPromise } from "@opencode/plugin/promise/adapter";
import { Error as ToolError } from "@opencode/plugin/promise/tool";
import { effectObjectToolInput } from "../../../src/coordination/crew/input/tool-input";
import { CrewError } from "../../../src/coordination/crew/execution/state";
import { publishCrewCommit, signedCommitInput } from "./publication";

const plugin = Plugin.define({
  id: "stargate.signed-github-publication",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "stargate_crew_publish",
        description:
          "Publish staged files as one GitHub-signed commit on your current task's authorised feature branch. Stage the tested files and check out the authorised branch first. Set createBranch only to create a missing branch at local HEAD. After publication, fetch and inspect the returned SHA before synchronising local HEAD.",
        input: effectObjectToolInput(signedCommitInput),
        options: { codemode: false, permission: "stargate_crew" },
        async execute(input, context) {
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: {
              type: "tool",
              messageID: context.messageID,
              id: context.id,
            },
            action: "stargate_crew",
            resources: ["publish"],
            save: ["publish"],
          });

          try {
            return {
              content: JSON.stringify(await publishCrewCommit(input, context)),
            };
          } catch (error) {
            throw new ToolError({
              message:
                error instanceof CrewError
                  ? error.message
                  : "Signed publication unconfirmed; inspect remote state before retrying.",
            });
          }
        },
      });
    });
  },
});

export default fromPromise(plugin);
