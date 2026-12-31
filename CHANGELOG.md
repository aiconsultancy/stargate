# Changelog

## Unreleased

### Feature flags

- New flags: `team.humanControlled`, `subspaceAgents.channelStatus`, `irc[].checkInRear` and the fleet plugin option `ircTimers` (all off by default), `usageGuard.snapshotFile`, `usageCollector.enabled` and `fleetControl.history.enabled`, each off by default, and `agentDispatch.readyOfferParentId` and the GitHub App registry settings `mergeTarget`, `crewCheckout` and `trustedRemoteAuthors` (all unset by default), and `irc[].engineerProbe` (off when absent).
  - `irc[].engineerProbe` answers the Chief Engineer's private round-trip probe; see [IRC](docs/irc.md#chief-engineer-probe).
  - `subspaceAgents.channelStatus` enables [signed ship and Starbase updates](docs/subspace-agents.md#channel-status) without posting in chat. When the current briefing is missing or generated, Stargate can queue one initial reporting turn through the officer’s bound IRC registration and channel. Ordinary work can supply the report first. Routine checks update the check time without another model call or a duplicate report.
  - `agentDispatch.readyOfferParentId` optionally limits Ready issue offers to
    the direct children of one tracker.
  - On Linux, `usageGuard.snapshotFile` lets the guard use verified local quota
    observations while continuing to evaluate configured native Codex receipts.
  - `usageCollector.enabled` lets `stargate usage collect` publish observations
    under the proxy user on Linux. Set it in the standalone collector file with the
    provider selection and optional plugin ID allow-list.
    See [collector setup](docs/usage.md#collect-quota-under-the-proxy-user).
  - `fleetControl.history.enabled` opens a read-only history socket for the
    registration's pinned OpenCode engine.
  - GitHub App registry entries can select an exact protected squash-merge target. Existing `mergeCheckout` entries still use their repository’s default branch.
  - `crewCheckout` opts a repository into signed crew publication via a separately installed OpenCode plugin.
  - `trustedRemoteAuthors` lets local captains squash-merge PRs from another fleet's captain Apps in one repository, matched on App login and bot user ID. See [agent profiles](docs/agents/agent-profiles.md).
  - `team.humanControlled` keeps [human-controlled ships](docs/agent-dispatch.md#human-controlled-ships) under direct operator control. Captains can inspect and relay messages without assigning work or waking sessions.
  - `team.crew[].scheduling` defaults to `shared`. Choose `human` to reserve a worker for explicit requests. `agentDispatch.humanDirectedCaptains` defaults to no exclusions and keeps listed captains out of automatic Ready offers.
- Default changes: Fleet status now includes up to 50 configured crew and project combinations on every ship. Interactive rosters keep the 20-row page. Upgrade the gateway and OpenCode plugin together. Human control defaults to off.
- Enabled by default: none.

### Changes

- An officer with nothing new to report renews its channel status with one request a minute instead of three, and makes the full check every fifth minute and after any change, refusal or error. A renamed officer, ship or fleet can take up to four more minutes to be noticed. See [channel status](docs/subspace-agents.md#channel-status).
- When an agent ends an answer with `[[stargate:silent]]` on a line of its own, Stargate posts the answer without that line. Before, people saw the directive as text at the end of the message.
- A captain whose OpenCode engine accepts connections but never answers no longer stops the fleet overview. `GET /api/fleet` and `GET /api/v1/fleet` read every officer together and give each 2.5 seconds, then answer with every ship: a stuck one with `crew: null` on `/api/fleet`, or `available: false` and its `error` on `/api/v1/fleet`, without `overviewStale`. Before, `/api/fleet` answered 504 after 20 seconds and `/api/v1/fleet` 500 after 19, so the installer's readiness check stopped the new gateway.
- During a maintenance drain, saved replies are delivered even when an earlier queued job in the same conversation is held, instead of waiting for the drain to end. A saved IRC reply that cannot be delivered right now, because the client is out of the channel or not connected, stays saved while the drain holds, as it would behind a held job. Such a reply counts as running work, so it can keep the drain busy until its deadline.
- Tracker replies can wake assigned captains without enabling Fleet Audit. Reply notifications remain off by default.
- Update the pinned Bun runtime and `@types/bun` to 1.5.0, and enforce `engines.bun` on gateway startup, unit installation, and release staging. Existing Linux systemd installs must install Bun 1.5.0 (`mise install bun@1.5.0`) and repoint their gateway and maintenance units before upgrading; see [Upgrading Bun](docs/maintenance.md#upgrading-bun).
- Officers can publish and maintain signed channel briefings during ordinary work. Unconfirmed status stays visible and interrupted submissions retry without extra reporting turns.

- The GitHub officer tool can close unmerged pull requests opened by its App.
- Captains can reserve crew for human-directed work and hand off staged
  interactive edits for signed publication. An optional hand-off binds a
  request to its session, branch, HEAD and workspace fingerprint. Retrying
  the same request points back to the existing task.

- IRC retries OpenCode history when a later turn appears before a request's
  own answer. Empty turns no longer add a placeholder message to chat.
  Eligible notices report delayed and empty replies. Quiet registrations
  and servers without message tags omit both notices. If history stays
  incomplete, the shared cursor can move on after 30 seconds.
- Captains can schedule a durable command-channel check-in. A missed acknowledgement wakes the rear admiral once after ten minutes.

- An IRC registration with Fleet Control can serve bounded OpenCode history over
  a private Unix socket. Configure the crew history connector to use that socket
  for `stargate_history`, task result recovery and reconciliation inspection.
  The socket supports native automation session IDs and returns fixed error
  bodies. It serves all sessions on the registration's pinned engine, including
  sessions from other registrations, crew and participants that share that engine.
  Stargate checks socket group separation across officers. Operators can assign
  separate engines to keep officers' histories apart.
  See [history socket setup](docs/fleet-tools.md#enable-the-history-socket).
- Keep native Codex quota evaluation running when the guard rejects a snapshot.
  The collector protects its configuration and management key from path and file
  aliases. Direct and collector reads mark plugin balances unavailable when
  the provider's full account set would exceed the 20-account polling limit.
- Within one MCP server, officer preview calls for the same name run in arrival order.
  A withdrawal can no longer reach the broker before an earlier publish of
  that preview. Waiting calls hold no execution slot, are limited to 8 per
  preview and 64 in total, and can be cancelled before they start. See
  [attachments](docs/attachments.md).

## 0.57.0

### Feature flags

- New flags: `backend.quotaNoticeAfterMs`, `access.replyToDeniedRequests`, `projectChatAccess` and Teams `access.projectOnly`, each off by default.
  - `backend.quotaNoticeAfterMs` enables OpenCode usage-limit notices for
    Slack and Teams.
  - `access.replyToDeniedRequests` enables fixed permission replies for Slack
    and Teams.
  - `projectChatAccess` uses an external API for typed project requests in
    configured Slack and Teams direct conversations.
  - Teams `access.projectOnly` uses project chat as the registration's only
    authority for requests.
- New settings: Teams project chat routes accept `conversationKind: "groupChat"` and `handler: "agent"`, leaving existing routes unchanged.
  - Routes with `conversationKind: "groupChat"` use the project's API
    permissions for verified mentions of the bot and send replies to the
    requesting member. Existing routes keep their direct-chat behaviour.
  - Routes with `handler: "agent"` let verified Contributors and Viewers use
    the registration's agent in the group. The setting is off by default.
- Default changes: none.
- Enabled by default: none.

### Changes

- The optional `repos` officer tool (`stargate_repos` when an installer
  registers its MCP server as `stargate`) lists the repositories a fleet works
  on and checks one out or removes it through an operator-owned action on a
  per-officer socket. It is off until an installer registers it.
  See [agent profiles](docs/agents/agent-profiles.md#repository-tools).
- The `stargate_serve` officer MCP server answers up to eight calls at once,
  instead of one at a time, as the repository refresh server already does.
- The repository refresh broker stops a timed-out policy command and anything
  it started: SIGTERM to its process group, then SIGKILL 5 seconds later.
- Each Teams message queued as a job logs one info line with the job, the
  attachments Teams sent by kind, and the images, documents and library files
  Stargate kept, without file names, links or text. When the gateway fails to
  download or check a turn's files, or to extract text from its Office files,
  before submitting its prompt to the backend, it logs the job and the failed
  step as a warning. See
  [Teams](docs/teams.md#attachment-intake-log).

- In a Teams channel or group chat, including a shared project chat with the
  agent handler, an edit that contains a mention of the bot can start work for
  that registration's agent. Editing a message the same registration and
  backend already queued starts nothing. Edits are ignored in the design review
  chat, are not forwarded to participant registrations, and get no permission
  denial or project chat refusal or outage reply at intake. An edit can still
  start work after such a reply to the original message, for example once an
  outage has passed.

- Agent dispatch pauses pick-up requests and offers while an issue waits
  on a person. Assignment handoffs stay paused across restarts and
  reassignments. A fleet operator can resume an unchanged assignment.

## 0.56.0

### Feature flags

- New flags: none.
- Default changes: none.
- Enabled by default: none.

### Changes

- The shared officer file tool can read issue attachments through a configured
  tracker reader for Slack, Teams and IRC file replies.

- OpenCode reads Word paragraphs and Excel cell values from attachments in
  Slack, Teams and IRC.

## 0.55.0

### Feature flags

- New flags: Slack `bots[].participants` and Teams `teams[].participants` enable restricted conversation sessions and access to eligible decision approvals. Both are off by default. Review-only issue intake is separately opt-in with `participants.issueIntake`.

- `stargate_serve` Cloudflare hosting is opt-in via `broker-cloudflare`. Existing brokers continue to use local storage.

- New flags: Teams `designReviews.approvalCards` adds interactive design approval controls.
  The default is off.
- New flag: `agentDispatch.morningSummary` schedules a short Starbase briefing
  at 08:30 in the gateway's local timezone. The default is on when the rear
  admiral has the dispatch API connection and a Starbase channel.
- New flag: `agentDispatch.assignmentRequests.commentReplyWake` wakes the
  assigned captain when a human replies to an issue comment. The default is off.
- Default changes: assigned-work reminders wait 24 hours between requests.
- Enabled by default: `agentDispatch.morningSummary` on eligible rear admirals.

### Changes

- Assigned work gets at most three requests before Stargate asks the rear
  admiral to review it. Captains can report a blocker to pause reminders and
  a fleet operator can resume the current captain's pause. Dispatch scans
  open assignments and recent closures, rechecks waits in bounded batches,
  and holds individual issues for retry when their decision read fails.
  Linked proposals with missing routing details hold dispatch until resolved.
  Issue reply wakes ask the captain to respond on the issue when the reply
  asks a question or changes the work.

- Slack decision cards direct choices that require notes to Subspace Decisions.

- The crew plugin accepts up to 16 additional projects, up from 8. The limit
  of 50 member contexts is unchanged and is reached first for a crew of three
  or more: a crew of three can use up to 15 additional projects and a crew of
  four up to 11 ([docs](docs/crew-coordination.md#optional-additional-projects)).

- The morning fleet briefing can also post to a configured Slack channel or
  Teams conversation using the completed Starbase reply.

- Fleet Audit records confirmed Teams and Slack decision outcomes from the
  matching pinned fleet session.

- Teams design approval cards show the recorded outcome in place of the
  buttons and keep the screenshot previews and mock-up link.

- The morning briefing starts a rear admiral turn only when Stargate finds
  fleet activity in the preceding 24 hours. Quiet days receive a fixed post.

- Teams design approval cards include screenshot previews and the mock-up
  link in one message. The feedback field opens when requesting changes.

- Fleet Audit links to confirmed ship-channel assignment requests from the
  rear admiral. The audit entry carries no captain mention.

- Crew diff lists retain about one page of patch text at a time. Unreadable
  untracked files stay visible, and the ship event's Git fingerprint matches
  the diff fingerprint for the same checkout state in each mode.
  A missing target for `origin/HEAD` no longer hides the checkout's Git state.

## 0.53.0

The shared officer file, repository refresh and GitHub tools run on Bun. Update
existing file registrations to `scripts/officer-files.ts` after installing the
reviewed Stargate dependencies. See [attachments](docs/attachments.md).

The optional `stargate_serve` officer MCP server publishes and withdraws static
mockups from a fleet's preview service. Standalone Stargate leaves it off.
It accepts a dedicated HTTP origin for fleets that serve previews over a
private network. Existing HTTPS and loopback origins remain supported.

Fleet tools called in a turn the gateway is not running for an IRC or linked
Teams conversation, such as one woken by a crew DM or crew completion, now say
so and suggest a workaround, instead of "Fleet operation unavailable; raw
details withheld." A cross-ship `stargate_dm` also says when IRC cannot
confirm that the recipient captain is online, or when this gateway is not
connected to IRC. See [fleet tools](docs/fleet-tools.md).

### Feature flags

- New off-by-default follow-up flags: the crew plugin's `completionWake`
  wakes pinned captains on verified crew results, and the fleet plugin's
  `deferredResults` enables deferred fleet replies. Teams `followUpTimers`
  and fleet plugin `timers` enable one-shot follow-ups.

- `agentDispatch.decisionOutcomeDms` enables decision-outcome DMs to recording
  captains when Subspace serves the outcome feed. The default is off.
- `agentDispatch.decisionRelay` optionally gives those DMs a separate Unix
  relay. When omitted, decision delivery uses the usual connection. The
  officer-tools contract advertises `decisionOutcomeDms: 1` for installers.

- New off-by-default Teams options: `attachmentFileHosts` enables document
  receipt from exact tenant SharePoint hosts in personal chats.
  `access.allowUnmentionedConversations` allows messages without a bot mention in explicitly
  listed conversations.
- `access.allowInstalledConversations`, off by default, lets a rear admiral
  answer verified mentions in Teams conversations where the bot is installed.
- Default change: channel and group-chat messages require this bot's @mention.
  Incoming activities must identify this registration's Teams bot recipient.
  Teams quoted previews provide untrusted context for admitted requests.

- Default change: Teams registrations enable `livePresence` by default. Set it to
  `false` to disable typing and work-in-progress updates.
- Teams registrations accept incoming screenshots by default. Set
  `incomingImages: false` to turn off their download.

- New flags: `usageGuard.enabled`, default off. OpenCode captain peer DMs require the fleet plugin option `peerMessages` (default off) and an explicit gateway grant.
- Default changes: the `stargate.crew` plugin's `feedbackEnabled` option changes
  from off to on for pinned teams. Submit and captain review still require
  separate native permissions.
- Enabled by default: `feedbackEnabled` for pinned teams. Set it to `false`
  in the plugin options to disable the private feedback inbox tools.

- Clearer fleet tool refusals add no flags and change no defaults.
- Crew names and officers' Fleet API sockets add no flags and change no
  defaults. Officer sockets require `subspaceAgents`, which remains off by
  default.

- No new flag: the Fleet API route `/api/v1/agents/{id}/activity` is on
  whenever `api` is configured, by the owner's decision. It serves OpenCode
  officers' recent turns, including tool input and output, errors, reply and
  reasoning text, unredacted and untruncated. The gateway feature
  `api.agentActivity` reports it.

- No new flag: `/api/v1/agents/{id}/activity?request=<msgid>`, optionally
  with `&channel=<channel>`, returns an officer's retained turns that answer
  an IRC message. Every turn, in snapshots and `agent-activity` events, lists
  its IRC `requests`. The jobs and IRC burst tables each gain one nullable
  column; requests queued before the upgrade are not backfilled.
  `api.agentActivity` covers both.

- No new flag: `/api/v1/events?agent=<id>` streams an officer's turn changes
  as `agent-activity` events on the same terms, within the existing eight
  streams and 256 KiB per viewer; `api.agentActivity` now covers the event
  too.

- No new flag: Claude Agent SDK officers now appear in Fleet API turn
  activity, with live reasoning, tool calls and results, linked child turns,
  and the query's usage, result errors and result-only reply text. With the
  Fleet API configured, Claude officers run with partial messages and
  forwarded subagent text. Their changes use the same `agent-activity`
  stream as OpenCode; IRC request links and root turn stream subscriptions
  include the whole family. The snapshot identifies details the SDK cannot
  provide.

- No new flag: `/api/v1/ships/{id}/crew/{member}/activity` and
  `/api/v1/events?crew=<id>/<member>` serve OpenCode crew members' worker
  turns on the officer route's terms, unredacted, whenever `api` is
  configured, for captains (a rear admiral answers 404). Each turn names
  the crew task it answers when attribution is proven, or null. The gateway
  feature `api.crewActivity`, on by default, reports them. The crew plugin
  gains the read-only `crewTurns` RPC, which lists every configured member
  with whether its current backend is collected; an older plugin reads as
  not collected. A turn is one execution of the worker session: native
  starts and settlements apply in their session's durable order, so a
  replayed or late one changes nothing, and a start after a missed settle
  ends the previous execution, including messages still waiting. Output
  proven to answer a task before it is placed never appears under another
  task; a message placed before its owner is proven stays where it joined,
  and a message first seen after its execution settled joins it only when
  its durable sequence falls between that execution's witnessed start and
  settlement, never a missed settle's inferred end
  ([residuals](docs/api.md#crew-activity)).
  Placed frames are released at once, and a placed message is remembered
  apart from the 64 waiting ones while its turn is running or retained, so
  that its later output, a retry included, never opens another message.
  Only messages no longer known count against a bound of 1,024 per worker
  session, and their later output is dropped while that bound retains
  them; a safety ceiling of 16,384 known messages forgets the oldest
  and counts it. An unknown message's first frame always opens it. An
  evicted turn is forgotten on any eviction path, and changes to a settled
  turn are measured once per 150 ms batch, and before any turn begins or
  ends; a child whose parent that drain evicts is admitted unlinked, as a
  root with its family's requests. A watch scoped to the evicted root follows
  children admitted unlinked and their descendants while it stays open.

- Fleet API crew diffs: none. `/api/v1/ships/{id}/crew/{member}/diff` and
  its `/file` route are on whenever `api` is configured, by the owner's
  decision, an exception to the flag rule for large features. They serve
  crew worktree patches and file bytes unredacted; the gateway feature
  `api.crewDiffs` reports them. A crew member's `git` gains `fingerprint`.

- Unmasked Fleet API crew text: none. By owner decision this behaviour change
  ships without a flag, an exception to the flag rule for large features.

- No new flag: OpenCode officer and crew activity follow proven sub-sessions
  after the root returns. Crew descendants inherit their root's verified
  task, including late attribution. A turn whose observation is lost may
  end `cancelled` with `lost: true`; no new status is introduced.
  If early child frames overflow the in-memory buffer, Stargate recovers
  durable content from the native log or marks the gap `unavailable`.
  By owner decision this ships without a flag, an exception to the flag
  rule for large features.

### Changes

- Fleet API Git state: when `HEAD` cannot be read again after a good status
  read, both the captain's and the gateway's readers now treat it as a
  possible move. They report `Git state unavailable.` without caching it, so
  the next read tries again instead of repeating the failure for 15 seconds.

- Claude Fleet activity shows a stopped reply preview only once when the
  query result repeats it exactly.

- The crew plugin now refuses, at load and with a message naming both
  counts, a team whose configured crew members times project contexts (the
  default plus each project) exceed 50, also with no projects configured;
  before, a single-project crew of more than 50 loaded and then failed its
  history, Git and `crewTurns` reports. More than 8 additional projects is
  now refused with its own message
  ([docs](docs/crew-coordination.md#optional-additional-projects)). The
  `crewTurns` report is bounded by the same limits: at most 50 members, 50
  peer sessions and 50 × 17 tasks.

- In Fleet API turn activity, an officer's settled family that a late change
  takes over the eviction budget is now evicted at the end of the change's
  150 ms batch, or sooner, rather than at once. Late changes are measured
  once per batch, as for crew turns. A turn that begins or ends first has
  the pending batch evicted against the turns as they were, so a late change
  that takes one family over the budget no longer evicts an older one that
  fits.

- OpenCode child activity keeps a durable replay fence after evicted session
  history is compacted, so a replayed execution cannot spend a new subagent
  call's proof or take the place of its fresh transcript.
- A foreign writer ending no longer discards buffered OpenCode child activity
  before native ancestry is known. An exact, matching witness can still show
  a detached transcript after the parent's dashboard turn has been evicted.

- Teams sends pasted screenshots to the model. The gateway accepts PNG, JPEG, GIF
  and WebP sources up to 10 MiB and prepares inline image previews for replies.
- Officers can prepare issue attachments, existing chat uploads, staged files
  and new text documents with the optional file publishing tool.

- Attach Subspace chat uploads to admitted IRC requests through the addressed
  officer's existing signing proxy. This uses `subspaceAgents` and adds no flag.

- Add the usage guard for rear admiral quota notices in each ship channel
  and provider-specific cutoffs on new crew turns.

- Reorganize source code into bounded slices. Chat features live in `src/chat/`,
  and Fleet dispatch lives under `src/coordination/fleet/dispatch/`.
- Move the OpenCode plugin entry points to `plugins/opencode/`. Crew still
  loads from the repository root. For Fleet, use `plugins/opencode/fleet/`.
  Migrate existing `src/fleet/` configurations before the temporary shim is
  removed. Configure only one Fleet package path.

- In IRC, a top-level channel request to a captain starts a thread. Enrolled
  humans can continue the thread without naming the captain again.
- The Fleet API can read Crew Git state through the captain's Crew plugin.
  After you update the plugin, Git state and pull request lookup work even if
  the gateway cannot read the captain's home directory.

- Let a fleet's officers and their crew read the whole fleet's Fleet API,
  read-only and without the fleet token ([docs](docs/api.md#officers)). The
  gateway with `subspaceAgents` enabled serves `GET` and `HEAD` for the four
  Fleet API routes on `fleet-api.sock` in each officer's socket directory (mode
  `0660`, the directory's group), with or without the `api` listener, using
  officers' own read and stream slots. `stargate fleet request [--socket
  PATH] /api/v1/...` reads it. A `socketPath` named `fleet-api.sock` is
  refused, and start-up stops, naming both, if another configured socket is
  at that path. Fleet Control's `fleet.sock` may share the directory.
- Fleet API v1 reports crew task text and Git branch and base names as the
  crew wrote them, without credential redaction or `[checkout]` path
  replacement. Ship detail and the `ship` event show task text unredacted
  within the 180/80/400 character limits; the crew member route adds no limit.
  Subagent titles and pull request titles are also shown as written, cut to
  180 characters.
- The crew plugin stores crew task text raw, up to 64,000 code points per
  field. The Slack crew command, health, the operator dashboard and the crew
  status tool still show masked and bounded text. The fleet status RPC takes
  `taskText: "unredacted"` (raw within 180/80/400, optional member filter)
  or `taskText: "full"` (raw up to 64,000, one member) and
  echoes the mode in its answer. The Fleet API asks for `unredacted` for ship
  detail and event sampling without a member filter, and `full` for the crew
  member route; nothing else asks. A current plugin that misses the crew
  deadline reports crew status as unavailable. Fleet API text fields keep
  control and bidirectional formatting characters; clients that print them
  must escape them.
- Fleet API v1 crew detail includes `taskText: "full"` when it returns the
  complete stored task text, or `"preview"` on officer sockets and after a
  legacy plugin fallback. Only `"full"` confirms completeness to a client.
- Crew activity keeps the first 64,000 code points of the assignment summary
  and the last 64,000 of progress. For multi-project dispatches the assignment
  is validated on its own before Stargate adds the project preamble; the
  full task view contains the assignment without that preamble.
- Only the initial fleet status request can establish that a plugin lacks
  the method. Stargate treats `taskText` as unsupported, for a minute, only
  when the re-ask without it succeeds. A failed re-ask makes the read
  unavailable and counts as one task text failure, as does a task text read
  ended by its crew deadline. A disconnect counts nothing, even if the plugin
  ignores the abort and Stargate later abandons the probe. A re-ask answered
  after the deadline caches nothing. A member ID the plugin's schema rejects
  is never sent to it. The crew member route answers 404 when admitted, or 503
  when every HTTP read slot is busy.
- Progress longer than the stored 64,000 code points keeps its ordinary
  (redacted) view masked from the uncut text, in a new nullable
  `member_activity.maskedProgress` column, so a credential the cut splits stays
  masked. The full view still shows the raw last 64,000 code points. Pi crew
  members buffer up to twice that before the final storage cut. Shorter
  progress and legacy rows are still masked on read.
- Officers' Fleet API sockets show crew task text as the crew plugin's
  ordinary view: redacted, control characters stripped and bounded to
  180/80/400 in ship detail, the `ship` event and the crew member route.
  Only the operator listener asks for `unredacted` or `full`. Officers have
  their own crew sample, so the fleet status RPC is read once per backend
  per poll while one listener has clients and twice while both do. The two
  lanes never queue behind each other. A backend has at most two fleet status
  RPCs in flight in steady state and four at worst, when each lane has one
  current probe and one abandoned read still draining. Neither listener's
  sample falls back to the other's.

- Let a crew member's `name` differ from its ID in the crew plugin's team
  ([docs](docs/agents/default-opencode.md)), so a fleet can name `claude-1`
  Kestrel. The ID still keys the member's state, tasks, sessions, worktree and
  branch, so renaming keeps them. Crew names must be unique in the team,
  ignoring case, and differ from the captain's name, other members' IDs,
  `captain` and `all`. A captain's name must still match its ID.

## 0.45.0

### Feature flags

- New flag: OpenCode `stargate.crew` plugin option `feedbackEnabled` defaults
  off. It enables the private ship feedback inbox for pinned teams. Submit
  and captain review require separate native permissions.

- New flag: `subspaceAgents.enabled`; the whole `subspaceAgents` section is
  absent by default, and absent or off loads nothing, creates no file or
  socket and makes no request. When on, the gateway holds one key and
  certificate per officer, enrols it with the Subspace API and signs each
  officer's API requests on that officer's Unix socket.
- New flag: `agentDispatch.enabled` defaults off. When on, the rear admiral's
  IRC gateway polls the Subspace API, tells a captain about an issue assigned
  to it and offers issues flagged _Ready for agents_ to the fleet's captains
  in turn. Off starts no dispatcher, opens no ledger and makes no API request.
- New flag: `bots[].cronjobs.advanced` defaults off. It enables quota-event
  triggers, per-job model evaluation, one-off jobs and optional crew arbitration.
  Existing clock schedules retain their current behaviour when it is off.
  Cron list and remove now cover every destination for the bound bot, including
  DMs, unless explicit destination filters are supplied. Configuration drift
  returns an error instead of a misleading empty inventory.
- New flags: Teams `livePresence` defaults off. IRC `features.fleetTyping`
  defaults on. Fleet `api.pullRequestRepositories` enables pull request lookup
  only for bound checkouts and defaults to no bindings.
  HTTP notification inputs `notify.adapters.<name>.enabled` default off
  and require Unix API mode when enabled.
- Default changes: IRC `features.liveProgress` defaults on.
  `features.questions` defaults on for OpenCode registrations with enrolled
  humans. `features.crewQuestionHandoff` defaults on for pinned OpenCode IRC
  registrations. An unspecified crew plugin `team.questionGateway` uses
  handoff while the owning gateway is polling. Paired crew questions default
  on when the captain's per-agent question settings are absent.
  Pinned crews using a writable `team.historyAPI` without a polling IRC gateway
  must set `team.questionGateway: false` to retain direct native questions.
  When enabled questions lack the required gateway, Stargate logs the wait
  once per plugin location.
- Enabled by default: IRC live progress, fleet typing, native questions for
  supported registrations, and paired crew question handoff. Background
  question alerts still require a configured `questionOperator`.
- Teams waiting phrases: none. They use the existing Teams `livePresence`
  flag and `waiting` settings; no flag is added and no default changes.

### Changes

- Add optional Subspace API agent identity
  ([docs](docs/subspace-agents.md)). `stargate subspace enrol` gives each
  configured officer a private Ed25519 key and self-signed certificate and
  enrols it with a one-time fleet enrolment token; `--rotate` replaces it and
  reports the old fingerprint. Each officer's socket forwards `/api/v1/` and
  `/mcp` requests with a fresh agent token signed by that officer's key.
  `stargate subspace mcp` is a stdio MCP bridge for harnesses and
  `stargate subspace request` a REST call; Claude officers get the bridge
  automatically.
- Add optional agent dispatch for a fleet's rear admiral
  ([docs](docs/agent-dispatch.md)). It polls the Subspace API outbound only
  (default every 120 seconds) with the rear admiral's bearer token from
  `agentDispatch.api.tokenEnv` and optional private-access headers from
  `api.headersEnv`. Captains answer offers with the new `fleet_answer_offer`
  fleet tool, sent as an IRC reply carrying `+stargate/dispatch`, counted only
  from the asked captain's account. Offers time out after 300 seconds; rounds
  repeat after 1, 3, 6 and 12 hours, then the rear admiral comments and clears
  the flag. A durable ledger survives restarts. Only the rear admiral's
  dispatch requests, recognised from the captain's `fleetControl.targets`
  entry with `role: "rear_admiral"`, are never dropped by the IRC peer turn
  limit; they still count towards it.
- Show the shared waiting phrases with the bot's display name in Teams live
  presence instead of the generic “Thinking” and “Working” labels. They follow
  `waiting.delayMs`, `waiting.intervalMs` and a captain's waiting override,
  rotate only on the existing presence refresh, and stop with the turn.
  Specific stage labels are unchanged.
- Add durable quota-reset and quota-threshold cron events without model polling.
  Retain immutable model/arbiter choices, suppress ignored output and remove
  one-off jobs only after a successful run. Refuse configuration/namespace drift
  in cron controls rather than returning an empty list while old jobs run.
- Deliver Claude MCP configuration over stdin after checking the CLI version.
  Known older CLIs use explicit argv delivery with a safe exposure warning;
  unknown versions and failed probes stop the turn before the SDK starts.
- Tag IRC fleet request progress notices with a fixed stage and the triggering
  message ID. Publish terminal stages from confirmed gateway outcomes.
- Reserve addressed IRC `status` in registrations with enrolled humans for
  checking the original request. Disable live progress to use addressed
  `status` as an ordinary message.
- Isolate Fleet API Git status from checkout configuration and bound primary
  and shared indexes before Git loads them. Use copy-on-write index snapshots
  where supported on Linux and give snapshot preparation its own deadline.
  Recheck HEAD after the ahead/behind comparison. Clean up Git snapshots in
  the background and sweep stale directories on startup. Report Git state
  unavailable if the temporary snapshot fallback is inside the checkout.
  Cache a checkout's own timeout for 15 seconds and a timeout spent mostly
  waiting for a read slot for one read deadline (two seconds).
- Look up Fleet pull requests only for checkouts bound to a GitHub repository
  in `api.pullRequestRepositories`. Require the PR head to belong to the
  bound repository. Unbound checkouts leave PR state unknown.
- Keep recent crew samples usable during slow refreshes and wait for the
  shared crew read when no recent sample is available. Adapt the OpenCode
  fleet probe deadline for slower captains and back off after repeated failures.
- Retry stalled Fleet API reads after a hard cap with at most one abandoned
  read per slot. Serve cached metrics when fleet HTTP enrichment times out and
  publish fresh host samples when ready within one second, falling back to
  the latest sample during slower refreshes. Retained ship details
  report captain unavailability immediately and preserve the last successful
  crew data and sample time.
  Availability transitions supersede older detail reads. Recovering ships
  wait for fresh detail when no successful sample is cached. Replacement
  backends get independent detail read slots. Retained overviews are marked
  stale and close event streams on expiry after 75 seconds. Host and heartbeat
  frames continue while a new overview is pending. Configuration reloads
  invalidate cached crew samples and keep in-flight reads for unchanged
  backends, including Fleet HTTP requests. Requests already waiting for crew
  data continue to wait for the shared read after reload clears their fallback.
  Event streams discard in-flight overviews when the roster or a ship's
  backend identity changes.
- Publish lightweight `ship-sampled` events when only the ship detail
  timestamp changes. Preserve the observation time when a crew sample is reused.
- Publish Fleet events when gateway metadata changes, including when the OpenCode
  version first becomes available.
- Add private authenticated HTTP notification ingestion, atomic durable outbox
  admission and literal Slack delivery without agent work. Freeze physical
  destinations and audiences, recheck current access and echo policy, and
  retain store ownership through send settlement or process termination.
  See [notification ingestion](docs/notification-ingestion.md).

## 0.41.0

### Feature flags

- New flags: `bots[].slack.inboundReactions` delivers listed reactions, and
  their removal, on this bot's Slack messages to its session. IRC
  `questionOperator` enables private handling of background questions on a
  pinned captain with `features.questions`. IRC `features.liveProgress`
  enables event-based request notices and status. IRC
  `features.crewQuestionHandoff` and crew `team.questionGateway` route native
  crew clarifications through the owning gateway. `api.listen: "unix"`
  selects a private mode-0600 Fleet socket instead of TCP; omitted `api`
  still defaults to off, with no `enabled` alias. All default off.
- Default changes: none.
- Enabled by default: none.

### Changes

- Route admitted people's thumbs up, thumbs down, tick, cross and eyes
  reactions as conversation input, without interpreting their meaning.
  Slack app owners must grant `reactions:read` and `users:read`, and subscribe to
  `reaction_added` and `reaction_removed` before enabling the flag.
- Serve Fleet through one bounded HTTP host, preserving private TCP access,
  operator authentication, CORS and streamed events. Add the exclusive private
  Unix mode and internal exact-route contract. Notification routes are not yet
  wired. See [Fleet API](docs/api.md).
- Harden Fleet API Git reads against checkout-configured commands.
- Report Fleet API task outcomes that complete between event polls.
- Look up pull requests by head branch, keep cached results on refresh
  failure, and suppress PR activity when the previous lookup was unknown.
- Label the Fleet API's data filesystem `data` in disk metrics.
- Require an explicit Fleet API CORS origin for Windows WebView2 Spaces.
- Reuse crew status across Fleet API event frames and avoid repeated
  unsupported status calls on older OpenCode plugins.
- Keep Fleet API overviews and healthy ship details streaming when another
  ship's detail read fails, and mark retained detail as stale.
- A git checkout of a release now reports its `vX.Y.Z` tag at HEAD as the
  Fleet API's `gateway.version` when it has no `.stargate-release.json`.
  Fetch the tag, not only the commit. Other source checkouts still report the
  package version.
- Report OpenCode turn progress in IRC and flag earlier pending questions
  before submitting a new request.

## 0.40.1

### Feature flags

- New flags: none.
- Default changes: none.
- Enabled by default: none.

### Changes

- The Fleet API's `gateway.version` reports the installed release's version
  from `.stargate-release.json`, not the package version, which stays at
  `0.1.0`. Source checkouts still report the package version.

## 0.40.0

### Feature flags

- New flag: the top-level `api` object enables the Fleet API (default **off**).
- Default changes: none.
- Enabled by default: none.

### Changes

- Add a private-network, read-only Fleet API with bearer authentication,
  host metrics and streamed fleet events for Subspace. See the
  [Fleet API setup guide](docs/api.md).

## 0.39.0

### Feature flags

- New flags: `maintenance.drain.enabled` (default **off**), with
  `maintenance.drain.deadlineMinutes` (default **10**, range 1–1440).
- New flags: `slack.steerThreadFollowUps` and
  `irc[].features.steerThreadFollowUps`, both default **off**. They deliver
  same-thread follow-ups to a running OpenCode turn as steering input.
- Default changes: IRC's peer-turn limit rises from 5 to 30 per receiving
  connection and conversation in a rolling hour.
- Enabled by default: none.

### Changes

- Opt-in maintenance restart drain: queue a passive notice for captains and
  crew, hold new work in existing durable queues, wait for idle or the drain
  deadline, report stragglers, and queue restart completion context before
  resuming. Maintenance reports and `/health` show the drain state. No host
  enables this flag automatically; release approval decides activation.

- Add opt-in same-thread follow-up steering for running OpenCode turns. Other
  threads retain queue isolation and receive a queue notice. Refused steering
  falls back to the existing queue. Stop and local controls stay separate.
  See [follow-up steering](docs/operations.md#follow-up-steering).

- Guide new ships on choosing reviewable pull requests by complexity and
  risk. Existing ships can add the guidance to their working agreement.

- Allow longer IRC peer handoffs by default. Set `access.peerTurnsPerHour`
  to `5` to retain the previous default. Slack keeps its existing default.

- Retry Slack startup DNS/network failures and later disconnects with bounded
  backoff. Require a connected transport before readiness and expose connection
  states in the ready record and `/health`. Exhausted retries fail the service
  so its manager can restart it. No new flag or default change.

- Require manual dispatch and approval through the `release` environment before
  publishing. Merging a green PR no longer publishes a release. Main protection
  requires up-to-date Quality checks; use `gh pr merge --auto --squash`.

## 0.38.0

- Add per-captain OpenCode question controls (default **off**) through
  `/config questions on|off`. Slack uses buttons, checkboxes and custom replies;
  crew questions route to their originating captain. Timeout defaults to 15
  minutes; answer policy defaults to requester only. No flags become on by
  default. See [question controls](docs/meta-commands.md#opencode-clarification-questions).

## 0.37.0

- Add `notifications.updateNotice` (default **off**): passive queued update
  context for captains and OpenCode crew, plain mail for Pi crew, and a
  next-turn notice for unpinned Slack sessions. Notice receipts appear in
  readiness and maintenance reports. No flags are enabled by default.

## 0.36.0

- Add `maintenance.models.updateGlobalCatalog` (default **off**). When enabled,
  nightly maintenance adds probed new proxy family members to the global
  OpenCode catalogue before upgrading profiles and sessions. Settings and
  variants come from the newest declared family member. No flags are enabled
  by default in this change. See [model upgrades](docs/maintenance.md#model-upgrades).
- Add Astra to the default model families. Report `-fast` and `-ultrafast`
  products without automatically selecting them.
