/**
 * Streamable HTTP transport for the MEM Ontology MCP server.
 *
 * One Express app serves MCP at both `/` and `/mcp`, plus an unauthenticated
 * `/healthz`. The endpoint is dual-era; every POST is classified with the SDK's
 * own `isLegacyRequest`:
 *   - Spec revision 2026-07-28 (the request carries its protocol version in
 *     `_meta`): served per request by `createMcpHandler` — no handshake, no
 *     session, `server/discover`, header validation, cache hints.
 *   - 2025-era revisions (no `_meta` version claim): the wiring this server
 *     always had. `initialize` opens a session in the shared session map and
 *     later requests carry its `Mcp-Session-Id` (POST/GET/DELETE). A POST
 *     without a session id that is not `initialize` is answered by itself, as
 *     plain JSON (stateless mode).
 *
 * Authentication follows nope-mcp's resource-server model:
 *   - A request WITHOUT a token gets an anonymous read session. All tools are
 *     read-only wrappers over a public SPARQL endpoint, so there is nothing a
 *     token would unlock; anonymity means clients without OAuth support
 *     (LM Studio, curl, Open WebUI, …) connect with no configuration at all.
 *   - A request WITH a token must carry a valid JWT from the configured issuer
 *     (Keycloak). A bad token is a 401 whose WWW-Authenticate challenge points
 *     at the Protected Resource Metadata (RFC 9728), which clients that insist
 *     on OAuth discovery (claude.ai custom connectors) read before connecting.
 *
 * OAuth metadata is host-aware: the server may answer on several hostnames and
 * on both `/` and `/mcp`, and the PRM `resource` must equal the URL the client
 * connected to. So the PRM is built per request from the forwarded scheme +
 * host (`trust proxy` is on — Traefik terminates TLS):
 *   `/.well-known/oauth-protected-resource`     describes `https://<host>/`
 *   `/.well-known/oauth-protected-resource/mcp` describes `https://<host>/mcp`
 * A host outside `allowedHosts` (when configured) gets `auth.resourceUrl`.
 */

import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import express, { type Request, type Response, type NextFunction } from "express";
import cors from "cors";

import { createMcpHandler, isInitializeRequest, isLegacyRequest, type McpServer } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport, toNodeHandler, toWebRequest } from "@modelcontextprotocol/node";

import { AuthError, createJwtVerifier, type AuthContext } from "./transport/auth.js";
import { SERVER_VERSION } from "./version.js";
import { buildProtectedResourceMetadata, protectedResourceMetadataUrl } from "./transport/prm.js";

export interface HttpServerOptions {
  port: number;
  host: string;
  /** OAuth resource-server config. When set, a supplied token must be a valid JWT. */
  auth?: {
    verify: (token: string) => Promise<AuthContext>;
    /**
     * Fallback resource URL, advertised for a request whose host is not in
     * `allowedHosts` or is malformed. Otherwise the resource is derived from
     * the request.
     */
    resourceUrl: string;
    issuer: string;
    scopes: string[];
  };
  /** Host header allow-list for DNS-rebinding protection. */
  allowedHosts?: string[];
  /** Origin allow-list for DNS-rebinding protection. */
  allowedOrigins?: string[];
  /**
   * Factory called once per new MCP session, and once per request outside a
   * session, to build a fresh server. Receives the authenticated scopes (`['mcp:read']`
   * for anonymous requests).
   */
  buildMcpServer: (ctx: { scopes: string[] }) => McpServer;
  /** Used in /healthz and the info document. */
  serverName?: string;
  serverVersion?: string;
  /** Log function; defaults to console.log. Pass a no-op to silence. */
  log?: (message: string) => void;
}

export interface HttpServerHandle {
  close(): Promise<void>;
  port: number;
}

const DOCS_URL = "https://github.com/FWU-DE/mem-mcp#readme";
const ANONYMOUS_SCOPES = ["mcp:read"];

/** True for a plain browser-style GET /: no session, not asking for an SSE stream. */
function isInfoDocumentRequest(req: Request): boolean {
  if (req.path !== "/") return false;
  const sid = req.headers["mcp-session-id"];
  if (typeof sid === "string" && sid.length > 0) return false;
  const accept = req.headers.accept;
  if (typeof accept === "string" && accept.includes("text/event-stream")) return false;
  return true;
}

/** Public host (with any non-default port) the client addressed, proxy-aware. */
function requestHost(req: Request): string | undefined {
  // `trust proxy` is on, so X-Forwarded-Host (set by Traefik) wins over Host.
  const forwarded = req.get("x-forwarded-host")?.split(",")[0]?.trim();
  return forwarded || req.get("host") || undefined;
}

function isHostAllowed(host: string, allowedHosts: string[]): boolean {
  const wanted = host.toLowerCase();
  const hostname = wanted.replace(/:\d+$/, "");
  return allowedHosts.some((h) => {
    const allowed = h.toLowerCase();
    return allowed === wanted || allowed === hostname;
  });
}

// A DNS name or bracketed IPv6 literal, with an optional port — nothing that
// could smuggle a path, userinfo, quote or whitespace into an advertised URL.
const SAFE_HOST = /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

/**
 * `<proto>://<host>` from client-controlled (forwarded) values, or undefined
 * when either is unusable. Never throws.
 */
function safeOrigin(proto: string, host: string | undefined): string | undefined {
  if (proto !== "http" && proto !== "https") return undefined;
  if (!host || !SAFE_HOST.test(host)) return undefined;
  try {
    return new URL(`${proto}://${host}`).origin;
  } catch {
    return undefined;
  }
}

const unauthorized = (res: Response, status: number, challenge: string) => {
  res.setHeader("WWW-Authenticate", challenge);
  res.status(status).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null });
};

const sessionNotFound = (res: Response) => {
  // 404 per the Streamable HTTP spec: a request with an unknown or expired
  // Mcp-Session-Id (e.g. after a restart dropped the in-memory session map)
  // MUST get 404 so the client transparently re-initializes.
  res.status(404).json({
    jsonrpc: "2.0",
    error: { code: -32001, message: "Session not found: send an initialize request to start a new session" },
    id: null,
  });
};

export async function createHttpServer(opts: HttpServerOptions): Promise<HttpServerHandle> {
  const {
    port,
    host,
    allowedHosts,
    allowedOrigins,
    buildMcpServer,
    serverName = "mem-ontology-server",
    serverVersion = "0.0.0",
    log = console.log,
  } = opts;

  const app = express();
  // Behind Traefik: req.protocol follows X-Forwarded-Proto.
  app.set("trust proxy", true);
  app.use(express.json({ limit: "4mb" }));
  app.use(
    cors({
      origin: allowedOrigins && allowedOrigins.length > 0 ? allowedOrigins : "*",
      exposedHeaders: ["Mcp-Session-Id", "Mcp-Protocol-Version", "WWW-Authenticate"],
      allowedHeaders: [
        "Content-Type",
        "Mcp-Session-Id",
        "Authorization",
        "Mcp-Protocol-Version",
        "Mcp-Method",
        "Mcp-Name",
      ],
      methods: ["GET", "POST", "DELETE", "OPTIONS"],
    })
  );

  const transports = new Map<string, NodeStreamableHTTPServerTransport>();

  // 2026-07-28 requests. `legacy: "reject"` because 2025-era requests never
  // reach it: they keep the session wiring below.
  const modern = createMcpHandler(
    ({ authInfo }) => buildMcpServer({ scopes: authInfo?.scopes ?? ANONYMOUS_SCOPES }),
    { legacy: "reject" }
  );
  const serveModern = toNodeHandler(modern);

  const rebindingProtection = {
    enableDnsRebindingProtection: Boolean(
      (allowedHosts && allowedHosts.length > 0) || (allowedOrigins && allowedOrigins.length > 0)
    ),
    allowedHosts,
    allowedOrigins,
  };
  /** The Host/Origin check the 2025-era transports run themselves; `createMcpHandler` has none. */
  const rebindingError = (req: Request): string | undefined => {
    const { host, origin } = req.headers;
    if (allowedHosts && allowedHosts.length > 0 && (!host || !allowedHosts.includes(host))) {
      return `Invalid Host header: ${host}`;
    }
    if (allowedOrigins && allowedOrigins.length > 0 && origin && !allowedOrigins.includes(origin)) {
      return `Invalid Origin header: ${origin}`;
    }
    return undefined;
  };

  // /healthz stays unauthenticated and outside the session map.
  app.get("/healthz", (_req, res) => {
    res.json({ ok: true, name: serverName, version: serverVersion, sessions: transports.size });
  });

  /** Root URL shown in the info document when the request's own is unusable. */
  const infoFallbackUrl = (): string => {
    try {
      if (opts.auth) return new URL("/", opts.auth.resourceUrl).href;
    } catch {
      // fall through to the bind address
    }
    return `http://${host}:${port}/`;
  };

  /** The protected resource URL for `path` as addressed by this request. */
  // Client-controlled headers feed this, so anything malformed or not on the
  // allow-list yields the fallback instead of an attacker-chosen URL.
  const resourceFor = (req: Request, path: "/" | "/mcp", fallback: string): string => {
    const reqHost = requestHost(req);
    const origin = safeOrigin(req.protocol, reqHost);
    if (!origin || !reqHost) return fallback;
    if (allowedHosts && allowedHosts.length > 0 && !isHostAllowed(reqHost, allowedHosts)) return fallback;
    return `${origin}${path}`;
  };

  // PRM documents served unauthenticated (RFC 9728), one per MCP path.
  if (opts.auth) {
    const auth = opts.auth;
    const servePrm = (path: "/" | "/mcp") => (req: Request, res: Response) => {
      res.json(
        buildProtectedResourceMetadata({
          resource: resourceFor(req, path, auth.resourceUrl),
          issuer: auth.issuer,
          scopes: auth.scopes,
        })
      );
    };
    app.get("/.well-known/oauth-protected-resource", servePrm("/"));
    app.get("/.well-known/oauth-protected-resource/mcp", servePrm("/mcp"));
  }

  // WWW-Authenticate challenge value for 401 responses on `/` or `/mcp`.
  const challengeFor = (req: Request): string => {
    if (!opts.auth) return 'Bearer realm="mem-mcp"';
    const path = req.path === "/mcp" || req.path === "/mcp/" ? "/mcp" : "/";
    const resource = resourceFor(req, path, opts.auth.resourceUrl);
    try {
      return `Bearer resource_metadata="${protectedResourceMetadataUrl(resource)}"`;
    } catch {
      // Only reachable with a malformed configured resourceUrl; this runs in
      // the auth middleware's error path, where a throw would crash Node.
      return 'Bearer realm="mem-mcp"';
    }
  };

  const authMiddleware = async (req: Request, res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    const token = typeof header === "string" ? header.replace(/^Bearer\s+/i, "").trim() : "";

    // No credential supplied → anonymous public read.
    if (!token) {
      res.locals.scopes = ANONYMOUS_SCOPES;
      return next();
    }

    // A token was supplied → it must be a valid JWT.
    if (!opts.auth) return unauthorized(res, 401, challengeFor(req));
    try {
      const ctx = await opts.auth.verify(token);
      res.locals.scopes = ctx.scopes;
      // toNodeHandler hands `req.auth` to the 2026-07-28 server factory.
      Object.assign(req, { auth: { token, clientId: ctx.sub, scopes: ctx.scopes } });
      next();
    } catch (err) {
      unauthorized(res, err instanceof AuthError ? err.status : 401, challengeFor(req));
    }
  };

  app.post(["/", "/mcp"], authMiddleware, async (req, res) => {
    if (!(await isLegacyRequest(await toWebRequest(req, req.body), req.body))) {
      const error = rebindingError(req);
      if (error) {
        res.status(403).json({ jsonrpc: "2.0", error: { code: -32000, message: error }, id: null });
        return;
      }
      await serveModern(req, res, req.body);
      return;
    }

    const sid = req.headers["mcp-session-id"];
    const sessionId = typeof sid === "string" ? sid : undefined;

    let transport = sessionId ? transports.get(sessionId) : undefined;
    const scopes = (res.locals.scopes as string[]) ?? [];

    if (!transport && isInitializeRequest(req.body)) {
      const mcp = buildMcpServer({ scopes });

      transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          if (transport) transports.set(id, transport);
          log(`Session initialized: ${id}`);
        },
        ...rebindingProtection,
      });
      transport.onclose = () => {
        if (transport?.sessionId) {
          transports.delete(transport.sessionId);
          log(`Transport closed for session ${transport.sessionId}`);
        }
      };
      await mcp.connect(transport);
    }

    if (!transport && sessionId) return sessionNotFound(res);

    if (!transport) {
      // Standalone request: no initialize, no session. It gets a server and a
      // transport of its own, so any number run in parallel and nothing is
      // kept once the response is out.
      const mcp = buildMcpServer({ scopes });
      transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        ...rebindingProtection,
      });
      res.on("close", () => void mcp.close().catch(() => {}));
      await mcp.connect(transport);
    }

    try {
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("Error handling MCP request:", error);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  });

  const sessionRequestHandler = async (req: Request, res: Response) => {
    const sid = req.headers["mcp-session-id"];
    const sessionId = typeof sid === "string" ? sid : undefined;
    const transport = sessionId ? transports.get(sessionId) : undefined;
    if (!transport) return sessionNotFound(res);
    await transport.handleRequest(req, res);
  };

  const getRequestHandler = async (req: Request, res: Response) => {
    if (isInfoDocumentRequest(req)) {
      res.json({
        name: serverName,
        version: serverVersion,
        mcp: resourceFor(req, "/", infoFallbackUrl()),
        docs: DOCS_URL,
        transport: "streamable-http",
      });
      return;
    }
    await sessionRequestHandler(req, res);
  };

  app.get(["/", "/mcp"], authMiddleware, getRequestHandler);
  app.delete(["/", "/mcp"], authMiddleware, sessionRequestHandler);

  const server: Server = await new Promise((resolve) => {
    const s = app.listen(port, host, () => resolve(s));
  });
  const resolvedPort = (server.address() as AddressInfo).port;

  return {
    port: resolvedPort,
    async close() {
      for (const t of transports.values()) {
        try {
          await t.close();
        } catch {
          // ignore individual transport close failures
        }
      }
      transports.clear();
      await modern.close();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

const csv = (value: string | undefined): string[] | undefined => {
  const items = value?.split(",").map((s) => s.trim()).filter(Boolean);
  return items && items.length > 0 ? items : undefined;
};

/**
 * Entry point for `--http`: reads the configuration from the environment and
 * starts the server. See README "HTTP Mode" for the variables.
 */
export function startHttpServer(createServer: () => McpServer): void {
  const port = parseInt(process.env.PORT || "3000", 10);
  const host = process.env.HTTP_HOST || "0.0.0.0";
  const issuer = process.env.OAUTH_ISSUER;
  const audience = csv(process.env.OAUTH_AUDIENCE) ?? ["mem-mcp", "amb-mcp"];
  const jwksUri = process.env.OAUTH_JWKS_URI || `${issuer}/protocol/openid-connect/certs`;
  const resourceUrl = process.env.OAUTH_RESOURCE_URL || `http://localhost:${port}/mcp`;
  const allowedHosts = csv(process.env.HTTP_ALLOWED_HOSTS);
  const allowedOrigins = csv(process.env.HTTP_ALLOWED_ORIGINS);

  if (process.env.API_KEY) {
    console.warn(
      "API_KEY is no longer supported and is ignored: reads are anonymous, tokens are validated against OAUTH_ISSUER."
    );
  }

  const auth = issuer
    ? {
        verify: createJwtVerifier({ issuer, audience, jwksUri }),
        resourceUrl,
        issuer,
        scopes: ["mcp:read"],
      }
    : undefined;

  createHttpServer({
    port,
    host,
    auth,
    allowedHosts,
    allowedOrigins,
    serverName: "mem-ontology-server",
    serverVersion: SERVER_VERSION,
    buildMcpServer: () => createServer(),
  })
    .then((handle) => {
      console.log(`MEM Ontology MCP Server (HTTP) listening on ${host}:${handle.port}`);
      console.log(`  MCP:    http://${host}:${handle.port}/mcp`);
      console.log(`  Health: http://${host}:${handle.port}/healthz`);
      if (auth) {
        console.log(`Auth: anonymous reads; tokens validated against ${issuer} (audience ${audience.join(" | ")})`);
        console.log(`PRM resource fallback: ${resourceUrl}`);
      } else {
        console.log("Auth: OAUTH_ISSUER unset — anonymous reads only, any supplied token is rejected");
      }
      if (allowedHosts) console.log(`Allowed hosts: ${allowedHosts.join(", ")}`);
      if (allowedOrigins) console.log(`Allowed origins: ${allowedOrigins.join(", ")}`);

      const shutdown = async (signal: string) => {
        console.log(`Received ${signal}, shutting down...`);
        try {
          await handle.close();
        } catch (err) {
          console.error("Error closing HTTP server:", err);
        }
        process.exit(0);
      };
      process.on("SIGINT", () => void shutdown("SIGINT"));
      process.on("SIGTERM", () => void shutdown("SIGTERM"));
    })
    .catch((error) => {
      console.error("Failed to start HTTP server:", error);
      process.exit(1);
    });
}
