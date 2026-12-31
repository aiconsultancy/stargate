import { afterEach, expect, test } from "bun:test";
import {
  closeFixtures,
  draft,
  fixture,
  fleetId,
  shipId,
} from "./officer-briefing-fixture";

afterEach(closeFixtures);

const renewals = (f: Awaited<ReturnType<typeof fixture>>) => () =>
  f.runtime.renew?.(f.socketPath, AbortSignal.timeout(3000), () => true);

test("a quiet officer renews every minute with a signed read every five ticks", async () => {
  const f = await fixture();
  const renew = renewals(f);

  // Two full cadences of a signed check followed by four renewals alone.
  for (let minute = 0; minute < 10; minute++) {
    await renew();
  }

  const cadence = ["GET", "GET", "POST", "POST", "POST", "POST", "POST"];
  expect(f.briefingRequests.map(({ method }) => method)).toEqual([
    ...cadence,
    ...cadence,
  ]);
  expect(f.sent.map((body) => JSON.parse(body))).toEqual(
    Array.from({ length: 10 }, () => ({
      expectedOfficerId: f.actor.userId,
      expectedFleetId: fleetId,
      expectedShipId: shipId,
    })),
  );

  // The renewal checks IDs. The next full check notices a new name.
  await renew();
  f.actor.agentName = "renamed-officer";

  for (let minute = 0; minute < 4; minute++) {
    await renew();
  }

  await expect(renew()).rejects.toThrow("Unexpected officer identity.");
  expect(f.sent).toHaveLength(15);
});

test("a draft refused before it is sent leaves the next quiet renewal alone", async () => {
  const f = await fixture();
  const renew = renewals(f);

  await renew();
  const before = f.briefingRequests.length;
  expect((await f.write({ ...draft, headline: 42 })).status).toBe(503);
  await renew();
  expect(f.briefingRequests.slice(before).map(({ method }) => method)).toEqual([
    "POST",
  ]);
});

test("a quiet renewal rechecks a changed audience even without a new revision", async () => {
  const f = await fixture();

  const renew = renewals(f);

  await renew();
  f.state.audienceVersion = "rotated";
  expect(await renew()).toMatchObject({
    changed: false,
    audienceVersion: "rotated",
  });
  expect(f.briefingRequests.slice(3).map(({ method }) => method)).toEqual([
    "POST",
    "GET",
    "GET",
  ]);
  expect(JSON.parse(await Bun.file(f.file).text()).last.audienceVersion).toBe(
    "rotated",
  );
});

test.each([401, 403, 404, 409])(
  "a rejected quiet renewal rechecks authority and revokes its local fence (HTTP %s)",
  async (status) => {
    const f = await fixture();

    const renew = renewals(f);

    await renew();
    f.state.status = status;

    if (status === 401) {
      f.state.identityStatus = 401;
    } else {
      f.actor.userId = crypto.randomUUID();
    }

    await expect(renew()).rejects.toThrow(
      status === 401 ? "HTTP 401" : "rebind",
    );
    expect(JSON.parse(await Bun.file(f.file).text())).not.toHaveProperty(
      "last",
    );
    expect(f.briefingRequests.slice(3).map(({ method }) => method)).toEqual([
      "POST",
      "GET",
    ]);

    await expect(renew()).rejects.toThrow();
    expect(f.sent).toHaveLength(2);
  },
);

test("a quiet renewal that fails without a refusal is checked on the next tick", async () => {
  const f = await fixture();
  const renew = renewals(f);

  await renew();
  f.state.status = 503;
  await expect(renew()).rejects.toThrow("HTTP 503");
  f.state.status = 200;
  await renew();
  expect(f.briefingRequests.slice(3).map(({ method }) => method)).toEqual([
    "POST",
    "GET",
    "GET",
    "POST",
  ]);
});

test("a renewal whose receipt is lost is checked on the next tick", async () => {
  const f = await fixture();
  const renew = renewals(f);

  await renew();
  f.state.posted = async () => {
    f.state.current = null;
    f.state.workVersion = "unreported";
    f.state.history = [{ generated: false }];

    return new Response('{"changed":');
  };

  await expect(renew()).rejects.toThrow("receipt");
  f.state.posted = undefined;
  const before = f.briefingRequests.length;
  expect((await renew())?.initialBriefing).toBeDefined();
  expect(f.briefingRequests.slice(before).map(({ method }) => method)).toEqual([
    "GET",
    "GET",
    "POST",
  ]);
});

test("a draft still waiting to be sent gets a full check before the next renewal", async () => {
  const f = await fixture();
  const renew = renewals(f);

  await renew();
  f.state.status = 503;
  expect((await f.write(draft)).status).toBe(503);
  f.state.status = 200;
  const before = f.briefingRequests.length;
  await renew();
  expect(f.briefingRequests.slice(before).map(({ method }) => method)).toEqual([
    "GET",
    "GET",
    "POST",
    "GET",
    "GET",
    "POST",
  ]);
  expect(JSON.parse(f.sent.at(-1) ?? "{}")).toHaveProperty("expectedOfficerId");
});

test("reading a briefing does not hide a first report that has become due", async () => {
  const f = await fixture();
  const renew = renewals(f);

  expect((await renew())?.initialBriefing).toBeUndefined();
  f.state.current = null;
  f.state.workVersion = "unreported";
  f.state.history = [{ generated: false }];
  // This read records the new version, so the next receipt shows no change.
  expect((await f.read()).status).toBe(200);
  expect((await renew())?.initialBriefing).toBeDefined();
});

test("the next full check finds a first report that no receipt mentions", async () => {
  const f = await fixture();
  const renew = renewals(f);

  f.state.current = { generated: false };
  f.state.history = [{ generated: false }];
  expect((await renew())?.initialBriefing).toBeUndefined();
  // The captain's note has expired, and the tracker's own summary takes its
  // Place. Nothing in the receipt changes with it.
  f.state.current = { generated: true };

  for (let minute = 0; minute < 4; minute++) {
    expect((await renew())?.initialBriefing).toBeUndefined();
  }

  expect((await renew())?.initialBriefing).toBeDefined();
});
