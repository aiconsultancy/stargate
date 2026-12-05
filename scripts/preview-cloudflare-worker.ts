import { createRemoteJWKSet, jwtVerify } from "jose";

interface Env {
  ASSETS: { fetch(request: Request | URL): Promise<Response> };
  PREVIEW_HOST: string;
  ACCESS_AUD: string;
  ACCESS_TEAM: string;
}

const headers = {
  "Cache-Control": "private, no-store",
  "Content-Security-Policy":
    "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; worker-src blob:; frame-ancestors 'none'; form-action 'none'; base-uri 'none'; object-src 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

let signingKeys: ReturnType<typeof createRemoteJWKSet> | undefined;
let issuer: string | undefined;

async function accessVerified(request: Request, env: Env) {
  const token = request.headers.get("cf-access-jwt-assertion");

  if (!token || !env.ACCESS_AUD || !env.ACCESS_TEAM) {
    return false;
  }

  if (!signingKeys || issuer !== env.ACCESS_TEAM) {
    issuer = env.ACCESS_TEAM;
    signingKeys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
  }

  try {
    await jwtVerify(token, signingKeys, {
      issuer,
      audience: env.ACCESS_AUD,
      algorithms: ["RS256"],
      requiredClaims: ["exp"],
    });

    return true;
  } catch {
    return false;
  }
}

export function previewWorker(authorize = accessVerified) {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);

      const route =
        /^\/p\/([a-z0-9][a-z0-9_-]{0,31})\/([a-z0-9][a-z0-9-]{0,47})(?:\/|$)/.exec(
          url.pathname,
        );

      if (
        url.hostname !== env.PREVIEW_HOST ||
        !(await authorize(request, env))
      ) {
        return new Response(null, { status: 403, headers });
      }

      if (
        !route ||
        url.pathname
          .split("/")
          .some((part) => !/^[A-Za-z0-9_@~.-]*$/.test(part))
      ) {
        return new Response(null, { status: 404, headers });
      }

      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response(null, {
          status: 405,
          headers: { ...headers, Allow: "GET, HEAD" },
        });
      }

      const metadata = await env.ASSETS.fetch(
        new URL("/_stargate_previews.json", url),
      );

      const expirations: unknown = await metadata.json();

      if (typeof expirations !== "object" || expirations === null) {
        return new Response(null, { status: 404, headers });
      }

      const expiry: unknown = Object.getOwnPropertyDescriptor(
        expirations,
        `${route[1]}/${route[2]}`,
      )?.value;

      if (typeof expiry !== "number" || expiry <= Date.now()) {
        return new Response(null, { status: 404, headers });
      }

      const asset = await env.ASSETS.fetch(request);
      const responseHeaders = new Headers(asset.headers);

      for (const [name, value] of Object.entries(headers)) {
        responseHeaders.set(name, value);
      }

      return new Response(asset.body, {
        status: asset.status,
        headers: responseHeaders,
      });
    },
  };
}

export default previewWorker();
