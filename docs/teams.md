# Microsoft Teams transport

Stargate can run Microsoft Teams registrations alongside Slack and IRC, or on
its own. Add a `teams` entry to the regular configuration, run `config check`,
and start Stargate. No Teams registration or approval control is enabled by
default. The transport uses the same durable queue and backend adapters as the
other chat sources.

## Registration

Create an Azure Bot registration with the Microsoft Teams channel and a
user-assigned managed identity attached to the Stargate host. Set `botClientId`
to that identity's client ID, and use the same identity on the Azure Bot. The
current outbound implementation uses Azure IMDS; it does not take a bot secret
or a developer login from the configuration. It therefore needs an Azure host
with managed identity available.

Set the Bot's messaging endpoint to your public HTTPS hostname followed by
`/api/messages`. Route that exact callback to the private Unix socket defined
by `socketPath`; do not publish the backend server. Give only Stargate and the
trusted reverse-proxy connector access to the socket directory. On Linux the
listener uses `flock` during startup, refuses unsafe directory ownership and
permissions, and creates the socket with mode `0660`. Provision the directory
before starting the service. Keep the application data directory private too.

An example with tools and approval controls left at their defaults:

```json
{
  "teams": [
    {
      "id": "rear-admiral",
      "botClientId": "11111111-2222-4333-8444-555555555555",
      "tenantId": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      "socketPath": "/run/stargate/teams/rear-admiral/bridge.sock",
      "access": {
        "users": ["99999999-8888-4777-8666-555555555555"],
        "channels": []
      },
      "backend": {
        "type": "opencode",
        "url": "http://127.0.0.1:4096",
        "directory": "/srv/projects/assigned-repository"
      }
    }
  ]
}
```

Replace the IDs and paths with your deployment's values. Teams configuration
uses exact Entra object IDs, rather than display names or email addresses.
`access.users` must contain at least one UUID. An allowed human can send a
personal message. A channel or group chat must also match `access.channels`
and include a Teams @mention of this bot in the current message. By default,
text-only mentions and mentions of another bot do not select this registration.
On a dedicated conversation, set `access.allowUnmentionedConversations: true`
to accept messages without a bot mention from the explicitly listed conversations.
In a channel or group chat, an edit that contains a mention of this bot can
start work for this registration's own agent, so a mention added by editing
still reaches it. Teams sends the edit with the edited message's ID, and
Stargate starts nothing for a message this registration and backend already
queued as work. If a later edit reaches a different registration or backend
and still passes admission, it can start one more turn for the sender's own
message. An edit never answers a design review, never reaches a conversational
project chat or a participant registration, and gets no permission denial or
project chat refusal or outage reply at intake; send a new message for those.
An edit can still start work after the original message received such a reply,
for example once an outage has passed.
Once an edit has started work, the usual replies about that work still apply.
Edits in personal chats, in the design review chat, and without a mention of
this bot are ignored.
For channel messages, the channel ID in `channelData.channel.id` is the access
scope even when the activity's conversation ID is different. Denied users and
channels override the allow lists. A `*` entry in `access.deniedChannels`
blocks all conversations. Teams requires exact IDs for allow lists.
Registration IDs and socket paths must be unique within the gateway.

For a registration with `fleetPolicy.role: "rear_admiral"`, set
`access.allowInstalledConversations: true` to accept a verified mention of
that bot in a Teams channel or group where it is installed. The default is
off. Tenant, human and deny rules still apply. Messages without a mention
still need an explicit channel entry and `allowUnmentionedConversations`.
For those mentions, the allowed human can use any conversation where the
bot is installed. Keep the human allow list limited to the intended users.
The gateway trusts the authenticated Teams activity for the conversation.
It can reply to conversations it learned from that intake.

The activity must identify the configured bot and tenant. If it carries tenant IDs in
both conversation and channel data, both must agree. Bot senders, self messages,
missing human object IDs and unsupported activity types are refused. Access is
checked again before work and delivery. A channel deny blocks replies to its
previously stored references. Where access depends on a channel allow list,
removing the entry also blocks replies.

### Shared project chats

An enrolled group chat with `handler: "agent"` routes verified member @mentions
to the configured agent. The project API admits Contributors and Viewers, and
the agent responds in the same group. The gateway supplies the sender's verified
identity and project role with each request. When `teamsFiles` is configured,
attach files from the approved SharePoint library. Direct chat uploads are
unsupported. See [the project chat configuration](configuration.md#shared-teams-chats-handled-by-the-agent)
for an example and file permissions.

### Quoted messages

Stargate uses up to three quoted-message references as untrusted context for
the current request. A validated Teams preview contributes up to 512 characters.
Missing, deleted, unvalidated, or ambiguous previews contribute only the
message ID. Quoting a message does not supply an @mention, change the sender,
approve an action, or select the reply destination.

## Authentication and durable replies

Before reading a request body, the listener verifies a Bot Framework RS256 JWT
using Microsoft's published signing keys, issuer, this bot's audience and expiry.
It then checks the signed service URL against the activity and requires the
key's `msteams` channel endorsement. Azure/Entra managed identity tokens are
outbound credentials; they cannot authenticate incoming Bot Framework traffic.
Do not replace token verification with trust in a reverse-proxy header.

Only `POST /api/messages` is accepted. Requests have bounded header, body and
request sizes/timeouts. Invalid authentication is rejected; temporary key-fetch
failures return `503` so Bot Service can retry. The listener acknowledges a
valid request after durable intake. Activity IDs are deduplicated within their
registration and conversation across process restarts. Replies retain the
original conversation and reply activity, even when an OpenCode captain pin is
shared with another transport. Delivery retries do not promise exactly-once
external messages or tool side effects.

Bot Connector credentials are sent only to approved HTTPS Bot Framework service
hosts. Redirects, embedded credentials, arbitrary ports and unrelated service
URLs are refused. Signing-key refreshes are bounded, and unknown key IDs cannot
force an unbounded stream of fetches. Maintain the host clock: verification
allows Microsoft's documented five-minute clock tolerance.

Every process on an Azure VM may be able to request tokens for attached managed
identities. Separate host users and socket permissions protect local callback
handling, but do not turn IMDS identities into per-process credentials. Include
that host boundary in the deployment's threat model.

## Optional native permission decisions

Teams approvals are off while `approvalUsers` is empty, which is its default.
To enable them for an OpenCode backend, set `approvalUsers` to a subset of the
exact UUIDs already permitted in `access.users`. `approvalTTLms` defaults to
600,000 milliseconds and accepts 1,000 through 3,600,000. These settings do not
enable tools or change the backend's tool permission policy; configure those
separately and deliberately.

An example addition to one Teams registration:

```json
{
  "approvalUsers": ["99999999-8888-4777-8666-555555555555"],
  "approvalTTLms": 600000
}
```

A pending native permission is offered only to its originating allowed human
in the same personal Teams conversation. Stargate binds the random decision
token to the backend session, permission request, native input, running stored
job, original human, conversation, permission details and expiry. The backend
must prove that the native permission belongs to that input. Missing proof,
a completed/interrupted job, changed session/request/input or changed
permission details fails closed. A pending permission caused by an IRC message
on a shared captain pin cannot borrow an earlier Teams human's authority.

The user replies exactly `approve <token>` or `deny <token>` in that personal
conversation. Approval grants one native permission decision; it does not grant
future tool requests. Another permitted human, another conversation, a channel,
quoted chat text or an agent's rank cannot supply that decision. Approval
commands are handled by the control path and never forwarded as model prompts.
Only the action name and decision token are sent to chat; raw tool arguments
and provider errors are withheld.

Notification state is durable. A failed notification or a restart before its
confirmed delivery retries the same unconsumed token, after rechecking the
pending native request, input ownership, human, conversation and permission
details. A duplicate notification carries the same one-use token. If an unused
token expires while that exact request is still pending, Stargate issues a fresh
token and invalidates the old one. Changed requests or owners cannot renew it.

Tokens are consumed durably before submitting the native API decision, so a
retry after an uncertain API outcome cannot approve twice. The approval store
survives reopen, but every check is repeated: a token is useful only while the
same native request and running input remain valid and unexpired. Normal
gateway recovery can mark interrupted execution uncertain; check that outcome
instead of replaying the request. Do not delete the database to unblock a
permission. Consumed tokens, including uncertain API outcomes, are never renewed
or offered again even if the native request still appears pending.

## Screenshots

An agent can deliberately publish a local screenshot in its reply with a file
marker, for example `![Result screenshot](file:///srv/exports/agent/result.jpg)`.
Use a canonical, absolute path below a dedicated export directory shared with
the gateway's publishing group. Keep its parent paths non-hidden and expose only
the files intended for publication. Do not widen access to a whole home,
repository or credential directory. Stargate's prepared-file checks validate the
path and file identity before reading the bytes; the Teams image adapter reads
no filesystem paths itself.

Stargate accepts PNG, JPEG, WebP and GIF sources up to 10 MiB and 4096 pixels
per edge. Standalone image attachments use Teams' separate limit of 1 MB and
1024 pixels per edge. PNG and JPEG files within both limits are sent unchanged.
Larger PNGs and images from WebP or GIF become still PNG previews. JPEG sources
remain JPEG. Previews preserve aspect ratio and use the largest supported size
that fits the byte limit. GIF previews show the first frame. Animated PNG and
animated WebP are refused. Two native decodes may run at once.

The 80 KB message budget still applies to captions and reply metadata. Images
embedded in approval cards also have to fit the card's payload budget.
See [Microsoft's inline image limits](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/agents-inline-images).
Images are never truncated or
silently replaced by their captions. No arbitrary image URLs are fetched, and
no extra public file endpoint is needed. Paste a screenshot into a Teams message for the officer to inspect. The registration option `incomingImages: false` disables incoming screenshot downloads. In groups and channels, mention the bot unless the conversation has opted into messages without a mention. Stargate downloads inline images from the authenticated Bot Connector for the admitted turn. PNG, JPEG, WebP and GIF can be up to 10 MiB each, 25 MiB total, and 4096 pixels per edge. HTML image sources and links to files in Microsoft 365 are separate from inline images.

When Teams supplies a sender display name, the agent receives it as display
metadata. Access and source verification continue to use the Entra object ID.
Teams emoji in the activity text stay in the prompt. Only authenticated
Connector attachment views are downloaded. Text and valid images still reach
the agent when another image is unavailable. The agent can report missing
images when relevant to the request. An unsupported image-only message still
reports an unavailable attachment.

The local encoded receipt stays in private delivery state. Publication uses the
original authenticated conversation and reply activity with a fresh access
check. The core saves the publication attempt before sending. If delivery is
uncertain or the process stops before recording success, a retry marks the image
unavailable and reports it once instead of publishing it again. Check the
conversation before choosing to publish a new image; an unavailable outcome
does not prove the earlier image never arrived.

### Receive documents in personal chats

To enable document receipt, set `attachmentFileHosts` on the Teams registration
to up to four exact, lowercase SharePoint hosts owned by its configured tenant,
for example `["contoso-my.sharepoint.com"]`. Omit the setting or use an empty
list to keep document receipt off. Use the actual host in the Teams download
URL. The Teams manifest needs a personal bot scope and `supportsFiles: true`.
Installers can require the `teamsAttachmentFiles: 1` officer-tools contract
marker when the host list is nonempty to detect releases that can read it.

Attach a PDF (`.pdf`), UTF-8 plain text (`.txt`), Markdown (`.md`), CSV, JSON,
Word (`.docx`) or Excel (`.xlsx`) file to a personal message. The limit is
10 MiB per file and 25 MiB total per message. Stargate accepts macro-free
Word and Excel files and keeps their filename when it is safe to use.
For OpenCode, Stargate supplies the text from Word paragraphs and Excel cells.
It forwards PDFs, Markdown and text as native attachments. Pasted inline
screenshots use the Bot Connector. See [attachment support](attachments.md).

Stargate uses the registration's managed identity to request a file token
for the exact configured download host. It checks the file tenant against the
authenticated activity's tenant, sends the supplied URL verbatim, and declines
redirects. The operator must verify that each listed host belongs to the configured
tenant. Download URLs stay in memory and are valid for at most two minutes
from receipt. Queued requests can outlive that window. A gateway restart
also clears the download references. While document receipt is enabled,
Stargate reports attachments that exceed a limit, cannot be retrieved, or
arrive in a shared conversation as unavailable and asks the user to retry.

Microsoft makes the read-only `File.ReadSelected.User` resource-specific
consent permission available on 15 January 2027. Include that permission in
the Teams manifest by 1 March 2027 for continued document receipt. See
[Microsoft's bot file authentication guidance](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/bots-filesv4#authenticate-bot-file-requests).

### Attachment intake log

Stargate writes one info line to the service log in two cases:
`Teams message attachments` when it queues a job for a new Teams message, and
`Teams message has no text or usable attachments` when it ignores a message
with neither. A redelivery or edit of a queued message writes no second line,
and a message refused at intake writes none. The line records what Teams sent
and what Stargate kept, with no file names, links, sender or message text:

- `job` is the job Stargate queued, and is absent from the ignored-message
  line. Gateway lines about the same request carry the same `job`. `message`
  is the Teams message ID, which the job records as its thread.
- `registration` names the Teams registration. `conversationType` is
  `personal`, `groupChat` or `channel`, `route` is `standard` or
  `project agent`, and `edited` marks an edit.
- `attachments` counts what Teams sent by kind: `image`, `fileUpload`,
  `fileReference`, `html`, `card` or `other`. `markers` counts literal
  `<attachment id=` markers in the message text and string-valued attachment
  bodies.
- `images` and `documents` count the files kept for the job.
  `imageUnavailable` marks a failure while preparing inline images, and
  `documentsRefused` marks uploads reported as unavailable, which replace
  every other file, images included. A project agent route adds
  `libraryDocuments` and `libraryFileMissing`.

A participant registration receives messages with their attachments already
removed, so its lines show an empty `attachments` count, though `markers` can
still count markers left in the text. Teams delivers document uploads to a bot only
in personal chats, so a group chat or channel message normally shows no
`fileUpload` even when the person attached a file. See
[Microsoft's file guidance](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/bots-filesv4#receive-files).

## Fleet roles and commissioning

An optional `fleetPolicy` can describe a rear admiral, captain or crew member,
its assigned checkout and permitted capabilities. A rear admiral is an agent:
its rank never supplies human approval authority. Teams proves the source
human from authenticated activity; an IRC agent remains an agent when its
request reaches the same pinned backend. Assigned-checkout instructions are
an operating rule, not a filesystem sandbox.

Before publishing a callback hostname, test valid delivery, wrong issuer and
audience, expired/forged tokens, service-URL/channel mismatch, excluded humans
and tenants, duplicate delivery, restart behaviour and source-specific replies.
For opt-in approvals, also test another human/conversation, expiry, changed
native input, replay and a permission requested through another transport.
Verify the reverse proxy exposes only the callback and that backend and
operator listeners retain their own authentication and local-user restrictions.
See [configuration](configuration.md), [operations](operations.md),
[IRC](irc.md) and [CLIProxyAPI](cliproxyapi.md) for the neighbouring components.

## Fleet result continuations

Opt-in `fleetControl.results` on the related IRC gateway can return a captain's
settled native outcome through the original Teams conversation and reply
activity. The durable dispatch retains the original authenticated job/native
input. Result delivery does not use the latest Teams conversation on a shared
pin, so an intervening human request cannot redirect it. See the
[fleet result protocol](fleet-tools.md).

The continuation is model-visible agent context (`s=fleet`), with the real
captain and reported native maker/model. The original human is retained only
as the delivery recipient for current access checks. Teams never offers a
human permission decision for this input, and an earlier human's permission
token cannot authorise it. Source evidence and rank remain separate from
human approval. Unknown or interrupted work is reported as uncertain without
repeating the assignment.

## One-shot follow-up timers

The pinned OpenCode officer can call `stargate_timer` with `op: "set"` when a
Teams request is waiting on work. `minutes` defaults to 30 and an optional
short `note` can hold the existing task or dispatch reference. One timer is
pending per Teams registration and conversation or channel thread. An admitted
human message in that scope restarts the countdown. Transport duplicates and
agent messages leave the deadline alone. `op: "status"` reads the deadline and
`op: "cancel"` removes it before it fires.

When the timer fires, Stargate queues one agent-context turn on the same
pin. Reply in the original conversation with the result, or give a brief
progress update and set another timer if needed. Cancel a pending timer once
its final result arrives. Timer turns carry no approval authority. The original
Teams access checks still apply.

Enable `followUpTimers: true` on the Teams registration and `timers: true` in
the related `stargate.fleet` plugin options. The registrations must share their
pinned OpenCode session. Grant `stargate_timer` on `teams` in the native profile
and `fleet_timer` on `teams` in the fleet gateway policy.

## Typing and progress

Teams registrations show typing and short status updates for a recent human
request by default. Set `livePresence: false` on a registration to disable them. The update is anchored to that
message. OpenCode reasoning, tool and reply events select fixed labels such as
“Thinking”, “Using a tool” and “Writing a reply”. The first text reply for that request closes
the stream.

The generic “Thinking” and “Working” labels give way to the shared
[waiting phrases](waiting.md), such as “Adama is pondering…”, after the
registration's `waiting.delayMs`. The name comes from the registration's
`displayName`, then its OpenCode agent ID, then its `id`. The phrase changes
at most once per `waiting.intervalMs`, on the next presence refresh (about
every three seconds), and is sent only when it changes. Every other label,
including “Using a tool”, “Writing a reply”, “Queued”, the waiting labels
and “Connection interrupted”, stays as it is. `waiting.delayMs: null` keeps
the generic labels. A captain's waiting override applies as it does in Slack,
and is read when the turn starts. Image-only replies use normal attachment delivery. Feedback stops
when the turn ends or after ten minutes. Where informative updates are unavailable, Teams receives a typing
activity while the turn runs.

Set `teams[].access.replyToDeniedRequests: true` to answer a verified Teams
sender who lacks access to request work. Stargate replies without a model call
in a personal chat within the configured tenant or to an explicit mention in
an allowed group conversation. It replies at most once per sender every 30
seconds. Explicit user and channel denials remain silent. Configured
participants and fleet agents continue to use their own access rules.
After an access grant, the sender can start with a new message. This is
off by default.

## Restricted participants

Use the optional `teams[].participants` object for people who can ask questions,
give feedback, and answer decisions they are named to approve. Use the same
fields as [Slack participants](configuration.md#slack-participants), with the
participants' Microsoft Entra object IDs and exact Teams channel or group chat
IDs. They can mention the app or reply to a message the app has received in an
allowed conversation when Teams delivers the activity. Direct messages and
attachments are excluded.

Participants use a dedicated OpenCode service and separate sessions. They
cannot grant OpenCode tool permissions, direct work or use fleet controls.
Optional `issueIntake` uses the same review-only tool and tracker requirements
as Slack. In a configured design review chat, an eligible participant can
answer an existing decision through its review card or linked reply. The
tracker checks eligibility using the authenticated Teams user's identity.
Restart Stargate to apply participant changes.

## Design review replies

A rear admiral registration can opt in to `designReviews` with `fleetId`,
`conversation` and `relaySocket`. The conversation must be an installed group
chat that the gateway has already learned from an authenticated member. The
optional `previewHost` limits clickable mock-up links to one HTTPS host.

Set `designReviews.approvalCards` to `true` to publish one Teams Adaptive Card.
It contains the exact revision, screenshot previews and the mock-up link when
the relay supplies an allowed URL. **Approve** can be used immediately.
**Request changes** reveals a field for the required feedback. Once the relay
confirms a response from Teams, the bot edits the original card for the chat.
**Approved** or **Changes requested** replaces the controls and the evidence
stays visible. An unavailable Teams edit is retried. Open the issue
for the original screenshots when you need more detail.

The protected relay supplies explicit design review requests and the current
revision's issue screenshots. With approval cards off, Stargate posts the
screenshots as messages and includes text instructions. A permitted human can
reply to the confirmed card or the opening screenshot message with `Approve`
or `Request changes: <notes>`. Use `Approve <decision> v<version>` or
`Request changes <decision> v<version>: <notes>` if the client drops the reply
link. The relay authenticates to the tracker, which records the outcome and
the original Teams reply ID. If Teams cannot verify the card's message, open
the decision in the tracker to respond.

A moved decision, stale version or answer from another chat cannot resolve the
proposal. Open the decision in your tracker if the Teams request is more than
seven days old. The gateway discards redeliveries of early replies and checks
the sender's current authority before retrying a saved reply. A definite refusal
can be retried. The gateway holds uncertain deliveries to prevent duplicates.
