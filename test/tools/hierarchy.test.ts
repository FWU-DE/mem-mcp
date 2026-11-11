import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const { querySparql } = vi.hoisted(() => {
  Object.assign(process.env, {
    SPARQL_ENDPOINT: "http://sparql.test/sparql",
    GRAPH_ONTOLOGY: "http://g/ontology",
    GRAPH_SCHULART: "http://g/schulart",
    GRAPH_SCHULFACH: "http://g/schulfach",
    GRAPH_STATE_RP: "http://g/rp",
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

const HAS_PART = "(obo:BFO_0000051|lp:LP_0000565)";
const ROOT = "http://rp/lehrplan-183-1";

let client: Client;
beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { createServer } = await import("../../src/index.js");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await createServer().connect(serverT);
  client = new Client({ name: "test", version: "0" });
  await client.connect(clientT);
});

beforeEach(() => {
  querySparql.mockReset();
  querySparql.mockResolvedValue({
    head: { vars: ["uri", "parent", "child"] },
    results: { bindings: [{ uri: { type: "uri", value: "http://resolved" } }] },
  });
});

const lastQuery = () => querySparql.mock.calls.at(-1)![0] as string;

describe("hierarchy traversal uses BFO_0000051 or LP_0000565", () => {
  it("get_lehrplan_tree: every level", async () => {
    await client.callTool({ name: "get_lehrplan_tree", arguments: { lehrplanUri: ROOT, depth: 3 } });
    const q = lastQuery();
    expect(q).toContain(`?parent ${HAS_PART} ?child . }`);
    expect(q).toContain(`<${ROOT}> ${HAS_PART} ?step1 .`);
    expect(q).toContain(`?step1 ${HAS_PART} ?step2 .`);
    expect(q).not.toMatch(/obo:BFO_0000051 \?/);
  });

  it("get_children", async () => {
    await client.callTool({ name: "get_children", arguments: { nodeUri: ROOT } });
    expect(lastQuery()).toContain(`<${ROOT}> ${HAS_PART} ?child .`);
  });

  it("get_kompetenzen: transitive", async () => {
    await client.callTool({
      name: "get_kompetenzen",
      arguments: { bundesland: "RP", schulart: "Grundschule", schulfach: "Mathematik" },
    });
    expect(lastQuery()).toContain(`?lp ${HAS_PART}+ ?node .`);
  });

  it("search: parent and Lehrplan walk-up", async () => {
    await client.callTool({ name: "search", arguments: { query: "Zahl" } });
    const q = lastQuery();
    expect(q).toContain(`?parent ${HAS_PART} ?s .`);
    expect(q).toContain(`?lp ${HAS_PART}+ ?s .`);
  });
});

describe("Bavarian Fachlehrpläne (LP_0002043) count as Lehrpläne", () => {
  const union = (v: string) =>
    `{ ?lpsubclass rdfs:subClassOf* lp:LP_0000438 . ${v} rdf:type ?lpsubclass } UNION { ${v} rdf:type lp:LP_0002043 }`;
  const wrapper = (v: string) => `FILTER NOT EXISTS { ${v} rdf:type lp:LP_0000819 }`;

  it("find_lehrplaene with schulart/schulfach: UNION, wrapper not filtered (the filters exclude it)", async () => {
    await client.callTool({
      name: "find_lehrplaene",
      arguments: { bundesland: "RP", schulart: "Gymnasium", schulfach: "Geographie" },
    });
    expect(lastQuery()).toContain(union("?s"));
    expect(lastQuery()).not.toContain(wrapper("?s"));
  });

  it("find_lehrplaene without schulart/schulfach hides the LehrplanPLUS wrapper", async () => {
    await client.callTool({ name: "find_lehrplaene", arguments: { bundesland: "RP" } });
    expect(lastQuery()).toContain(union("?s"));
    expect(lastQuery()).toContain(wrapper("?s"));
  });

  it("get_kompetenzen: UNION on ?lp, wrapper hidden without schulart/schulfach", async () => {
    await client.callTool({ name: "get_kompetenzen", arguments: { bundesland: "RP", schulfach: "Mathematik" } });
    expect(lastQuery()).toContain(union("?lp"));
    expect(lastQuery()).not.toContain(wrapper("?lp"));
    await client.callTool({ name: "get_kompetenzen", arguments: { bundesland: "RP" } });
    expect(lastQuery()).toContain(wrapper("?lp"));
  });
});

describe("list_bundeslaender", () => {
  it("reads the ontology individuals and probes each configured state graph", async () => {
    querySparql.mockResolvedValue({
      head: { vars: ["code", "label", "hasData"] },
      results: {
        bindings: [
          { code: { type: "literal", value: "BE" }, label: { type: "literal", value: "Berlin" }, hasData: { type: "literal", value: "0" } },
          { code: { type: "literal", value: "RP" }, label: { type: "literal", value: "Rheinland-Pfalz" }, hasData: { type: "literal", value: "1" } },
        ],
      },
    });
    const res = await client.callTool({ name: "list_bundeslaender", arguments: {} });
    const q = lastQuery();
    expect(q).toContain("FROM <http://g/ontology>");
    expect(q).toContain("FROM NAMED <http://g/rp>");
    expect(q).not.toContain("FROM <http://g/rp>");
    // the only LP_0000029 pattern is the per-state probe inside GRAPH ?g
    expect(q.match(/LP_0000029/g)).toHaveLength(1);
    expect(q).toContain("EXISTS { GRAPH ?g { ?s lp:LP_0000029 ?uri } }");
    expect((res.content as { text: string }[])[0].text.split("\n")).toEqual([
      "code | label | uri | hasData",
      "---",
      "BE | Berlin | https://w3id.org/lehrplan/ontology/LP_3000048 | false",
      "RP | Rheinland-Pfalz | https://w3id.org/lehrplan/ontology/LP_3000046 | true",
    ]);
  });
});
