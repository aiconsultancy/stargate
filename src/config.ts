export { type BackendConfig, backendSchema } from "./backends/config";

export { secret } from "./lib/credentials";

export {
  agentDispatchDefaults,
  agentDispatchSchema,
  agentDispatchTarget,
  botSchema,
  checkInTarget,
  claudeBackendSchema,
  claudeToolNames,
  codexBackendSchema,
  configSchema,
  defaultAllCallWords,
  effectiveIrcConfig,
  ircFeatureDefaults,
  ircFeedbackDefaults,
  ircSchema,
  loadConfig,
  piCrewBackendSchema,
  piDurableBackendSchema,
  pinnedSessionIDs,
  registrationIds,
  reloadConfigSchema,
  teamsSchema,
} from "./config/composition";

export type {
  AgentDispatchConfig,
  BotConfig,
  Config,
  EffectiveIrcConfig,
  IrcConfig,
  TeamsConfig,
} from "./config/composition";
