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

  f.actor.agentName = "renamed-officer";
  await expect(renew()).rejects.toThrow("Unexpected officer identity.");
  expect(f.sent).toHaveLength(10);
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

test("a missing renewal fence falls back to signed reads and keeps renewing", async () => {
  const f = await fixture();

  const renew = renewals(f);

  await renew();
  f.state.posted = async () =>
    Response.json({
      changed: false,
      revision: 1,
      nextDueAt: null,
      baseRevision: 1,
      workVersion: "initial",
    });

  expect(await renew()).toMatchObject({ changed: false });
  expect(await renew()).toMatchObject({ changed: false });
  expect(f.briefingRequests.slice(3).map(({ method }) => method)).toEqual([
    "POST",
    "GET",
    "GET",
    "GET",
    "GET",
    "POST",
  ]);
});

test.each([401, 409])(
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

test("a transient quiet renewal error forces a checked renewal on the next tick", async () => {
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
    "GET",
    "GET",
    "POST",
  ]);
});
