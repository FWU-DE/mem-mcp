import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { createHttpServer, type HttpServerHandle } from "../../src/http.js";

const packageVersion = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

const { querySparql } = vi.hoisted(() => {
  Object.assign(process.env, {
    SPARQL_ENDPOINT: "http://sparql.test/sparql",
    GRAPH_ONTOLOGY: "http://g/ontology",
    GRAPH_SCHULART: "http://g/schulart",
    GRAPH_SCHULFACH: "http://g/schulfach",
    GRAPH_STATE_BY: "http://g/by",
  });
  return { querySparql: vi.fn() };
});
vi.mock("../../src/sparql.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/sparql.js")>()),
  querySparql,
}));
// index.ts starts a stdio server on import; keep it off the test's stdin/stdout.
vi.mock("@modelcontextprotocol/server/stdio", () => ({ serveStdio: () => {} }));

const headers = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "Mcp-Protocol-Version": "2025-06-18",
};

let handle: HttpServerHandle;
let url: string;
let inFlight = 0;
let maxInFlight = 0;

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  // Every query takes 30 ms and echoes its text, so overlapping calls are
  // visible and a mixed-up response would carry the wrong value.
  querySparql.mockImplementation(async (query: string) => {
    maxInFlight = Math.max(maxInFlight, ++inFlight);
    await new Promise((r) => setTimeout(r, 30));
    inFlight--;
    return { head: { vars: ["q"] }, results: { bindings: [{ q: { type: "literal", value: query } }] } };
  });
  const { createServer } = await import("../../src/index.js");
  handle = await createHttpServer({
    port: 0,
    host: "127.0.0.1",
    log: () => {},
    buildMcpServer: () => createServer(),
  });
  url = `http://127.0.0.1:${handle.port}/mcp`;
});

afterAll(async () => {
  await handle.close();
});

const post = (body: unknown, extra: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });

/** The JSON-RPC response of a POST, whether it came as JSON or as an SSE stream. */
async function rpc(res: Response) {
  const text = await res.text();
  if (res.headers.get("content-type")?.includes("text/event-stream")) {
    const data = text.split("\n").filter((l) => l.startsWith("data: ")).pop()!;
    return JSON.parse(data.slice(6));
  }
  return JSON.parse(text);
}

const call = (id: number, query: string) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "sparql_query", arguments: { query } },
});

const toolNames = (msg: { result: { tools: { name: string }[] } }) => msg.result.tools.map((t) => t.name);

async function openSession(): Promise<Record<string, string>> {
  const res = await post({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
  });
  expect(res.status).toBe(200);
  await res.text();
  const session = { "Mcp-Session-Id": res.headers.get("mcp-session-id")! };
  expect(session["Mcp-Session-Id"]).toBeTruthy();
  const ack = await post({ jsonrpc: "2.0", method: "notifications/initialized" }, session);
  expect(ack.status).toBe(202);
  return session;
}

describe("standalone requests (no initialize, no Mcp-Session-Id)", () => {
  it("answers a tools/call as one plain JSON response and mints no session", async () => {
    const res = await post(call(1, "SELECT 1"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("mcp-session-id")).toBeNull();
    const msg = await rpc(res);
    expect(msg.id).toBe(1);
    expect(msg.result.isError).toBeFalsy();
    expect(msg.result.content[0].text).toContain("SELECT 1");

    const health = await (await fetch(url.replace("/mcp", "/healthz"))).json();
    expect(health.sessions).toBe(0);
  });

  it("still serves a 2025-era request that carries clientInfo in _meta but claims no version", async () => {
    const body = call(7, "SELECT 7");
    Object.assign(body.params, {
      _meta: {
        "io.modelcontextprotocol/clientInfo": { name: "test", version: "0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    });
    const res = await post(body, { "Mcp-Method": "tools/call", "Mcp-Name": "sparql_query" });
    expect(res.status).toBe(200);
    expect((await rpc(res)).result.content[0].text).toContain("SELECT 7");
  });

  it("answers parallel calls that even share a JSON-RPC id, each with its own result", async () => {
    maxInFlight = 0;
    const n = 8;
    const results = await Promise.all(
      Array.from({ length: n }, async (_, i) => {
        const res = await post(call(1, `SELECT ${100 + i}`));
        expect(res.status).toBe(200);
        return (await rpc(res)).result.content[0].text as string;
      })
    );
    results.forEach((text, i) => expect(text).toContain(`SELECT ${100 + i}`));
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it("accepts a notification with 202", async () => {
    const res = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(res.status).toBe(202);
  });

  it("still answers an unknown Mcp-Session-Id with 404", async () => {
    const res = await post(call(1, "SELECT 1"), { "Mcp-Session-Id": "does-not-exist" });
    expect(res.status).toBe(404);
  });

});

const MODERN = "2026-07-28";
const envelope = (version = MODERN) => ({
  "io.modelcontextprotocol/protocolVersion": version,
  "io.modelcontextprotocol/clientInfo": { name: "test", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": {},
});
const modernCall = (id: number, query: string) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "sparql_query", arguments: { query }, _meta: envelope() },
});
const modernHeaders = (method: string, name?: string) => ({
  "Mcp-Protocol-Version": MODERN,
  "Mcp-Method": method,
  ...(name ? { "Mcp-Name": name } : {}),
});

describe("spec revision 2026-07-28 (per-request _meta, no session)", () => {
  it("answers a tools/call with resultType and the server's identity", async () => {
    const res = await post(modernCall(1, "SELECT 1"), modernHeaders("tools/call", "sparql_query"));
    expect(res.status).toBe(200);
    expect(res.headers.get("mcp-session-id")).toBeNull();
    const msg = await rpc(res);
    expect(msg.result.resultType).toBe("complete");
    expect(msg.result.content[0].text).toContain("SELECT 1");
    expect(msg.result._meta["io.modelcontextprotocol/serverInfo"].name).toBe("mem-ontology-server");
  });

  it("answers server/discover with the supported versions", async () => {
    const res = await post(
      { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: envelope() } },
      modernHeaders("server/discover")
    );
    expect(res.status).toBe(200);
    const { result } = await rpc(res);
    expect(result.supportedVersions).toContain(MODERN);
    expect(result._meta["io.modelcontextprotocol/serverInfo"].name).toBe("mem-ontology-server");
    expect(result.capabilities.tools).toBeDefined();
  });

  it("lists the same tools in the same order, with cache hints", async () => {
    const legacy = toolNames(await rpc(await post({ jsonrpc: "2.0", id: 3, method: "tools/list" })));
    const res = await post(
      { jsonrpc: "2.0", id: 3, method: "tools/list", params: { _meta: envelope() } },
      modernHeaders("tools/list")
    );
    expect(res.status).toBe(200);
    const msg = await rpc(res);
    expect(toolNames(msg)).toEqual(legacy);
    // The list is the same for every caller and changes only with a deploy.
    expect(msg.result.ttlMs).toBe(3_600_000);
    expect(msg.result.cacheScope).toBe("public");
  });

  it("answers parallel calls that share a JSON-RPC id, each with its own result", async () => {
    maxInFlight = 0;
    const results = await Promise.all(
      Array.from({ length: 8 }, async (_, i) => {
        const res = await post(modernCall(1, `SELECT ${200 + i}`), modernHeaders("tools/call", "sparql_query"));
        expect(res.status).toBe(200);
        return (await rpc(res)).result.content[0].text as string;
      })
    );
    results.forEach((text, i) => expect(text).toContain(`SELECT ${200 + i}`));
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it("rejects an Mcp-Name header that contradicts the body with HeaderMismatch", async () => {
    const res = await post(modernCall(1, "SELECT 1"), modernHeaders("tools/call", "search"));
    expect(res.status).toBe(400);
    expect((await rpc(res)).error.code).toBe(-32020);
  });

  it("rejects a protocol version it does not implement and names the ones it does", async () => {
    const body = modernCall(1, "SELECT 1");
    body.params._meta = envelope("2027-01-01");
    const res = await post(body, { ...modernHeaders("tools/call", "sparql_query"), "Mcp-Protocol-Version": "2027-01-01" });
    expect(res.status).toBe(400);
    const { error } = await rpc(res);
    expect(error.code).toBe(-32022);
    expect(error.data.supported).toContain(MODERN);
  });

  it("asks for the per-request _meta when only the header names 2026-07-28", async () => {
    const res = await post(call(1, "SELECT 1"), modernHeaders("tools/call", "sparql_query"));
    expect(res.status).toBe(400);
    expect((await rpc(res)).error.code).toBe(-32602);
  });

  it("opens no session", async () => {
    const before = (await (await fetch(url.replace("/mcp", "/healthz"))).json()).sessions;
    const res = await post(modernCall(1, "SELECT 1"), modernHeaders("tools/call", "sparql_query"));
    expect(res.status).toBe(200);
    await res.text();
    const after = (await (await fetch(url.replace("/mcp", "/healthz"))).json()).sessions;
    expect(after).toBe(before);
  });
});

describe("server version", () => {
  it("is the package version, in initialize and in 2026-07-28 results", async () => {
    expect(packageVersion).toBe("3.0.0");
    const init = await rpc(
      await post({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
      })
    );
    expect(init.result.serverInfo.version).toBe(packageVersion);

    const modern = await rpc(
      await post(
        { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: envelope() } },
        modernHeaders("server/discover")
      )
    );
    expect(modern.result._meta["io.modelcontextprotocol/serverInfo"].version).toBe(packageVersion);
  });
});

describe("classic initialize + session flow", () => {
  it("still serves tools/call on a session", async () => {
    const session = await openSession();
    const res = await post(call(2, "SELECT 2"), session);
    expect(res.status).toBe(200);
    expect(res.headers.get("mcp-session-id")).toBe(session["Mcp-Session-Id"]);
    expect((await rpc(res)).result.content[0].text).toContain("SELECT 2");
  });

  it("serves parallel calls on one session when their ids differ", async () => {
    const session = await openSession();
    const texts = await Promise.all(
      [11, 12, 13, 14].map(async (id) => (await rpc(await post(call(id, `SELECT ${id}`), session))).result.content[0].text)
    );
    texts.forEach((text, i) => expect(text).toContain(`SELECT ${11 + i}`));
  });
});

describe("tools/list", () => {
  it("returns the same tools in the same order, standalone and on a session", async () => {
    const list = { jsonrpc: "2.0", id: 3, method: "tools/list" };
    const first = toolNames(await rpc(await post(list)));
    const second = toolNames(await rpc(await post(list)));
    const onSession = toolNames(await rpc(await post(list, await openSession())));
    expect(first.length).toBeGreaterThan(0);
    expect(second).toEqual(first);
    expect(onSession).toEqual(first);
  });
});
