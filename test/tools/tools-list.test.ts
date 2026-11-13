import { describe, it, expect, vi } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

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
  querySparql: async () => ({ head: { vars: [] }, results: { bindings: [] } }),
}));
// index.ts starts a stdio server on import; keep it off the test's stdin/stdout.
vi.mock("@modelcontextprotocol/server/stdio", () => ({ serveStdio: () => {} }));

// What a model sees: names, order, titles, descriptions and input schemas of
// every tool. The fixture was written from the server before the move to the
// v2 MCP packages and zod 4; regenerate it only for an intended change.
const pinned = JSON.parse(readFileSync(new URL("./tools-list.json", import.meta.url), "utf8"));

describe("tools/list", () => {
  it("matches the pinned tool definitions", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { createServer } = await import("../../src/index.js");
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await createServer().connect(serverT);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(clientT);

    const { tools } = await client.listTools();
    if (process.env.WRITE_TOOLS_LIST) {
      writeFileSync(new URL("./tools-list.json", import.meta.url), JSON.stringify(tools, null, 2) + "\n");
    }
    expect(tools).toEqual(pinned);

    // The schemas say additionalProperties: false, yet an unknown argument has
    // always been dropped rather than failing the call.
    const result = await client.callTool({ name: "get_children", arguments: { nodeUri: "http://x/1", extra: true } });
    expect(result.isError).toBeFalsy();
  });
});
