import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { Client as V1Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as V1Transport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createHttpServer, type HttpServerHandle } from "../../src/http.js";

vi.hoisted(() => {
  Object.assign(process.env, {
    SPARQL_ENDPOINT: "http://sparql.test/sparql",
    GRAPH_ONTOLOGY: "http://g/ontology",
    GRAPH_SCHULART: "http://g/schulart",
    GRAPH_SCHULFACH: "http://g/schulfach",
    GRAPH_STATE_BY: "http://g/by",
  });
});
vi.mock("../../src/sparql.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/sparql.js")>()),
  querySparql: async (query: string) => ({
    head: { vars: ["q"] },
    results: { bindings: [{ q: { type: "literal", value: query } }] },
  }),
}));
// index.ts starts a stdio server on import; keep it off the test's stdin/stdout.
vi.mock("@modelcontextprotocol/server/stdio", () => ({ serveStdio: () => {} }));

let handle: HttpServerHandle;
let url: URL;
const sessions = async () => (await (await fetch(new URL("/healthz", url))).json()).sessions as number;

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { createServer } = await import("../../src/index.js");
  handle = await createHttpServer({ port: 0, host: "127.0.0.1", log: () => {}, buildMcpServer: () => createServer() });
  url = new URL(`http://127.0.0.1:${handle.port}/mcp`);
});

afterAll(async () => {
  await handle.close();
});

const call = { name: "sparql_query", arguments: { query: "SELECT 42" } };

describe("real MCP clients against the dual-era endpoint", () => {
  // What Claude Code, the claude.ai connector and other deployed clients run.
  it("serves the v1 SDK client: initialize, a session, tools/list, tools/call", async () => {
    const transport = new V1Transport(url);
    const client = new V1Client({ name: "v1-client", version: "0" });
    await client.connect(transport);
    expect(transport.sessionId).toBeTruthy();
    expect(await sessions()).toBe(1);

    expect((await client.listTools()).tools).toHaveLength(9);
    const result = await client.callTool(call);
    expect(JSON.stringify(result.content)).toContain("SELECT 42");

    await transport.terminateSession();
    await client.close();
    expect(await sessions()).toBe(0);
  });

  it("serves the v2 client in its default mode the same way, on a session", async () => {
    const transport = new StreamableHTTPClientTransport(url);
    const client = new Client({ name: "v2-client", version: "0" });
    await client.connect(transport);
    expect(client.getProtocolEra()).toBe("legacy");
    expect(transport.sessionId).toBeTruthy();
    expect(JSON.stringify((await client.callTool(call)).content)).toContain("SELECT 42");
    await transport.terminateSession();
    await client.close();
  });

  it("serves a v2 client that negotiates: it lands on 2026-07-28, without a session", async () => {
    const transport = new StreamableHTTPClientTransport(url);
    const client = new Client({ name: "v2-client", version: "0" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(transport);
    expect(client.getProtocolEra()).toBe("modern");
    expect(transport.sessionId).toBeUndefined();
    expect(await sessions()).toBe(0);

    expect((await client.listTools()).tools).toHaveLength(9);
    expect(JSON.stringify((await client.callTool(call)).content)).toContain("SELECT 42");
    await client.close();
  });
});
