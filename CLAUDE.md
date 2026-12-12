# MEM Ontologie MCP Server

## Project Overview

MCP server that queries the MEM (Metadata for Education Media) ontology via a SPARQL endpoint. The ontology models German school curricula across federal states (Bundesländer).

## Architecture

- **Transport:** stdio (default) or Streamable HTTP (`--http` flag)
- **SDK:** MCP v2 — `McpServer` from `@modelcontextprotocol/server` with `registerTool()` and `zod` 4 schemas (wrap arguments with `toolInput()` in `src/index.ts`). `@modelcontextprotocol/sdk` (v1) is a devDependency only: the test client that stands for deployed 2025-era clients.
- **Protocol:** dual-era. Requests with a `_meta` protocol version are served per request as revision 2026-07-28 (`createMcpHandler`); everything else keeps the 2025-era wiring in `src/http.ts` (sessions via `initialize`, or one stateless answer). stdio uses `serveStdio`, which serves both. Never drop the 2025-era leg — claude.ai, Claude Code and edufeed-app depend on it.
- **Tool definitions are pinned** in `test/tools/tools-list.json` (names, order, descriptions, input schemas). Change it only on purpose: `WRITE_TOOLS_LIST=1 npx vitest run test/tools/tools-list.test.ts`.
- **Data source:** SPARQL endpoint, by default edufeed's mirror `https://sparql-mirror.mem.edufeed.org/sparql`
- **Runtime:** Node.js, TypeScript, ES modules

## SPARQL Endpoint

Endpoint: `https://sparql-mirror.mem.edufeed.org/sparql` — edufeed's mirror, synced nightly from FWU's `https://mem.bmi.fwu.de/sparql` (no trailing slash there: `/sparql/` redirects to a login page). FWU updates data only on that endpoint since 2026-12; `sparql.mem.edufeed.org` is stale.

FWU's endpoint has no standalone ontology / Schulart / Schulfach graphs (each state graph embeds its own subset), but this server requires all three. The mirror loads them from the Turtle files on `fwu-de.github.io` under their `owl:versionIRI`, so point `SPARQL_ENDPOINT` at the mirror, not at FWU.

### Named Graphs

Configured via environment variables (see Configuration section). Infrastructure graphs are always included; state graphs are included per-state query. Current defaults in `.env.example`:

- `GRAPH_ONTOLOGY` — Ontologie (always include)
- `GRAPH_SCHULART` — Schulart (always include)
- `GRAPH_SCHULFACH` — Schulfach (always include)
- `GRAPH_STATE_SN` — Sachsen
- `GRAPH_STATE_BY` — Bayern
- `GRAPH_STATE_RP` — Rheinland-Pfalz
- `GRAPH_STATE_BE` — Berlin (shared BE/BB Rahmenlehrpläne, `…/lehrplan/graph/be/data`)

### Ontology Prefixes

```
PREFIX lp:  <https://w3id.org/lehrplan/ontology/>
PREFIX obo: <http://purl.obolibrary.org/obo/>
```

### Key Properties

- `lp:LP_0000565` — parent → child edge the state data graphs (`by/data`, `sn/data`, `rp/data`, …) actually use; children point back via `lp:LP_0000566`. Berlin's data repeats each edge as `obo:BFO_0000051`; the others don't assert it.
- `obo:BFO_0000051` — **has part**, transitive; `LP_0000565` is its sub-property. Materialised only in the `*/inferences` graphs (every ancestor → every descendant). The server traverses the hierarchy with `HAS_PART = lp:LP_0000565` (`src/index.ts`, `+` for descendants); do the same in hand-written queries.
- `obo:BFO_0000050` — part of (inverse of `BFO_0000051`)
- `lp:LP_0000008` — hat Teil; declared as `rdfs:subPropertyOf obo:BFO_0000051`. **State data graphs contain ZERO `lp:LP_0000008` triples** — Virtuoso does no automatic RDFS reasoning, so queries traversing the hierarchy MUST use `lp:LP_0000565` (or include the `*/inferences` graphs, which are not configured by default).
- `lp:LP_0000026` — hat Jahrgangsstufe (grade level)
- `lp:LP_0000029` — von Bundesland (state)
- `lp:LP_0000537` — hat Schulfach (subject)
- `lp:LP_0000812` — für Schulart (school type)
- `lp:LP_0030051` — hat Beschreibung (description)

### Key Per-State Content Classes

State-specific class names carry a `(BY)`, `(SN)`, … suffix. Examples for Bayern:

- `lp:LP_0002046` — Lernbereich (BY)
- `lp:LP_0002049` — Kompetenzerwartung (BY) — the actual "Kompetenz" the user is usually asking about
- `lp:LP_0002050` — Inhalt zu den Kompetenzen (BY)

Equivalent classes exist for other states. The `get_kompetenzen` tool returns these class labels alongside each node so the LLM does not need to memorise the LP_* codes.

### Key Classes

- `lp:LP_0000438` — Lehrplan (abstract, use subClassOf* for reasoning)
- `lp:LP_0000819` — Lehrplan (BY)
- `lp:LP_0000818` — Lehrplan (SN)
- `lp:LP_0000433` — Lehrplan (RP)
- `lp:LP_0000028` — Bildungsgangniveau (parent class)
- `lp:LP_0000111` — Schulart

### Bundesland URIs

- `lp:LP_3000049` — Baden-Württemberg
- `lp:LP_3000051` — Bayern
- `lp:LP_3000048` — Berlin
- `lp:LP_3000057` — Brandenburg
- `lp:LP_3000056` — Bremen
- `lp:LP_3000045` — Hamburg
- `lp:LP_3000050` — Hessen
- `lp:LP_3000052` — Mecklenburg-Vorpommern
- `lp:LP_3000043` — Niedersachsen
- `lp:LP_3000044` — Nordrhein-Westfalen
- `lp:LP_3000046` — Rheinland-Pfalz
- `lp:LP_3000055` — Saarland
- `lp:LP_3000047` — Sachsen
- `lp:LP_3000053` — Sachsen-Anhalt
- `lp:LP_3000054` — Schleswig-Holstein
- `lp:LP_3000031` — Thüringen

### Jahrgangsstufe URIs

Pattern: `lp:LP_200000N` where N = grade level (1-13)
- `lp:LP_2000001` — Jahrgangsstufe 1
- ...through...
- `lp:LP_2000013` — Jahrgangsstufe 13

### Reasoning Pattern

The triple store doesn't support automatic reasoning. Two consequences:

1. **Class hierarchy** — use explicit `rdfs:subClassOf*` property paths:
   ```sparql
   ?lpsubclass rdfs:subClassOf* lp:LP_0000438 .
   ?s rdf:type ?lpsubclass .
   ```
2. **Property hierarchy** — the materialised triple always uses the most specific OR the most general property, never both. For part-of, the data graphs use `lp:LP_0000565` — querying the sub-property `lp:LP_0000008` returns nothing. Either query the super-property directly, or add the per-state `*/inferences` graph (which materialises the inferred triples).

**`search` context.** `search` matches first (`bif:contains`), then walks up with `HAS_PART+` to the Lehrplan — the ancestor carrying both `lp:LP_0000029` and `lp:LP_0000812` (intermediate Lernbereich / BY wrapper / SN Lehrplanfragment nodes carry `LP_0000029` too, but no Schulart). Never start that path from an unbound `?lp`: Virtuoso times out. It returns one row per match: `s | label | parentLabel | lp | lpLabel | bundesland | schulart | schulfach | jahrgangsstufe` (Jahrgangsstufen comma-joined, long `Jahrgangsstufe N` labels only). Filters `bundesland`, `schulfach`, `schulart` (the latter two require `bundesland`) sit on `?lp`, and make the context block required instead of OPTIONAL. Both paths pick the 50 matches in a `LIMIT 50` subquery first (with filters, the walk-up and the filter triples sit inside it and `?lp` is projected); the outer query only adds labels. Joining the context before the limit made Virtuoso decorate every match (17–19 s unfiltered, 4–7 s BY-filtered).

## MCP Tools

- **`sparql_query`** — Execute arbitrary SPARQL SELECT queries
- **`list_bundeslaender`** — List all federal states
- **`list_schulfaecher`** — List school subjects for a state
- **`list_schularten`** — List school types for a state
- **`find_lehrplaene`** — Find curricula by state, subject, school type, grade
- **`get_lehrplan_tree`** — Get hierarchical structure of a Lehrplan (parent → child via `lp:LP_0000565`). `depth` parameter (default 2, max 10) controls how many levels deep the tree goes. Use `get_children` to drill deeper into specific nodes.
- **`get_children`** — Get the direct children of a specific node in the Lehrplan hierarchy (via `lp:LP_0000565`). Use this to drill down into a specific branch after using `get_lehrplan_tree`.
- **`get_kompetenzen`** — Flat catalogue of all descendant nodes (Kompetenzerwartungen, Lernbereiche, Inhalte, …) reachable from matching Lehrpläne via `lp:LP_0000565+`, annotated with their class label. Takes the same filters as `find_lehrplaene`. This is the right tool for "Welche Kompetenzen werden in <Bundesland> im Fach <X> in <Schulart> der Jahrgangsstufe <N> entwickelt?"-style questions.
- **`search`** — Full-text search over Lehrplan node label text (Virtuoso `bif:contains`). Matches LABEL TEXT only, not concept type — terms like "Kompetenz" return nothing. Optional `bundesland` and `schulfach` filters.

## Ontology Documentation

- Class documentation: https://fwu-de.github.io/lehrplan-ontologie/
- SPARQL notebooks with examples: /home/laoc/coding/fwu/mem-sparql-notebooks/

## Configuration

All configuration is via a `.env` file in the project root (loaded automatically at startup). Copy `.env.example` to `.env` and edit as needed.

**Infrastructure graphs** (required):

| Variable | Description |
|----------|-------------|
| `SPARQL_ENDPOINT` | SPARQL endpoint URL |
| `GRAPH_ONTOLOGY` | Ontology graph URI |
| `GRAPH_SCHULART` | Schulart graph URI |
| `GRAPH_SCHULFACH` | Schulfach graph URI |

**State graphs** (dynamic, optional):

| Variable | Description |
|----------|-------------|
| `GRAPH_STATE_<CODE>` | Graph URI for a state, e.g. `GRAPH_STATE_SN`, `GRAPH_STATE_BY` |

Adding a new state requires only adding a `GRAPH_STATE_<CODE>` env var — no code changes.

## Build & Run

```bash
npm install
npm run build
npm start          # stdio mode (default)
npm run start:http # HTTP mode
```

## HTTP Mode

Run with `--http` flag (or `npm run start:http`) to expose the MCP server as an HTTP service using Streamable HTTP transport. MCP on `/mcp` (and `/`), unauthenticated `/healthz`.

**Configuration** (via `.env` or environment variables):

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | HTTP listen port |
| `HTTP_HOST` | `0.0.0.0` | Bind address |
| `OAUTH_ISSUER` | *(unset)* | OIDC issuer (Keycloak realm) whose JWTs are accepted; enables RFC 9728 metadata |
| `OAUTH_AUDIENCE` | `mem-mcp,amb-mcp` | Accepted `aud` values (comma-separated) |
| `OAUTH_JWKS_URI` | `<issuer>/protocol/openid-connect/certs` | JWKS for signature verification |
| `OAUTH_RESOURCE_URL` | `http://localhost:<PORT>/mcp` | Fallback advertised resource URL |
| `HTTP_ALLOWED_HOSTS` | *(unset)* | Host allow-list (DNS rebinding + bounds advertised URL) |
| `HTTP_ALLOWED_ORIGINS` | *(unset)* | CORS origin allow-list |

**Authentication (aligned with nope-mcp, `src/http.ts` + `src/transport/`):** the server is an OAuth *resource server*. No token → anonymous `mcp:read` session (all tools are read-only over a public SPARQL endpoint). Token supplied → must be a valid RS256 JWT from `OAUTH_ISSUER`, else `401` with `WWW-Authenticate: Bearer resource_metadata="…"`. PRM documents are served at `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp`, host-aware behind Traefik (`X-Forwarded-Host`/`-Proto`). There is deliberately NO static `API_KEY` and NO sigbit/mcp-auth-proxy in front: that proxy's DCR response returns `grant_types: null`, which breaks RFC 7591-strict clients like LM Studio (sigbit/mcp-auth-proxy#173).

**Tests:** `npm test` (vitest, `test/transport/*.test.ts`) — covers anonymous access, JWT validation with a local JWKS, PRM/challenge URLs, forwarded-header hardening, session routing, standalone and 2026-07-28 requests (`sessionless.test.ts`), and real v1/v2 clients (`clients.test.ts`).

**Client connection example:**

```bash
# No credentials needed
npx @modelcontextprotocol/inspector --url http://localhost:3000/mcp
```
