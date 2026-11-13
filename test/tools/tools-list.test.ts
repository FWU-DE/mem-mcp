import { describe, it, expect, vi } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

vi.hoisted(() => {
  Object.assign(process.env, {
    SPARQL_ENDPOINT: "http://sparql.test/sparql",
    GRAPH_ONTOLOGY: "http://g/ontology",
    GRAPH_SCHULART: "http://g/schulart",
    GRAPH_SCHULFACH: "http://g/schulfach",
    GRAPH_STATE_BY: "http://g/by",
  });
});
// index.ts starts a stdio server on import; keep it off the test's stdin/stdout.
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: class {
    async start() {}
    async send() {}
    async close() {}
  },
}));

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
  });
});
