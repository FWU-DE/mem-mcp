import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { generateKeyPair, exportJWK, SignJWT, createLocalJWKSet } from "jose";
import { McpServer } from "@modelcontextprotocol/server";
import { createHttpServer, type HttpServerHandle } from "../../src/http.js";
import { createJwtVerifier } from "../../src/transport/auth.js";

const ISSUER = "https://auth.edufeed.org/realms/edufeed";
const AUDIENCE = "mem-mcp";
const RESOURCE = "https://mcp.mem.edufeed.org/mcp";

let handle: HttpServerHandle;
let base: string;
let sign: (scope: string) => Promise<string>;
let lastScopes: string[] | undefined;

// Minimal MCP initialize request body (a session is only built for initialize).
const initBody = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-client", version: "0" },
  },
});

// A 2026-07-28 request: no handshake, protocol version in `_meta` and headers.
const modernBody = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "server/discover",
  params: {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  },
});
const modernHeaders = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "Mcp-Protocol-Version": "2026-07-28",
  "Mcp-Method": "server/discover",
};

const jsonHeaders = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "Mcp-Protocol-Version": "2025-03-26",
};

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = "k1";
  jwk.alg = "RS256";
  const getKey = createLocalJWKSet({ keys: [jwk] });
  const verify = createJwtVerifier({ issuer: ISSUER, audience: AUDIENCE, jwksUri: "unused", getKey });
  sign = (scope: string) =>
    new SignJWT({ scope })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("1h")
      .setSubject("tester")
      .sign(privateKey);

  handle = await createHttpServer({
    port: 0,
    host: "127.0.0.1",
    log: () => {},
    auth: { verify, resourceUrl: RESOURCE, issuer: ISSUER, scopes: ["mcp:read"] },
    serverName: "mem-ontology-server",
    serverVersion: "0.0.1",
    buildMcpServer: ({ scopes }) => {
      lastScopes = scopes;
      return new McpServer({ name: "test", version: "0" });
    },
  });
  base = `http://127.0.0.1:${handle.port}`;
});

afterAll(async () => {
  await handle.close();
});

describe("anonymous access (the LM Studio case)", () => {
  it("serves an initialize without any Authorization header and opens a session", async () => {
    lastScopes = undefined;
    const res = await fetch(`${base}/mcp`, { method: "POST", headers: jsonHeaders, body: initBody });
    expect(res.status).toBe(200);
    expect(res.headers.get("www-authenticate")).toBeNull();
    expect(res.headers.get("mcp-session-id")).toBeTruthy();
    expect(lastScopes).toEqual(["mcp:read"]);
  });

  it("keeps /healthz open", async () => {
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, name: "mem-ontology-server", version: "0.0.1" });
  });

  it("serves an info document for a plain browser GET /", async () => {
    const res = await fetch(`${base}/`, { headers: { Accept: "text/html,application/xhtml+xml" } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      name: "mem-ontology-server",
      version: "0.0.1",
      mcp: `${base}/`,
      transport: "streamable-http",
    });
  });
});

describe("OAuth resource server", () => {
  it("serves PRM unauthenticated, for the host it was requested on", async () => {
    const res = await fetch(`${base}/.well-known/oauth-protected-resource`);
    expect(res.status).toBe(200);
    const doc = await res.json();
    expect(doc.resource).toBe(`${base}/`);
    expect(doc.authorization_servers).toEqual([ISSUER]);
    expect(doc.scopes_supported).toEqual(["mcp:read"]);
  });

  it("rejects a garbage token with 401 and a resource_metadata challenge", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...jsonHeaders, Authorization: "Bearer not-a-jwt" },
      body: initBody,
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`
    );
    const body = await res.json();
    expect(body.error.code).toBe(-32001);
  });

  it("accepts a valid signed token and hands its scopes to the session factory", async () => {
    lastScopes = undefined;
    const token = await sign("mcp:read mcp:extract");
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...jsonHeaders, Authorization: `Bearer ${token}` },
      body: initBody,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("www-authenticate")).toBeNull();
    expect(lastScopes).toEqual(["mcp:read", "mcp:extract"]);
  });

  describe("on a 2026-07-28 request", () => {
    it("serves it without any Authorization header, as anonymous read", async () => {
      lastScopes = undefined;
      const res = await fetch(`${base}/mcp`, { method: "POST", headers: modernHeaders, body: modernBody });
      expect(res.status).toBe(200);
      expect(res.headers.get("www-authenticate")).toBeNull();
      expect(lastScopes).toEqual(["mcp:read"]);
    });

    it("rejects a garbage token with 401 and the same challenge", async () => {
      lastScopes = undefined;
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { ...modernHeaders, Authorization: "Bearer not-a-jwt" },
        body: modernBody,
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe(
        `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`
      );
      expect((await res.json()).error.code).toBe(-32001);
      expect(lastScopes).toBeUndefined();
    });

    it("accepts a valid signed token and hands its scopes to the server factory", async () => {
      lastScopes = undefined;
      const token = await sign("mcp:read mcp:extract");
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { ...modernHeaders, Authorization: `Bearer ${token}` },
        body: modernBody,
      });
      expect(res.status).toBe(200);
      expect(lastScopes).toEqual(["mcp:read", "mcp:extract"]);
    });
  });
});

describe("host-aware metadata behind Traefik (RFC 9728)", () => {
  const viaTraefik = (host: string) => ({ "X-Forwarded-Host": host, "X-Forwarded-Proto": "https" });

  it("derives the /mcp PRM resource from the forwarded host", async () => {
    const res = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`, {
      headers: viaTraefik("mcp.mem.edufeed.org"),
    });
    expect((await res.json()).resource).toBe("https://mcp.mem.edufeed.org/mcp");
  });

  it("points a 401 on /mcp at the path-suffixed PRM of the requested host", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...viaTraefik("mcp.mem.edufeed.org"), ...jsonHeaders, Authorization: "Bearer not-a-jwt" },
      body: "{}",
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://mcp.mem.edufeed.org/.well-known/oauth-protected-resource/mcp"'
    );
  });

  it("falls back to the configured resource for a malformed forwarded host", async () => {
    const res = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`, {
      headers: { "X-Forwarded-Proto": "https", "X-Forwarded-Host": 'evil"example.org' },
    });
    expect((await res.json()).resource).toBe(RESOURCE);
  });

  describe("with allowedHosts configured", () => {
    let restricted: HttpServerHandle;
    let restrictedBase: string;

    beforeAll(async () => {
      restricted = await createHttpServer({
        port: 0,
        host: "127.0.0.1",
        log: () => {},
        auth: {
          verify: async () => {
            throw new Error("unused");
          },
          resourceUrl: RESOURCE,
          issuer: ISSUER,
          scopes: ["mcp:read"],
        },
        allowedHosts: ["mcp.mem.edufeed.org"],
        buildMcpServer: () => new McpServer({ name: "test", version: "0" }),
      });
      restrictedBase = `http://127.0.0.1:${restricted.port}`;
    });

    afterAll(async () => {
      await restricted.close();
    });

    it("refuses a request whose Host is not in the list with 403, in either protocol era", async () => {
      // fetch sends Host: 127.0.0.1:<port>, which is not on the allow-list.
      const legacy = await fetch(`${restrictedBase}/mcp`, { method: "POST", headers: jsonHeaders, body: initBody });
      expect(legacy.status).toBe(403);
      const modern = await fetch(`${restrictedBase}/mcp`, { method: "POST", headers: modernHeaders, body: modernBody });
      expect(modern.status).toBe(403);
      expect((await modern.json()).error.message).toContain("Invalid Host header");
    });

    it("uses the requested host when it is allowed (case-insensitively)", async () => {
      const res = await fetch(`${restrictedBase}/.well-known/oauth-protected-resource`, {
        headers: viaTraefik("MCP.Mem.Edufeed.ORG"),
      });
      expect((await res.json()).resource).toBe("https://mcp.mem.edufeed.org/");
    });

    it("falls back to the configured resource URL for a host not in the list", async () => {
      const res = await fetch(`${restrictedBase}/.well-known/oauth-protected-resource/mcp`, {
        headers: viaTraefik("evil.example"),
      });
      expect((await res.json()).resource).toBe(RESOURCE);
    });
  });
});

describe("sessions on / and /mcp", () => {
  it("answers an unknown Mcp-Session-Id with 404 so clients re-initialize", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...jsonHeaders, "Mcp-Session-Id": "does-not-exist" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe(-32001);
  });

  it("opens a session via POST / whose id also works for GET and DELETE on /mcp", async () => {
    const res = await fetch(`${base}/`, { method: "POST", headers: jsonHeaders, body: initBody });
    expect(res.status).toBe(200);
    const sessionId = res.headers.get("mcp-session-id")!;
    expect(sessionId).toBeTruthy();

    // Accept without text/event-stream gets a 406 from the transport itself,
    // proving the session was found without opening a long-lived SSE stream.
    const getRes = await fetch(`${base}/mcp`, {
      headers: { "Mcp-Session-Id": sessionId, Accept: "application/json" },
    });
    expect(getRes.status).toBe(406);

    const delRes = await fetch(`${base}/mcp`, { method: "DELETE", headers: { "Mcp-Session-Id": sessionId } });
    expect(delRes.status).not.toBe(404);
  });

  it("GET /mcp with no session is a 404, not the info document", async () => {
    const res = await fetch(`${base}/mcp`, { headers: { Accept: "text/html" } });
    expect(res.status).toBe(404);
  });
});

describe("without auth configured", () => {
  let open: HttpServerHandle;
  let openBase: string;

  beforeAll(async () => {
    open = await createHttpServer({
      port: 0,
      host: "127.0.0.1",
      buildMcpServer: () => new McpServer({ name: "test", version: "0" }),
    });
    openBase = `http://127.0.0.1:${open.port}`;
  });

  afterAll(async () => {
    await open.close();
  });

  it("serves anonymous sessions", async () => {
    const res = await fetch(`${openBase}/mcp`, { method: "POST", headers: jsonHeaders, body: initBody });
    expect(res.status).toBe(200);
  });

  it("rejects any supplied token (401) and serves no PRM", async () => {
    const res = await fetch(`${openBase}/mcp`, {
      method: "POST",
      headers: { ...jsonHeaders, Authorization: "Bearer anything" },
      body: initBody,
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe('Bearer realm="mem-mcp"');
    const prm = await fetch(`${openBase}/.well-known/oauth-protected-resource`);
    expect(prm.status).toBe(404);
  });
});
