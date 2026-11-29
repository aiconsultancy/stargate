export class ProviderPollError extends Error {
  public constructor(
    public readonly status?: number,
    public readonly retryAfterMs?: number,
  ) {
    super("Monitoring provider query failed");
  }
}

export async function checkProviderResponse(response: Response) {
  if (response.ok) {
    return;
  }

  const retryAfter = response.headers.get("retry-after");
  const reset = response.headers.get("x-sentry-rate-limit-reset");
  const now = Date.now();

  const wait = retryAfter
    ? /^\d+$/.test(retryAfter)
      ? Number(retryAfter) * 1000
      : Date.parse(retryAfter) - now
    : Number(reset) * 1000 - now;

  await response.body?.cancel();
  throw new ProviderPollError(
    response.status,
    Number.isFinite(wait) ? Math.max(0, wait) : undefined,
  );
}
