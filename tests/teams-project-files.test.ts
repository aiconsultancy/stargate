import { expect, test } from "bun:test";
import type { TeamsActivity } from "../src/transports/teams/activity";
import { TeamsProjectFiles } from "../src/transports/teams/project-files";

const actor = "00000000-0000-0000-0000-000000000001";

const config = {
  graphClientId: "00000000-0000-0000-0000-000000000002",
  driveId: "project-drive",
  libraryUrl: "https://project.sharepoint.com/sites/project/Shared%20Documents",
};

const activity: TeamsActivity = {
  type: "message",
  channelId: "msteams",
  id: "1781000000000",
  text: "Please read the attached file",
  serviceUrl: "https://smba.trafficmanager.net/emea/",
  from: { id: "user", aadObjectId: actor },
  recipient: { id: "bot" },
  conversation: {
    id: "19:meeting_example@thread.v2",
    conversationType: "groupChat",
  },
};

const download =
  "https://storage-example.files.1drv.com/download?temporary=example";

function fixture(reference: string, sender = actor, driveId = config.driveId) {
  const requests: { url: string; auth: string | null }[] = [];

  const files = new TeamsProjectFiles(
    config,
    { getToken: async () => "mock-token", invalidate: () => {} },
    Object.assign(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        const address = String(url);
        requests.push({
          url: address,
          auth: new Headers(init?.headers).get("authorization"),
        });
        expect(init?.redirect).toBe("error");

        if (address.includes("/chats/")) {
          return Response.json({
            id: activity.id,
            chatId: activity.conversation.id,
            from: { user: { id: sender } },
            attachments: [{ contentType: "reference", contentUrl: reference }],
          });
        }

        if (address.includes("/drives/")) {
          return Response.json({
            name: "plan.txt",
            webUrl: `${config.libraryUrl}/plan.txt`,
            parentReference: { driveId },
            size: 12,
            file: { mimeType: "text/plain" },
            "@microsoft.graph.downloadUrl": download,
          });
        }

        return new Response("Draft source");
      },
      { preconnect: fetch.preconnect },
    ),
  );

  return { requests, files };
}

test("reads only the referenced file from the original authenticated message and keeps Graph credentials on Graph", async () => {
  const { requests, files } = fixture(
    "https://project.sharepoint.com/:t:/r/sites/project/Shared%20Documents/plan.txt?web=1",
  );

  expect(await files.read(activity, actor, AbortSignal.timeout(1000))).toEqual([
    { name: "plan.txt", text: "Draft source" },
  ]);
  expect(requests).toEqual([
    {
      url: `https://graph.microsoft.com/v1.0/chats/${encodeURIComponent(activity.conversation.id)}/messages/${activity.id}`,
      auth: "Bearer mock-token",
    },
    expect.objectContaining({
      url: expect.stringContaining("/drives/project-drive/root:/plan.txt"),
      auth: "Bearer mock-token",
    }),
    { url: download, auth: null },
  ]);
});

test("rejects attachments attributed to another sender or outside the approved library", async () => {
  for (const { requests, files } of [
    fixture(`${config.libraryUrl}/plan.txt`, "other-sender"),
    fixture(
      "https://project.sharepoint.com/sites/other/Shared%20Documents/plan.txt",
    ),
    fixture(`${config.libraryUrl}/folder%2F..%2Fplan.txt`),
  ]) {
    await expect(
      files.read(activity, actor, AbortSignal.timeout(1000)),
    ).rejects.toThrow();
    expect(requests).toHaveLength(1);
  }
});

test("refuses a Graph item from another drive before requesting its download", async () => {
  const { requests, files } = fixture(
    `${config.libraryUrl}/plan.txt`,
    actor,
    "another-drive",
  );

  await expect(
    files.read(activity, actor, AbortSignal.timeout(1000)),
  ).rejects.toThrow();
  expect(requests).toHaveLength(2);
});
