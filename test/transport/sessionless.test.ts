import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { createHttpServer, type HttpServerHandle } from "../../src/http.js";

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
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: class {
    async start() {}
    async send() {}
    async close() {}
  },
}));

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

  it("ignores the 2026-07-28 request metadata it does not implement yet", async () => {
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

  // Interim form: the SDK 1.x transport knows protocol versions up to
  // 2025-06-18. When the server moves to an SDK that speaks 2026-07-28, this
  // test is the one to flip.
  it("refuses MCP-Protocol-Version 2026-07-28 with 400", async () => {
    const res = await post(call(1, "SELECT 1"), { "Mcp-Protocol-Version": "2026-07-28" });
    expect(res.status).toBe(400);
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
