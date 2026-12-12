# Images and attachments

Stargate supports files on accepted Slack and IRC messages and explicit file
publication in agent replies. User and channel allowlists, deny rules, bot
rejection and source ownership apply to both directions. See [IRC files](irc.md#files)
for Subspace chat uploads and IRC FILEHOST.

## Slack to agent

The app needs `files:read`. Stargate stores the accepted Slack file IDs before ACK,
then resolves them with `files.info` using that registration's bot token. It
checks that the hosted file is shared in the accepted channel. It does not trust
download URLs supplied in a message or follow redirects with a bot token.

File-only DMs, and file-only replies in followed threads, are accepted. A channel
root still needs a mention; `mentionOnly` still requires one on every request.
Normal `file_share` messages are supported, not edited or bot messages. Files in
historical thread context remain excluded: this forwards the accepted message's
attachments, not every file in a channel or thread.

Downloads are bounded to 10 files, 10 MiB per file and 25 MiB total per request.
Slack-hosted private downloads use authentication only for `files.slack.com`;
external files, redirects and inaccessible files fail closed. File failures are
reported before agent admission instead of silently dropping attachments.
For ordinary turn input on every transport, when the gateway fails to
download or check a request's files, or to extract text from its Office files,
before it submits the turn's prompt to the backend, the service log records the warning
`Attachment input unavailable` with the job, the failed step and `files`. The
step is `delivery policy`, `transport`, `backend`, `download`, `validation`,
`incomplete`, `file type` or `office extraction`. `validation` covers the
count and size limits, file names and types. While the gateway prepares a request's queued files,
`files` counts the file references the transport passed to it, including a
placeholder for a file the transport could not keep, whatever the step. When approved library files
push the turn over a limit, when files kept from a spoken mention reach a
backend without file support, or when Office text extraction fails, `files`
counts the files in the turn. It never logs the error or file names. A transcription failure, a turn timeout
and a file the backend itself rejects keep their own request failure reports.

Pasted Slack snippets, including long Markdown, are accepted as UTF-8 text.
Slack-hosted files with a generic binary download type retain the MIME type
from their verified Slack metadata. The `force-download` type is accepted for
text snippets. Invalid UTF-8, binary control bytes and HTML download pages are
refused for snippets.

- OpenCode receives PDFs, images and text files as native inline attachments.
  PDF and image interpretation require the corresponding model capabilities.
  Across Slack, Teams and IRC, Stargate supplies readable text from Word paragraphs
  and Excel cells to OpenCode, with the original filename and a truncation flag.
  Excel uses stored cell values, including cached formula results. The combined
  Office text limit is 128 Ki characters per turn. Text already read is kept
  when the reader reaches its limit of 8 MiB per XML part or 24 MiB of XML per
  document after decompression.
- Pi 1.5 supports PNG, JPEG, GIF and WebP on vision-capable models, and valid
  UTF-8 text, JSON, XML, YAML and JavaScript. It has no document input block:
  PDFs and other binary files are refused before submission, not renamed as text.
- A custom backend must declare `supportsAttachments` and accept the optional
  sixth `prompt` argument. Otherwise a file-bearing request fails before admission.

Files are untrusted input. Stargate reads the required XML parts of macro-free
Word and Excel documents in memory and treats their contents as reference
data. The agent applies the project's normal rules.

Audio and video files are passed to the backend as files unless the bot sets
`transcription`. With that setting they become transcript text and are not
passed on. See [transcription](transcription.md).

## Agent to Slack

The app needs `files:write` and `files:read`. Publish a requested local file in
final assistant text using an explicit image-style marker:

```markdown
![Desktop proof](file:///tmp/opencode/proof-desktop.png)
![Report](file:///tmp/opencode/report.pdf)
![Phone proof](file:///tmp/opencode/phone proof.png)
```

This syntax can publish any regular file type. The caption replaces the marker
in the text reply; the file is uploaded into the same source channel and thread.
Crew members report paths to the captain rather than posting to Slack directly.
Native tool-result files are private and are never exported automatically.
Ordinary `[label](file:///path)` citations and markers inside code are not uploads.
Local paths are hidden from streamed previews and Slack text. HTTP images and
Linear Resources links do not cause downloads or uploads.

The gateway and backend must share the local filesystem. Stargate refuses local-file
publication from a non-loopback OpenCode endpoint. It rejects symlinks, special
files, hidden/credential/state paths, empty files and files over the limits.
Stage evidence under `join(os.tmpdir(), "opencode")`, evaluated in the gateway
process at inspection and each upload read. Stargate and OpenCode services MUST
share `TMPDIR`; for example, both can use `TMPDIR=$HOME/.cache/tmp` to publish
from `$HOME/.cache/tmp/opencode`. Hidden ancestors of that scratch root are
allowed, but hidden paths below it (including `.git` and `.ssh`) and credential
files are still refused. Paths outside scratch keep the existing rules;
unrelated files under `~/.cache` are not allowed.
Stargate records size and SHA-256, then rechecks the file before uploading. MIME types
come from extensions, not content inspection. These checks are not a sandbox:
a trusted agent can explicitly publish other readable, non-denied files. Only
publish evidence the user requested.

The outbox saves file metadata and Slack upload IDs. Retrying delivery never
re-prompts the agent or repeats its tools. An abandoned reservation can leave a
private, unshared upload. Finalization is one-shot: after an ambiguous response,
Stargate checks for the exact channel/thread share. If it cannot confirm that share,
it reports an unavailable or unconfirmed attachment rather than completing again
or posting a replacement. This is not exactly-once delivery. Text and file
delivery are separate; a visible text reply is not proof its files were shared.

## Giving officers a file tool

A captain or another officer can prepare files without a shell using the optional
Bun TypeScript stdio MCP server on Linux or macOS. Register it in each officer's agent profile and grant
that officer the `prepare_file` tool. Give each officer their own staging and
export directories. The gateway needs read access to the export directory.
For example, use this command array in an OpenCode local MCP registration:

```json
[
  "bun",
  "--config=/dev/null",
  "--no-env-file",
  "--no-install",
  "/srv/stargate/scripts/officer-files.ts",
  "--staging",
  "/srv/officers/captain/outbox",
  "--exports",
  "/srv/exports/captain",
  "--socket",
  "/run/stargate/subspace/captain/api.sock"
]
```

Install Bun and the reviewed Stargate dependencies, including Effect, before
registering this command. Replace existing registrations of `officer_files.py`
with the Bun command and restart the affected officer engine. Keep the prior
profile and source together if you need to revert. Use
`--config=/dev/null --no-env-file --no-install` in the registered Bun command.

Use `--rest` for a signing socket that fronts the Subspace REST API, or use
`--rest --endpoint URL --actor OFFICER` for the installer-controlled local
agent listener. Point the endpoint only at that listener. Use `--legacy-upload`
only for an existing IRC `upload_file` registration.

The socket supplies the officer's own Subspace identity. Installations with an
authenticated loopback MCP relay can use `--port PORT --actor OFFICER` instead.
Other trackers can configure `--issue-reader /absolute/path/to/reader` in
place of a relay. Stargate starts that operator-configured executable as
the current officer. It receives JSON `{ "issue": "...", "mediaId": "..." }`
on stdin and returns JSON with `fileName`, `sizeBytes`, `sha256` and
`dataBase64`. The reader must authorise attachment access for the current
officer and issue. Stargate checks the round-trip bytes and stages the same
publication marker for Slack, Teams or IRC FILEHOST. Subspace chat-upload
references use their Subspace relay. To provide a tracker-native IRC chat
upload, the reader also accepts an optional `chatUploadId` UUID for
`source: "issue"` and returns `fileName`, `sizeBytes`, `sha256` and the
`UPL-…` reference derived from that UUID. Define the same request as one upload
in the tracker so an uncertain result can be checked with the same UUID.
Use a plain filename and an allowed extension. Each file must contain 1 byte to 10 MiB. New text accepts up to 65,536 UTF-8 bytes. A staged file must be owned by the officer, have one hard link and be writable only by its owner. Both directories must be canonical absolute paths. Create the export directory
setgid and grant its group to the intended gateway. The publisher creates a private
subdirectory per file, then grants the gateway group read access after the write.
The officer service can keep `RestrictSUIDSGID=yes`. Installers that run the
publisher in this sandbox should require `sandboxFiles: 1` in
`scripts/officer-tools-contract.json` alongside the existing `files: 1`
interface. Releases with only `files: 1` can fail after writing the file.
Apply a retention policy to prepared exports after the outbox has completed delivery.

| Source                    | Tool arguments                        | Result                                                                                                    |
| ------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Issue image or document   | `source: "issue"`, `issue`, `mediaId` | Verifies the listed attachment belongs to this issue and retrieves its bytes with the officer's identity. |
| Local image or document   | `source: "staged"`, `fileName`        | Reads one regular file by name from the officer's staging directory.                                      |
| New text, Markdown or CSV | `source: "text"`, `fileName`, `text`  | Writes the supplied UTF-8 text. Use only the file name and text for this source.                          |

To send a file another officer has already shared, use `source: "upload"` with its `reference`. The tool retrieves the original through the receiving officer's existing access and checks its size and SHA-256.

Use the returned marker in the intended reply for Slack, IRC FILEHOST or an inline
image preview in Teams (PNG, JPEG, WebP or GIF input up to 10 MiB). To share a supported document or image with Subspace desktop
users over IRC, pass a fresh `chatUploadId` UUID and post the returned reference.
This creates a 30-day copy readable by active Subspace members. Reuse the UUID
if delivery is uncertain. To share both ways, prepare a marker for Teams and call again with the upload UUID for IRC. CSV and PPTX can be staged locally. The IRC chat upload accepts neither type.

## Setup and existing requests

The generated manifest includes `files:read` and `files:write`. Existing apps
need these scopes granted to their installed bot token; editing a local manifest
does not grant them. Reauthorize the app if they are absent. Keep tokens out of
chat and command arguments.
See the [development scope audit](slack-scopes.md) for broader useful capabilities.

Existing completed requests are not replayed or bulk-exported. A historical proof
file can be published in a new, explicitly requested reply to its proven source.
Existing custom agent definitions are not overwritten by installation. Add the
publication rule to their referenced instructions when updating an existing team.

### Sending a Markdown document preview to Teams

When the officer profile selects an offline browser, call `prepare_file` with
`preview: "teams"` and the original file source. It accepts an issue attachment,
an existing upload, an outbox file, or new text. The file must be Markdown or
plain text. The returned marker points to a labelled PNG preview. Include it
and the original file name in the Teams reply. The renderer accepts up to 32,000 UTF-8 bytes,
produces an indexed PNG up to 22,000 bytes and supports pages 1 through 100.
Tables with up to eight columns reserve space for their labels. Longer values can use the remaining width and wrap across lines.
If the tool reports several pages, set `page` on subsequent calls. Do not supply a chat upload ID for a
preview.

To enable this tool, pass `--playwright` with the absolute path to the
operator-installed Playwright module in the officer's MCP command. Use
`--chromium` for a reviewed Chromium executable or `--browser-cache` for a
reviewed Playwright browser cache. Chromium runs with its sandbox enabled.

For a local shell workflow, the same renderer reads Markdown or plain text on stdin:

```sh
bun --config=/dev/null --no-env-file --no-install scripts/markdown-preview.ts \
  --playwright /srv/browser-tools/node_modules/playwright/index.mjs \
  --name notes.md --output /srv/officers/captain/outbox/notes-preview.png < notes.md
```

Use `--chromium` when the installation selects a specific reviewed executable.
Prepare the resulting PNG from staging to get its publication marker.

### Sharing an original image with a Teams preview

Use `stargate_serve_image` with a preview `name` and a `fileName` directly in
the officer's preview staging directory. The tool returns a seven-day URL
for an HTML viewer. The original bytes are available from the viewer.
PNG, JPEG, GIF and WebP are supported. The viewer and image share the 10 MiB
bundle limit. Use it only when the intended recipients can access the private
preview origin. Existing profiles that only grant `stargate_serve_publish` can
pass the same `name` and `fileName` to that tool. Grant `stargate_serve_image`
in the officer profile to use the dedicated tool.

When `prepare_file` has `--preview-socket` set to the officer's private preview
publisher socket, pass `viewerName` with an issue image, chat upload or staged
image. Put `viewerUrl` in the reply as a link and include the returned file
marker in the same reply. Teams renders the inline preview within its platform
limits. The page served by Stargate keeps the original resolution and encoding.

### Live mockup previews

The optional `stargate_serve` officer MCP server publishes static sites. The
Subspace fleet installer configures its publishing service, officer sockets and
Caddy. Standalone Stargate does not start these services.

For a design approval, use a separate preview name for each design revision
and post the URL on the work issue. Attach screenshots to the issue and
embed them in the design document for that revision. Reviewers can use
the screenshots after the interactive preview expires.

- Stage the built site in a named subdirectory under the configured mockup
  staging directory. Put a non-empty `index.html` at the root and use relative
  asset URLs. A bundle can contain up to 256 files and 10 MiB of static assets.
  Supported assets include HTML, CSS, JavaScript, JSON, text, web manifests, XML,
  WebAssembly, PDF, images, fonts and common browser audio and video formats.
  Names can contain letters, digits, underscores, hyphens, an at sign or tilde,
  and non-leading periods. The uploader skips JavaScript and CSS source maps.
- Call `publish` with the directory name. The service serves a copy for seven
  days. Publishing with the same name updates the same URL and renews the
  expiry. One captain can keep up to 20 live previews.
- Call `unpublish` with the name to remove it. Repeating the call is safe.
  Captains manage only the previews
  owned by the officer identity bound to their local publishing socket.

Within one MCP server, `publish`, `image` and `unpublish` run in request order
for the same preview name. Up to eight calls for different names can run
concurrently. Waiting calls use no execution slots. The server holds up to
eight waiting calls per name and 64 waiting calls in total. Beyond those
limits, the tool returns an MCP result with `isError: true` and one of these
messages:

- `Too many waiting calls for this key (limit 8). Try again later.`
- `Too many waiting tool calls (limit 64). Try again later.`

The server answers protocol requests such as `ping` and reports invalid tool
arguments while calls are waiting. An MCP cancellation notification removes
a waiting call immediately, frees its queue place, and produces no reply.
Calls already running continue to completion.

Installer integrations require `mockupPreviews: 1` in
`scripts/officer-tools-contract.json`. A shared HTTP origin uses the
`mockupPreviewsHttp: 1` capability and must be behind the fleet's private
network. Run `scripts/officer-previews.ts broker
<storage> <sockets> <base-url/> <captain>...` under a dedicated publisher account.
Each captain uses `scripts/officer-previews.ts mcp <socket> <staging>` with its
own socket. Create each socket directory owned by the publisher, with the
captain's primary group, the setgid bit and no group write access. Serve only
the managed `public/p/` tree through a private, preview-only browser origin.

For Cloudflare hosting, keep the same MCP command and sockets. Run the
publisher as `broker-cloudflare <storage> <sockets> <HTTPS-base-url/>
<credentials-file> <captain>...`. The credentials JSON uses `accountId`,
`worker`, `apiToken`, `accessAudience`, and `accessTeam` (the HTTPS Access
team origin). Use a dedicated Worker and a Publisher API token with Workers
Scripts Write permission. Installers should check `mockupPreviewsCloudflare: 1`
in the officer tools contract.

The publisher deploys the current snapshot using Workers Static Assets.
Configure the Worker on the dedicated hostname behind its Cloudflare Access
application and disable alternate Worker URLs. The Worker verifies the Access
token and serves a preview for seven days. The local snapshot is kept under
the Cloudflare subdirectory of the publisher's store.
