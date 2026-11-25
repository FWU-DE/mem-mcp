#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import {
  querySparql,
  formatResults,
  requireEnv,
  SPARQL_ENDPOINT,
  type SparqlResults,
} from "./sparql.js";
import { SERVER_VERSION } from "./version.js";

// --- Named Graphs ---

// Infrastructure graphs (always included in queries)
const INFRA_GRAPHS = [
  requireEnv("GRAPH_ONTOLOGY"),
  requireEnv("GRAPH_SCHULART"),
  requireEnv("GRAPH_SCHULFACH"),
];

// State graphs — discovered dynamically from GRAPH_STATE_<CODE> env vars
const STATE_GRAPHS: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) {
  if (key.startsWith("GRAPH_STATE_") && value) {
    const code = key.slice("GRAPH_STATE_".length);
    STATE_GRAPHS[code] = value;
  }
}

const ALL_GRAPHS = [...INFRA_GRAPHS, ...Object.values(STATE_GRAPHS)];

function fromClauses(graphs: string[]): string {
  return graphs.map((g) => `FROM <${g}>`).join("\n");
}

/** Return only the graphs relevant for a given Bundesland code. */
function graphsForBundesland(code: string): string[] {
  const stateGraph = STATE_GRAPHS[code];
  return stateGraph ? [...INFRA_GRAPHS, stateGraph] : [...INFRA_GRAPHS];
}

// --- Hierarchy ---

// Parent → child containment: lp:LP_0000565 "hat direkten Teil", the edge every
// state data graph asserts (children point back via lp:LP_0000566). The transitive
// obo:BFO_0000051 it specialises exists only in the reasoner's */inferences graphs
// (Berlin's data repeats it next to LP_0000565), so it adds nothing here.
const HAS_PART = "lp:LP_0000565";

/**
 * Graph pattern binding `v` to a Lehrplan. Bavaria's Fachlehrplan class LP_0002043
 * is not under LP_0000438 in any configured ontology graph (its superclass is
 * LP_0000261 "Curriculares Element"); only the LehrplanPLUS wrapper LP_0000819 is,
 * and that wrapper carries no Schulart/Schulfach. So the Fachlehrplan is added
 * explicitly, and without a Schulart/Schulfach filter the wrapper is hidden
 * (it would only repeat its Fachlehrplan).
 */
function lehrplanPattern(v: string, hideWrapper: boolean): string {
  return (
    `{ ?lpsubclass rdfs:subClassOf* lp:LP_0000438 . ${v} rdf:type ?lpsubclass } UNION { ${v} rdf:type lp:LP_0002043 }` +
    (hideWrapper ? `\n  FILTER NOT EXISTS { ${v} rdf:type lp:LP_0000819 }` : "")
  );
}

// --- Bundesland Lookup ---

const BUNDESLAND_URI: Record<string, string> = {
  BW: "https://w3id.org/lehrplan/ontology/LP_3000049",
  BY: "https://w3id.org/lehrplan/ontology/LP_3000051",
  BE: "https://w3id.org/lehrplan/ontology/LP_3000048",
  BB: "https://w3id.org/lehrplan/ontology/LP_3000057",
  HB: "https://w3id.org/lehrplan/ontology/LP_3000056",
  HH: "https://w3id.org/lehrplan/ontology/LP_3000045",
  HE: "https://w3id.org/lehrplan/ontology/LP_3000050",
  MV: "https://w3id.org/lehrplan/ontology/LP_3000052",
  NI: "https://w3id.org/lehrplan/ontology/LP_3000043",
  NW: "https://w3id.org/lehrplan/ontology/LP_3000044",
  RP: "https://w3id.org/lehrplan/ontology/LP_3000046",
  SL: "https://w3id.org/lehrplan/ontology/LP_3000055",
  SN: "https://w3id.org/lehrplan/ontology/LP_3000047",
  ST: "https://w3id.org/lehrplan/ontology/LP_3000053",
  SH: "https://w3id.org/lehrplan/ontology/LP_3000054",
  TH: "https://w3id.org/lehrplan/ontology/LP_3000031",
};

const BUNDESLAND_NAME: Record<string, string> = {
  "baden-württemberg": "BW",
  "bayern": "BY",
  "berlin": "BE",
  "brandenburg": "BB",
  "bremen": "HB",
  "hamburg": "HH",
  "hessen": "HE",
  "mecklenburg-vorpommern": "MV",
  "niedersachsen": "NI",
  "nordrhein-westfalen": "NW",
  "rheinland-pfalz": "RP",
  "saarland": "SL",
  "sachsen": "SN",
  "sachsen-anhalt": "ST",
  "schleswig-holstein": "SH",
  "thüringen": "TH",
};

/** Resolve a Bundesland name, code, or URI to { code, uri }. */
function resolveBundesland(input: string): { code: string; uri: string } {
  const trimmed = input.trim();

  // Two-letter code (case-insensitive)
  const upper = trimmed.toUpperCase();
  if (BUNDESLAND_URI[upper]) return { code: upper, uri: BUNDESLAND_URI[upper] };

  // Full name (case-insensitive)
  const lower = trimmed.toLowerCase();
  const nameCode = BUNDESLAND_NAME[lower];
  if (nameCode) return { code: nameCode, uri: BUNDESLAND_URI[nameCode] };

  // Already a URI — reverse-lookup the code
  if (trimmed.startsWith("http")) {
    for (const [c, u] of Object.entries(BUNDESLAND_URI)) {
      if (u === trimmed) return { code: c, uri: trimmed };
    }
    return { code: "", uri: trimmed };
  }

  throw new Error(
    `Unknown Bundesland: "${input}". Use a code (BY, SN, RP, ...) or name (Bayern, Sachsen, ...).`
  );
}

// --- SPARQL name resolution helpers ---

async function resolveSchulfachUri(
  name: string,
  bundeslandUri: string,
  graphs: string[]
): Promise<string> {
  const query = `
PREFIX lp: <https://w3id.org/lehrplan/ontology/>
SELECT ?uri
${fromClauses(graphs)}
WHERE {
  ?s lp:LP_0000537 ?uri .
  ?uri rdfs:label ?l .
  ?s lp:LP_0000029 <${bundeslandUri}> .
  FILTER(LCASE(STR(?l)) = "${name.toLowerCase()}")
}
LIMIT 1`;

  const results = await querySparql(query);
  if (results.results.bindings.length === 0) {
    throw new Error(
      `Schulfach "${name}" not found for this Bundesland. Use list_schulfaecher to see available subjects.`
    );
  }
  return results.results.bindings[0].uri.value;
}

async function resolveSchulartUri(
  name: string,
  bundeslandUri: string,
  graphs: string[]
): Promise<string> {
  const query = `
PREFIX lp: <https://w3id.org/lehrplan/ontology/>
SELECT ?uri
${fromClauses(graphs)}
WHERE {
  ?s lp:LP_0000812 ?uri .
  ?uri rdfs:label ?l .
  ?s lp:LP_0000029 <${bundeslandUri}> .
  FILTER(LCASE(STR(?l)) = "${name.toLowerCase()}")
}
LIMIT 1`;

  const results = await querySparql(query);
  if (results.results.bindings.length === 0) {
    throw new Error(
      `Schulart "${name}" not found for this Bundesland. Use list_schularten to see available school types.`
    );
  }
  return results.results.bindings[0].uri.value;
}

/**
 * One row per matched node; of duplicates keep the "Jahrgangsstufe 7" label over "jg7".
 * GROUP_CONCAT sorts grades as text ("1, 10, 2"), so re-sort them by number.
 */
function onePerMatch(bindings: SparqlResults["results"]["bindings"]) {
  const isLong = (b: (typeof bindings)[number] | undefined) =>
    b?.jahrgangsstufe?.value.startsWith("Jahrgang") ?? false;
  const grade = (label: string) => Number(label.match(/(\d+)\s*$/)?.[1] ?? Infinity);
  const byS = new Map<string, (typeof bindings)[number]>();
  for (const b of bindings) {
    const prev = byS.get(b.s.value);
    if (!prev || (!isLong(prev) && isLong(b))) byS.set(b.s.value, b);
  }
  return [...byS.values()].map((b) => {
    const js = b.jahrgangsstufe;
    if (!js?.value.includes(", ")) return b;
    const sorted = js.value.split(", ").sort((x, y) => grade(x) - grade(y)).join(", ");
    return { ...b, jahrgangsstufe: { ...js, value: sorted } };
  });
}

// --- Error wrapper ---

function toolError(msg: string) {
  return {
    content: [{ type: "text" as const, text: msg }],
    isError: true,
  };
}

// --- MCP Server Factory ---

// Arguments are advertised as a closed object, as the zod 3 conversion did,
// while unknown keys are still dropped instead of failing the call.
const toolInput = <T extends z.ZodRawShape>(shape: T) => z.object(shape).meta({ additionalProperties: false });

export function createServer(): McpServer {
  const server = new McpServer(
    { name: "mem-ontology-server", version: SERVER_VERSION },
    // 2026-07-28 cache hint. The tool list is the same for every caller (it
    // does not depend on the token) and changes only with a deploy.
    { cacheHints: { "tools/list": { ttlMs: 3_600_000, cacheScope: "public" } } }
  );

  // Tool 1: Execute arbitrary SPARQL queries
  server.registerTool(
    "sparql_query",
    {
      title: "SPARQL Query",
      description:
        "Execute a SPARQL query against the MEM ontology triple store. " +
        "PREFIX lp: <https://w3id.org/lehrplan/ontology/> is available. " +
        "You MUST include FROM clauses for the graphs you need. " +
        "Available graphs: " +
        [
          ...INFRA_GRAPHS.map((g) => `<${g}>`),
          ...Object.entries(STATE_GRAPHS).map(([code, g]) => `${code}: <${g}>`),
        ].join(", "),
      inputSchema: toolInput({
        query: z.string().describe("The full SPARQL SELECT query to execute"),
      }),
    },
    async ({ query }) => {
      try {
        const results = await querySparql(query);
        return { content: [{ type: "text", text: formatResults(results) }] };
      } catch (e) {
        return toolError(e instanceof Error ? e.message : String(e));
      }
    }
  );

  // Tool 2: List available Bundesländer
  server.registerTool(
    "list_bundeslaender",
    {
      title: "List Bundesländer",
      description:
        "List all German federal states (Bundesländer) in the ontology: code | label | uri | hasData. " +
        "hasData = this server has Lehrplan data for the state.",
      inputSchema: toolInput({}),
    },
    async () => {
      try {
        // Read the 16 Bundesland individuals from the ontology graph and probe each
        // configured state graph for data, instead of scanning every node that
        // carries lp:LP_0000029 (6 s at FWU, 26 s on the mirror).
        const stateGraphs = [...new Set(Object.values(STATE_GRAPHS))];
        // Without FROM NAMED, GRAPH ?g would range over every graph in the store.
        const probe = stateGraphs.length
          ? "EXISTS { GRAPH ?g { ?s lp:LP_0000029 ?uri } }"
          : "false";
        // ?uri is not projected: Virtuoso returns one wrong URI for every row when it
        // sits next to BIND(EXISTS …). The URI comes from BUNDESLAND_URI by code.
        const query = `
PREFIX lp: <https://w3id.org/lehrplan/ontology/>
PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
PREFIX owl: <http://www.w3.org/2002/07/owl#>
SELECT ?code ?label ?hasData
FROM <${INFRA_GRAPHS[0]}>
${stateGraphs.map((g) => `FROM NAMED <${g}>`).join("\n")}
WHERE {
  ?uri a owl:NamedIndividual ; rdfs:label ?label ; skos:altLabel ?code .
  FILTER(lang(?label) = "de" && STRLEN(STR(?code)) = 2 && STRSTARTS(STR(?uri), "https://w3id.org/lehrplan/ontology/LP_30000"))
  BIND(${probe} AS ?hasData)
}
ORDER BY ?label`;

        const results = await querySparql(query);
        const bindings = results.results.bindings.map((b) => {
          const code = b.code.value.toUpperCase();
          const has = b.hasData?.value;
          return {
            code: { type: "literal", value: code },
            label: b.label,
            uri: { type: "uri", value: BUNDESLAND_URI[code] ?? "" },
            hasData: { type: "literal", value: String(has === "1" || has === "true") },
          };
        });
        const text = formatResults({
          head: { vars: ["code", "label", "uri", "hasData"] },
          results: { bindings },
        });
        return { content: [{ type: "text", text }] };
      } catch (e) {
        return toolError(e instanceof Error ? e.message : String(e));
      }
    }
  );

  // Tool 3: List Schulfächer for a Bundesland
  server.registerTool(
    "list_schulfaecher",
    {
      title: "List Schulfächer",
      description:
        "List all school subjects (Schulfächer) for a Bundesland. " +
        "Accepts a state code (BY, SN, RP, ...) or name (Bayern, Sachsen, ...).",
      inputSchema: toolInput({
        bundesland: z
          .string()
          .describe(
            "State code (BY, SN, RP, ...) or name (Bayern, Sachsen, Rheinland-Pfalz, ...)"
          ),
      }),
    },
    async ({ bundesland }) => {
      try {
        const bl = resolveBundesland(bundesland);
        const graphs = graphsForBundesland(bl.code);
        const query = `
PREFIX lp: <https://w3id.org/lehrplan/ontology/>
SELECT DISTINCT ?uri (SAMPLE(?l) AS ?label)
${fromClauses(graphs)}
WHERE {
  ?s lp:LP_0000537 ?uri .
  ?uri rdfs:label ?l .
  ?s lp:LP_0000029 <${bl.uri}> .
  FILTER(lang(?l) = "de")
}
GROUP BY ?uri
ORDER BY ?label`;

        const results = await querySparql(query);
        return { content: [{ type: "text", text: formatResults(results) }] };
      } catch (e) {
        return toolError(e instanceof Error ? e.message : String(e));
      }
    }
  );

  // Tool 4: List Schularten for a Bundesland
  server.registerTool(
    "list_schularten",
    {
      title: "List Schularten",
      description:
        "List all school types (Schularten) for a Bundesland. " +
        "Accepts a state code (BY, SN, RP, ...) or name (Bayern, Sachsen, ...).",
      inputSchema: toolInput({
        bundesland: z
          .string()
          .describe(
            "State code (BY, SN, RP, ...) or name (Bayern, Sachsen, Rheinland-Pfalz, ...)"
          ),
      }),
    },
    async ({ bundesland }) => {
      try {
        const bl = resolveBundesland(bundesland);
        const graphs = graphsForBundesland(bl.code);
        const query = `
PREFIX lp: <https://w3id.org/lehrplan/ontology/>
SELECT DISTINCT ?uri (SAMPLE(?l) AS ?label)
${fromClauses(graphs)}
WHERE {
  ?s lp:LP_0000812 ?uri .
  ?uri rdfs:label ?l .
  ?s lp:LP_0000029 <${bl.uri}> .
}
GROUP BY ?uri
ORDER BY ?label`;

        const results = await querySparql(query);
        return { content: [{ type: "text", text: formatResults(results) }] };
      } catch (e) {
        return toolError(e instanceof Error ? e.message : String(e));
      }
    }
  );

  // Tool 5: Find Lehrpläne
  server.registerTool(
    "find_lehrplaene",
    {
      title: "Find Lehrpläne",
      description:
        "Find curricula (Lehrpläne) by Bundesland, optionally filtered by Schulfach, Schulart, or Jahrgangsstufe. " +
        "Use state codes/names. For Schulfach and Schulart, use the German name as shown by the list tools.",
      inputSchema: toolInput({
        bundesland: z
          .string()
          .describe("State code (BY, SN, RP, ...) or name (Bayern, Sachsen, ...)"),
        schulfach: z
          .string()
          .optional()
          .describe("Optional: subject name in German (e.g. Biologie, Mathematik)"),
        schulart: z
          .string()
          .optional()
          .describe("Optional: school type name (e.g. Gymnasium, Grundschule)"),
        jahrgangsstufe: z
          .number()
          .int()
          .min(1)
          .max(13)
          .optional()
          .describe("Optional: grade level (1-13)"),
      }),
    },
    async ({ bundesland, schulfach, schulart, jahrgangsstufe }) => {
      try {
        const bl = resolveBundesland(bundesland);
        const graphs = graphsForBundesland(bl.code);

        const filters = [`?s lp:LP_0000029 <${bl.uri}> .`];

        if (schulfach) {
          const sfUri = await resolveSchulfachUri(schulfach, bl.uri, graphs);
          filters.push(`?s lp:LP_0000537 <${sfUri}> .`);
        }
        if (schulart) {
          const saUri = await resolveSchulartUri(schulart, bl.uri, graphs);
          filters.push(`?s lp:LP_0000812 <${saUri}> .`);
        }
        if (jahrgangsstufe) {
          const jsUri = `https://w3id.org/lehrplan/ontology/LP_${String(2000000 + jahrgangsstufe).padStart(7, "0")}`;
          filters.push(`?s lp:LP_0000026 <${jsUri}> .`);
        }

        const query = `
PREFIX lp: <https://w3id.org/lehrplan/ontology/>
SELECT DISTINCT ?s ?label
${fromClauses(graphs)}
WHERE {
  ${lehrplanPattern("?s", !schulfach && !schulart)}
  ?s rdfs:label ?label .
  ${filters.join("\n  ")}
}
ORDER BY ?label
LIMIT 50`;

        const results = await querySparql(query);
        return { content: [{ type: "text", text: formatResults(results) }] };
      } catch (e) {
        return toolError(e instanceof Error ? e.message : String(e));
      }
    }
  );

  // Tool 6: Get curriculum tree (has part) — bounded by depth
  server.registerTool(
    "get_lehrplan_tree",
    {
      title: "Get Lehrplan Tree",
      description:
        "Get the hierarchical structure (parent-child via lp:LP_0000565 'hat direkten Teil') of a specific Lehrplan. " +
        "Use a Lehrplan URI obtained from find_lehrplaene. " +
        "The depth parameter controls how many levels deep the tree goes (default 2). " +
        "Use get_children to drill deeper into specific nodes. " +
        "For the flat list of all competency-level labels (the typical 'welche Kompetenzen werden entwickelt?' question) prefer get_kompetenzen.",
      inputSchema: toolInput({
        lehrplanUri: z.string().describe("URI of the Lehrplan (from find_lehrplaene results)"),
        depth: z
          .number()
          .int()
          .min(1)
          .max(10)
          .default(2)
          .describe("How many levels deep to retrieve (default 2)"),
      }),
    },
    async ({ lehrplanUri, depth }) => {
      try {
        // Build UNION clauses for each depth level (1..depth)
        // Level 1: root -> child
        // Level 2: root -> intermediate -> child
        // etc.
        const unions: string[] = [];
        for (let d = 1; d <= depth; d++) {
          if (d === 1) {
            unions.push(
              `{ BIND(<${lehrplanUri}> AS ?parent) . ?parent ${HAS_PART} ?child . }`
            );
          } else {
            // Chain d-1 intermediate hops from root to ?parent, then ?parent -> ?child
            const steps: string[] = [];
            steps.push(`<${lehrplanUri}> ${HAS_PART} ?step1 .`);
            for (let i = 2; i < d; i++) {
              steps.push(`?step${i - 1} ${HAS_PART} ?step${i} .`);
            }
            steps.push(`BIND(?step${d - 1} AS ?parent)`);
            steps.push(`?parent ${HAS_PART} ?child .`);
            unions.push(`{ ${steps.join(" ")} }`);
          }
        }

        const query = `
PREFIX lp: <https://w3id.org/lehrplan/ontology/>
PREFIX obo: <http://purl.obolibrary.org/obo/>
SELECT DISTINCT ?parent ?parentLabel ?child ?childLabel
${fromClauses(ALL_GRAPHS)}
WHERE {
  ${unions.join("\n  UNION\n  ")}
  OPTIONAL { ?parent rdfs:label ?parentLabel . }
  OPTIONAL { ?child rdfs:label ?childLabel . }
}
ORDER BY ?parent ?child`;

        const results = await querySparql(query);

        // Check if any leaf nodes at the deepest level have further children
        const leafUris = new Set<string>();
        const parentUris = new Set<string>();
        for (const binding of results.results.bindings) {
          parentUris.add(binding.parent.value);
          leafUris.add(binding.child.value);
        }
        // Leaves are children that never appear as parents
        const leaves = [...leafUris].filter((u) => !parentUris.has(u));

        let text = formatResults(results);
        if (leaves.length > 0) {
          text += `\n\n(Tree shown to depth ${depth}. Deeper levels may exist. Use get_children to explore further.)`;
        }

        return { content: [{ type: "text", text }] };
      } catch (e) {
        return toolError(e instanceof Error ? e.message : String(e));
      }
    }
  );

  // Tool 7: Get direct children of a node
  server.registerTool(
    "get_children",
    {
      title: "Get Children",
      description:
        "Get the direct children of a specific node in the Lehrplan hierarchy (via lp:LP_0000565 'hat direkten Teil'). " +
        "Use this to drill down into a specific branch after using get_lehrplan_tree.",
      inputSchema: toolInput({
        nodeUri: z
          .string()
          .describe("URI of the node to get children for"),
      }),
    },
    async ({ nodeUri }) => {
      try {
        const query = `
PREFIX lp: <https://w3id.org/lehrplan/ontology/>
PREFIX obo: <http://purl.obolibrary.org/obo/>
SELECT DISTINCT ?child ?childLabel
${fromClauses(ALL_GRAPHS)}
WHERE {
  <${nodeUri}> ${HAS_PART} ?child .
  OPTIONAL { ?child rdfs:label ?childLabel . }
}
ORDER BY ?child`;

        const results = await querySparql(query);
        if (results.results.bindings.length === 0) {
          return {
            content: [{ type: "text", text: "No children found (leaf node)." }],
          };
        }
        return { content: [{ type: "text", text: formatResults(results) }] };
      } catch (e) {
        return toolError(e instanceof Error ? e.message : String(e));
      }
    }
  );

  // Tool 8: Full-text search across Lehrpläne
  server.registerTool(
    "search",
    {
      title: "Search Lehrpläne",
      description:
        "Full-text search over Lehrplan node labels by keyword (Virtuoso bif:contains, prefix-matching — 'Fisch' also matches 'Fische'). " +
        "Returns one row per matching node with its Lehrplan context: s | label | parentLabel | lp | lpLabel | bundesland | schulart | schulfach | jahrgangsstufe. " +
        "Optional filters: bundesland, and (with bundesland) schulfach and/or schulart — filtered results stay inside the matching Lehrpläne. " +
        "NOTE: this matches LABEL TEXT, not concept type. Terms like 'Kompetenz' or 'Lernbereich' return no results because labels carry the competency wording itself (e.g. 'beschreiben…', 'erläutern…'), not the category name. " +
        "To list all competencies of a Lehrplan, use get_kompetenzen instead.",
      inputSchema: toolInput({
        query: z.string().describe("Search term (e.g. 'Fisch', 'Evolution')"),
        bundesland: z
          .string()
          .optional()
          .describe(
            "Optional: state code (BY, SN, RP, ...) or name (Bayern, Sachsen, ...) to limit search"
          ),
        schulfach: z
          .string()
          .optional()
          .describe(
            "Optional: subject name in German (e.g. Biologie, Mathematik) to limit search to a specific subject (requires bundesland)"
          ),
        schulart: z
          .string()
          .optional()
          .describe(
            "Optional: school type name (e.g. Gymnasium, Grundschule) to limit search to a specific school type (requires bundesland)"
          ),
      }),
    },
    async ({ query, bundesland, schulfach, schulart }) => {
      try {
        let graphs: string[] = ALL_GRAPHS;
        const filters: string[] = [];
        if (bundesland) {
          const bl = resolveBundesland(bundesland);
          graphs = graphsForBundesland(bl.code);
          filters.push(`?lp lp:LP_0000029 <${bl.uri}> .`);
          if (schulfach) {
            const sfUri = await resolveSchulfachUri(schulfach, bl.uri, graphs);
            filters.push(`?lp lp:LP_0000537 <${sfUri}> .`);
          }
          // Without a Schulart filter the Lehrplan anchor still needs one (see below).
          const saUri = schulart ? await resolveSchulartUri(schulart, bl.uri, graphs) : undefined;
          filters.push(saUri ? `?lp lp:LP_0000812 <${saUri}> .` : "?lp lp:LP_0000812 ?sa0 .");
        } else if (schulfach || schulart) {
          return toolError("Bundesland is required when filtering by Schulfach or Schulart.");
        }

        const containsExpr = query.trim().split(/\s+/).map(w => `'${w.replace(/'/g, "")}*'`).join(" AND ");
        const de = (v: string) => `FILTER(lang(${v}) = "de" || lang(${v}) = "")`;

        // Match first, then walk up to the Lehrplan: Virtuoso times out when the path
        // starts from an unbound ?lp. Intermediate nodes (Lernbereich, BY's wrapper,
        // SN's Lehrplanfragment) carry lp:LP_0000029 too; only the Lehrplan itself
        // also carries a Schulart.
        // shortcut: a state whose Lehrpläne carry no Schulart (BE's be/data, not configured) needs a different anchor.
        //
        // The 50 matches are picked in a subquery first; the outer part only decorates
        // them. Otherwise Virtuoso computes the context for every match before
        // GROUP BY/LIMIT (unfiltered "Wasser": 17-19 s, BY-filtered: 4-7 s). With filters
        // the walk-up and the filters sit inside the subquery, so the limit applies after
        // filtering and ?lp is projected for the outer context to bind the same Lehrplan.
        const match = `?s rdfs:label ?label . ?label bif:contains "${containsExpr}" .`;
        const walkUp = `?lp ${HAS_PART}+ ?s .`;
        const matches = filters.length
          ? `{ SELECT DISTINCT ?s ?label ?lp WHERE { ${match} ${walkUp} ${filters.join(" ")} } ORDER BY ?s LIMIT 50 }`
          : `{ SELECT DISTINCT ?s ?label WHERE { ${match} } ORDER BY ?s LIMIT 50 }`;
        const decoration = `
    ?lp lp:LP_0000029 ?bl .
    ?lp lp:LP_0000812 ?sa .
    OPTIONAL { ?lp rdfs:label ?lpName . ${de("?lpName")} }
    OPTIONAL { ?bl rdfs:label ?blLabel . ${de("?blLabel")} }
    OPTIONAL { ?sa rdfs:label ?saLabel . ${de("?saLabel")} }
    OPTIONAL { ?lp lp:LP_0000537 ?sf . ?sf rdfs:label ?sfLabel . ${de("?sfLabel")} }
    OPTIONAL { ?lp lp:LP_0000026 ?js . ?js rdfs:label ?jsLabel . FILTER(STRSTARTS(STR(?jsLabel), "Jahrgang")) }`;
        const context = filters.length
          ? decoration.trim()
          : `OPTIONAL {\n    ${walkUp}${decoration}\n  }`;
        // Jahrgangsstufe nodes may carry "Jahrgangsstufe 7" and "jg7": keep the long form.
        const sparql = `
PREFIX lp: <https://w3id.org/lehrplan/ontology/>
PREFIX obo: <http://purl.obolibrary.org/obo/>
SELECT ?s ?label (SAMPLE(?parentName) AS ?parentLabel) ?lp (SAMPLE(?lpName) AS ?lpLabel)
  (SAMPLE(?blLabel) AS ?bundesland) (SAMPLE(?saLabel) AS ?schulart)
  (SAMPLE(?sfLabel) AS ?schulfach) (GROUP_CONCAT(DISTINCT ?jsLabel; separator=", ") AS ?jahrgangsstufe)
${fromClauses(graphs)}
WHERE {
  ${matches}
  OPTIONAL {
    ?parent ${HAS_PART} ?s .
    ?parent rdfs:label ?parentName . ${de("?parentName")}
  }
  ${context}
}
GROUP BY ?s ?label ?lp
ORDER BY ?s
LIMIT 50`;

        const results = await querySparql(sparql);
        const raw = results.results.bindings.length;
        if (raw === 0) {
          return {
            content: [
              { type: "text", text: `No results found for "${query}".` },
            ],
          };
        }
        results.results.bindings = onePerMatch(results.results.bindings);
        let text = formatResults(results);
        // The raw row count hitting 50 is what signals truncation, even after the collapse.
        if (raw === 50) {
          text += "\n\n(Results limited to 50. Try a more specific query or add filters.)";
        }
        return { content: [{ type: "text", text }] };
      } catch (e) {
        return toolError(e instanceof Error ? e.message : String(e));
      }
    }
  );

  // Tool 9: Flat catalogue of all Kompetenzen/Inhalte under matching Lehrpläne
  server.registerTool(
    "get_kompetenzen",
    {
      title: "Get Kompetenzen",
      description:
        "List all educational content of matching Lehrpläne as a flat catalogue: every descendant node (Kompetenzerwartung, Lernbereich, Inhalt zu den Kompetenzen, …) reachable via lp:LP_0000565+ together with its class label (e.g. 'Kompetenzerwartung (BY)') and its parent Lehrplan label. " +
        "This is the right tool for 'Welche Kompetenzen werden in <Bundesland> im Fach <X> in der <Schulart> der Jahrgangsstufe <N> entwickelt?'-style questions. " +
        "Takes the same filters as find_lehrplaene (bundesland required; schulfach, schulart, jahrgangsstufe optional). " +
        "If multiple Lehrpläne match the filter set, results are merged — narrow the filters if the response is truncated.",
      inputSchema: toolInput({
        bundesland: z
          .string()
          .describe("State code (BY, SN, RP, ...) or name (Bayern, Sachsen, ...)"),
        schulfach: z
          .string()
          .optional()
          .describe("Optional: subject name in German (e.g. Biologie, Mathematik)"),
        schulart: z
          .string()
          .optional()
          .describe("Optional: school type name (e.g. Gymnasium, Grundschule)"),
        jahrgangsstufe: z
          .number()
          .int()
          .min(1)
          .max(13)
          .optional()
          .describe("Optional: grade level (1-13)"),
      }),
    },
    async ({ bundesland, schulfach, schulart, jahrgangsstufe }) => {
      try {
        const bl = resolveBundesland(bundesland);
        const graphs = graphsForBundesland(bl.code);

        const filters = [`?lp lp:LP_0000029 <${bl.uri}> .`];
        if (schulfach) {
          const sfUri = await resolveSchulfachUri(schulfach, bl.uri, graphs);
          filters.push(`?lp lp:LP_0000537 <${sfUri}> .`);
        }
        if (schulart) {
          const saUri = await resolveSchulartUri(schulart, bl.uri, graphs);
          filters.push(`?lp lp:LP_0000812 <${saUri}> .`);
        }
        if (jahrgangsstufe) {
          const jsUri = `https://w3id.org/lehrplan/ontology/LP_${String(2000000 + jahrgangsstufe).padStart(7, "0")}`;
          filters.push(`?lp lp:LP_0000026 <${jsUri}> .`);
        }

        const LIMIT = 500;
        // NOTE: the type-label join is required rather than OPTIONAL because Virtuoso
        // mis-evaluates OPTIONAL { ?node rdf:type ?t . ?t rdfs:label ?l } against the
        // configured FROM set (returns ~2 rows instead of all). In practice every node
        // under a Lehrplan has a labelled LP_-prefixed type, so the required join is safe.
        const query = `
PREFIX lp: <https://w3id.org/lehrplan/ontology/>
PREFIX obo: <http://purl.obolibrary.org/obo/>
SELECT DISTINCT ?lpLabel ?typeLabel ?nodeLabel ?node
${fromClauses(graphs)}
WHERE {
  ${lehrplanPattern("?lp", !schulfach && !schulart)}
  ?lp rdfs:label ?lpLabel .
  ${filters.join("\n  ")}
  ?lp ${HAS_PART}+ ?node .
  ?node rdfs:label ?nodeLabel .
  ?node rdf:type ?type .
  ?type rdfs:label ?typeLabel .
  FILTER(STRSTARTS(STR(?type), "https://w3id.org/lehrplan/ontology/"))
  FILTER(lang(?nodeLabel) = "" || lang(?nodeLabel) = "de")
  FILTER(lang(?lpLabel) = "" || lang(?lpLabel) = "de")
  FILTER(lang(?typeLabel) = "" || lang(?typeLabel) = "de")
}
ORDER BY ?lpLabel ?typeLabel ?node
LIMIT ${LIMIT}`;

        const results = await querySparql(query);
        if (results.results.bindings.length === 0) {
          return {
            content: [
              {
                type: "text",
                text:
                  "No Kompetenzen found. Verify the filter set with find_lehrplaene first — if find_lehrplaene returns a Lehrplan but get_kompetenzen is empty, the curriculum likely has no structured child nodes in the triple store yet.",
              },
            ],
          };
        }
        let text = formatResults(results);
        if (results.results.bindings.length === LIMIT) {
          text += `\n\n(Results limited to ${LIMIT}. Narrow the filters — e.g. add a Jahrgangsstufe — to see the rest.)`;
        }
        return { content: [{ type: "text", text }] };
      } catch (e) {
        return toolError(e instanceof Error ? e.message : String(e));
      }
    }
  );

  return server;
}

// --- Start ---

async function main() {
  if (process.argv.includes("--http")) {
    const { startHttpServer } = await import("./http.js");
    startHttpServer(createServer);
  } else {
    // Serves both protocol eras: the client's opening message picks one.
    serveStdio(() => createServer());
    console.error("MEM Ontology MCP Server running on stdio");
    console.error(`SPARQL endpoint: ${SPARQL_ENDPOINT}`);
    console.error(`Infrastructure graphs: ${INFRA_GRAPHS.join(", ")}`);
    console.error(
      `State graphs: ${Object.entries(STATE_GRAPHS).map(([c, g]) => `${c}=${g}`).join(", ") || "(none)"}`
    );
  }
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
