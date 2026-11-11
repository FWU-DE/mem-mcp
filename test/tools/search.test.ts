import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const BY = "https://w3id.org/lehrplan/ontology/LP_3000051";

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

const lit = (value: string) => ({ type: "literal", value });
const uri = (value: string) => ({ type: "uri", value });
const VARS = ["s", "label", "parentLabel", "lp", "lpLabel", "bundesland", "schulart", "schulfach", "jahrgangsstufe"];

let client: Client;
beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { createServer } = await import("../../src/index.js");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await createServer().connect(serverT);
  client = new Client({ name: "test", version: "0" });
  await client.connect(clientT);
});

beforeEach(() => querySparql.mockReset());

async function search(args: Record<string, unknown>) {
  const res = await client.callTool({ name: "search", arguments: args });
  return (res.content as { text: string }[])[0].text;
}

/** The last SPARQL text sent (name resolution queries come first). */
const lastQuery = () => querySparql.mock.calls.at(-1)![0] as string;

describe("search", () => {
  it("without filters: Lehrplan context is OPTIONAL and nothing pins ?lp", async () => {
    querySparql.mockResolvedValue({ head: { vars: VARS }, results: { bindings: [] } });
    await search({ query: "Nachhaltigkeit" });
    const q = lastQuery();
    expect(q).toContain(`bif:contains "'Nachhaltigkeit*'"`);
    expect(q).toContain("?parent (obo:BFO_0000051|lp:LP_0000565) ?s");
    expect(q).toMatch(/OPTIONAL \{\s*\?lp \(obo:BFO_0000051\|lp:LP_0000565\)\+ \?s/);
    expect(q).not.toMatch(/\?lp lp:LP_0000029 </);
    // matches are limited before the context join (17–19 s on production graphs otherwise)
    expect(q).toMatch(/\{ SELECT DISTINCT \?s \?label WHERE \{ \?s rdfs:label \?label \. \?label bif:contains [^}]*\} ORDER BY \?s LIMIT 50 \}/);
    expect(q).toMatch(/\?parent rdfs:label \?parentName \. FILTER\(lang\(\?parentName\) = "de"/);
  });

  it("with bundesland + schulart: filters sit on ?lp and the context is required", async () => {
    querySparql
      .mockResolvedValueOnce({ head: { vars: ["uri"] }, results: { bindings: [{ uri: uri("http://sa/gym") }] } })
      .mockResolvedValue({ head: { vars: VARS }, results: { bindings: [] } });
    await search({ query: "Nachhaltigkeit", bundesland: "BY", schulart: "Gymnasium" });
    const q = lastQuery();
    expect(q).not.toMatch(/OPTIONAL \{\s*\?lp \(obo:BFO_0000051\|lp:LP_0000565\)\+ \?s/);
    expect(q).toContain("FROM <http://g/by>");
    // match, walk-up and filters sit INSIDE the LIMIT-50 subquery (limit after filtering);
    // ?lp is projected so the outer context decorates the same Lehrplan
    const inner = q.match(/\{ SELECT DISTINCT \?s \?label \?lp WHERE \{ (.*?) \} ORDER BY \?s LIMIT 50 \}/)?.[1];
    expect(inner).toBeDefined();
    expect(inner).toContain(`bif:contains "'Nachhaltigkeit*'"`);
    expect(inner).toContain("?lp (obo:BFO_0000051|lp:LP_0000565)+ ?s .");
    expect(inner).toContain(`?lp lp:LP_0000029 <${BY}> .`);
    expect(inner).toContain("?lp lp:LP_0000812 <http://sa/gym> .");
    expect(inner).not.toContain("?sa0");
    const outer = q.replace(inner!, "");
    expect(outer).not.toContain(`<${BY}>`);
    expect(outer).toContain("?lp lp:LP_0000812 ?sa .");
  });

  it("with bundesland only: the Schulart anchor sits inside the subquery", async () => {
    querySparql.mockResolvedValue({ head: { vars: VARS }, results: { bindings: [] } });
    await search({ query: "Wasser", bundesland: "BY" });
    const inner = lastQuery().match(/\{ SELECT DISTINCT \?s \?label \?lp WHERE \{ (.*?) \} ORDER BY \?s LIMIT 50 \}/)?.[1];
    expect(inner).toContain(`?lp lp:LP_0000029 <${BY}> .`);
    expect(inner).toContain("?lp lp:LP_0000812 ?sa0 .");
  });

  it("reports no results", async () => {
    querySparql.mockResolvedValue({ head: { vars: VARS }, results: { bindings: [] } });
    expect(await search({ query: "xyzzy" })).toBe('No results found for "xyzzy".');
  });

  it("schulart without bundesland is refused", async () => {
    const res = await client.callTool({ name: "search", arguments: { query: "x", schulart: "Gymnasium" } });
    expect(res.isError).toBe(true);
    expect(querySparql).not.toHaveBeenCalled();
  });

  it("formats nine columns, one row per match, keeping the long Jahrgangsstufe label", async () => {
    const row = (js: string) => ({
      s: uri("http://by/1"),
      label: lit("Nachhaltigkeit von Lebensmitteln"),
      parentLabel: lit("Ländliche Räume Europas"),
      lp: uri("http://by/lp7"),
      lpLabel: lit("Geographie 7"),
      bundesland: lit("Bayern"),
      schulart: lit("Gymnasium"),
      schulfach: lit("Geographie"),
      jahrgangsstufe: lit(js),
    });
    querySparql.mockResolvedValue({
      head: { vars: VARS },
      results: { bindings: [row("jg7"), row("Jahrgangsstufe 7")] },
    });
    const lines = (await search({ query: "Nachhaltigkeit" })).split("\n");
    expect(lines[0]).toBe(VARS.join(" | "));
    expect(lines.slice(2)).toEqual([
      "http://by/1 | Nachhaltigkeit von Lebensmitteln | Ländliche Räume Europas | http://by/lp7 | Geographie 7 | Bayern | Gymnasium | Geographie | Jahrgangsstufe 7",
    ]);
    expect(lines.join("\n")).not.toContain("Results limited");
  });

  it("sorts Jahrgangsstufen numerically", async () => {
    querySparql.mockResolvedValue({
      head: { vars: VARS },
      results: {
        bindings: [{
          s: uri("http://rp/1"),
          label: lit("Zahlen"),
          jahrgangsstufe: lit("Jahrgangsstufe 1, Jahrgangsstufe 10, Jahrgangsstufe 2"),
        }],
      },
    });
    const text = await search({ query: "Zahl" });
    expect(text).toContain("| Jahrgangsstufe 1, Jahrgangsstufe 2, Jahrgangsstufe 10");
  });

  it("notes the limit whenever the raw rows hit 50, even if fewer remain after the collapse", async () => {
    const bindings = Array.from({ length: 50 }, (_, i) => ({
      s: uri(`http://by/${i % 25}`),
      label: lit("Wasser"),
      jahrgangsstufe: lit(i < 25 ? "jg7" : "Jahrgangsstufe 7"),
    }));
    querySparql.mockResolvedValue({ head: { vars: VARS }, results: { bindings } });
    const lines = (await search({ query: "Wasser" })).split("\n");
    expect(lines.filter((l) => l.startsWith("http://by/"))).toHaveLength(25);
    expect(lines.at(-1)).toBe("(Results limited to 50. Try a more specific query or add filters.)");
  });
});
