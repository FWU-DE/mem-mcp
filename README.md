# MEM Ontology MCP Server

An MCP (Model Context Protocol) server for querying the MEM (Metadata for Education Media) ontology, which models German school curricula across federal states (Bundesländer).

## Features

The server provides the following tools:

1. **`sparql_query`** — Execute arbitrary SPARQL SELECT queries against the MEM triple store
2. **`list_bundeslaender`** — List all German federal states in the ontology (`code | label | uri | hasData`; `hasData` = this server has Lehrplan data for the state)
3. **`list_schulfaecher`** — List all school subjects for a given state
4. **`list_schularten`** — List all school types for a given state
5. **`find_lehrplaene`** — Find curricula by state, optionally filtered by subject, school type, or grade level
6. **`get_lehrplan_tree`** — Get the hierarchical structure of a Lehrplan (bounded by `depth`, default 2, max 10)
7. **`get_children`** — Get direct children of a specific node (for drilling down into a branch)
8. **`get_kompetenzen`** — Flat catalogue of all descendant nodes (Kompetenzerwartungen, Lernbereiche, Inhalte, …) reachable from matching Lehrpläne, annotated with their class label. Takes the same filters as `find_lehrplaene`.
9. **`search`** — Full-text search across all Lehrplan nodes by keyword (uses Virtuoso `bif:contains`). Returns one row per match with its Lehrplan context: `s | label | parentLabel | lp | lpLabel | bundesland | schulart | schulfach | jahrgangsstufe`. Optional filters: `bundesland`, and with it `schulfach` and/or `schulart` — filtered results stay inside the matching Lehrpläne

The hierarchy tools (`get_lehrplan_tree`, `get_children`, `get_kompetenzen`, `search`) follow parent → child edges via `lp:LP_0000565` ("hat direkten Teil"), the edge every state data graph asserts (children point back via `lp:LP_0000566`). The transitive `obo:BFO_0000051` it specialises lives only in the reasoner's `*/inferences` graphs, which the server does not query.

## Installation

```bash
npm install
npm run build
```

## Configuration

### Environment Variables

All configuration is via a `.env` file in the project root (loaded automatically at startup). Copy the example and edit as needed:

```bash
cp .env.example .env
```

The server will fail at startup if required variables are missing.

**Infrastructure graphs** (required):

| Variable | Description |
|----------|-------------|
| `SPARQL_ENDPOINT` | SPARQL endpoint URL |
| `GRAPH_ONTOLOGY` | Ontology graph URI |
| `GRAPH_SCHULART` | Schulart graph URI |
| `GRAPH_SCHULFACH` | Schulfach graph URI |

**State graphs** (optional, add one per state):

| Variable | Description |
|----------|-------------|
| `GRAPH_STATE_<CODE>` | Graph URI for a state, e.g. `GRAPH_STATE_SN`, `GRAPH_STATE_BY` |

State graphs are discovered dynamically — adding a new state requires only a new `GRAPH_STATE_<CODE>` entry in `.env`.

**Working endpoint:**

```bash
SPARQL_ENDPOINT=https://sparql-mirror.mem.edufeed.org/sparql
```

This is edufeed's nightly mirror of FWU's endpoint `https://mem.bmi.fwu.de/sparql`. Point `SPARQL_ENDPOINT` at the mirror, not at FWU: FWU's endpoint has no standalone ontology / Schulart / Schulfach graphs, which this server requires. The graph URIs that match the mirror (ontology, Schulart, Schulfach, and the state graphs for SN, BY, RP, BE) are the defaults in [`.env.example`](.env.example) — copy them from there, since their versions change.

### Hosted server (no install)

A public instance runs at `https://mcp.mem.edufeed.org/mcp`, no credentials needed. For Claude Code:

```bash
claude mcp add --transport http mem-ontology https://mcp.mem.edufeed.org/mcp
```

In claude.ai or Claude Desktop, add the same URL as a custom connector. The sections below are for running the server locally.

### For Claude Code

Add a `.mcp.json` file in the project root:

```json
{
  "mcpServers": {
    "mem-ontology": {
      "type": "stdio",
      "command": "node",
      "args": ["build/index.js"]
    }
  }
}
```

### For Claude Desktop

Add to your MCP settings configuration file:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Linux: `~/.config/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "mem-ontology": {
      "command": "node",
      "args": ["/absolute/path/to/mem-ontologie-mcp/build/index.js"]
    }
  }
}
```

## Usage Examples

### Find biology curricula for Gymnasium in Sachsen
```
Tool: find_lehrplaene
Arguments: { "bundesland": "SN", "schulfach": "Biologie", "schulart": "Gymnasium" }
```

### Browse the curriculum tree (depth-limited)
```
Tool: get_lehrplan_tree
Arguments: { "lehrplanUri": "https://lp-sachsen.org/resource/522", "depth": 2 }
```

### Drill into a specific node
```
Tool: get_children
Arguments: { "nodeUri": "https://lp-sachsen.org/resource/7052" }
```

### Search for a topic across all states
```
Tool: search
Arguments: { "query": "Wirbeltiere" }
```

### Search within a specific state
```
Tool: search
Arguments: { "query": "Fische", "bundesland": "SN" }
```

### Search within one Schulart and Schulfach
```
Tool: search
Arguments: { "query": "Nachhaltigkeit", "bundesland": "BY", "schulart": "Gymnasium", "schulfach": "Geographie" }
```

## Building a curriculum picker

If you want to consume the same ontology from a web frontend — typically a Bundesland → Schulart → Schulfach → Lehrplan dropdown cascade with a topic-node tree — see [`docs/curriculum-picker.md`](docs/curriculum-picker.md). It documents the query templates, when you need a server proxy (CORS, mostly), and the gotchas (direct `LP_0000565` vs. inferred `BFO_0000051`, untagged labels, the optional Schulart filter).

A runnable reference implementation lives in [`examples/curriculum-picker-demo/`](examples/curriculum-picker-demo/) — Node proxy plus vanilla-JS frontend, no build step. `node proxy.mjs`, then open `http://localhost:5174`.

## State Codes

- **BW** — Baden-Württemberg
- **BY** — Bayern
- **BE** — Berlin
- **BB** — Brandenburg
- **HB** — Bremen
- **HH** — Hamburg
- **HE** — Hessen
- **MV** — Mecklenburg-Vorpommern
- **NI** — Niedersachsen
- **NW** — Nordrhein-Westfalen
- **RP** — Rheinland-Pfalz
- **SL** — Saarland
- **SN** — Sachsen
- **ST** — Sachsen-Anhalt
- **SH** — Schleswig-Holstein
- **TH** — Thüringen

**Note:** Currently, curriculum data is available for **BY** (Bayern), **SN** (Sachsen), **RP** (Rheinland-Pfalz), **BB** (Brandenburg), and **BE** (Berlin).

## Architecture

- **Transport:** stdio (default) or Streamable HTTP (`--http` flag)
- **SDK:** the MCP v2 packages (`@modelcontextprotocol/server`, `@modelcontextprotocol/node`) with `McpServer` and `zod` 4 schemas
- **Data source:** SPARQL endpoint (configurable via `SPARQL_ENDPOINT` env var)
- **Runtime:** Node.js, TypeScript, ES modules

Source files:
- `src/index.ts` — Main MCP server with all tool registrations
- `src/http.ts` — Streamable HTTP transport (Express server)
- `src/sparql.ts` — SPARQL query execution and result formatting

## Development

```bash
npm run build      # Compile TypeScript
npm start          # Run the server (stdio)
npm run start:http # Run the server (HTTP)
```

## HTTP Mode

Run with `--http` flag (or `npm run start:http`) to expose the MCP server as an HTTP service using Streamable HTTP transport. MCP is served on `/mcp` (and `/`); `/healthz` answers `200` without authentication.

**Configuration** (via `.env` or environment variables):

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | HTTP listen port |
| `HTTP_HOST` | `0.0.0.0` | Bind address |
| `OAUTH_ISSUER` | *(unset)* | OIDC issuer (e.g. a Keycloak realm) whose JWTs are accepted. Enables the OAuth resource-server metadata. |
| `OAUTH_AUDIENCE` | `mem-mcp,amb-mcp` | Comma-separated audiences; a token whose `aud` contains any of them is valid |
| `OAUTH_JWKS_URI` | `<issuer>/protocol/openid-connect/certs` | JWKS used to verify token signatures |
| `OAUTH_RESOURCE_URL` | `http://localhost:<PORT>/mcp` | Fallback resource URL advertised when the request's host is unusable or not allowed |
| `HTTP_ALLOWED_HOSTS` | *(unset)* | Comma-separated Host allow-list (DNS-rebinding protection; also bounds the advertised resource URL) |
| `HTTP_ALLOWED_ORIGINS` | *(unset)* | Comma-separated Origin allow-list for CORS |

**Authentication** follows the same model as [nope-mcp](https://git.edufeed.org/edufeed/nope-mcp): the server is an OAuth 2.1 *resource server*, not an authorization server.

- **No token → anonymous read session.** Every tool is a read-only wrapper over a public SPARQL endpoint, so there is nothing a token would unlock. Clients without OAuth support (LM Studio, curl, Open WebUI, …) connect with just the URL.
- **Token supplied → it must be a valid JWT** from `OAUTH_ISSUER` (RS256, matching `iss` and `aud`). An invalid token gets `401` with a `WWW-Authenticate: Bearer resource_metadata="…"` challenge.
- **OAuth discovery** is served at `/.well-known/oauth-protected-resource` (for `/`) and `/.well-known/oauth-protected-resource/mcp` (for `/mcp`) per RFC 9728, pointing at `OAUTH_ISSUER`. Clients that insist on OAuth (claude.ai custom connectors) use it; token issuance and client registration happen at the issuer, never here.
- `API_KEY` from earlier versions is no longer supported and is ignored with a warning.

**Client connection example:**

```bash
# Test with MCP Inspector — no credentials needed
npx @modelcontextprotocol/inspector --url http://localhost:3000/mcp
```

**Protocol revisions.** The endpoint is dual-era; the way a request opens decides how it is served:

| Client sends | Served as |
|---|---|
| `_meta` with `io.modelcontextprotocol/protocolVersion: "2026-07-28"` | MCP revision 2026-07-28: no handshake, no session, one request = one answer. `server/discover`, `Mcp-Method`/`Mcp-Name` header validation, `resultType`, server identity in `_meta`, `ttlMs`/`cacheScope` on lists. |
| `initialize` | A 2025-era session (revisions up to 2025-11-25): `Mcp-Session-Id`, GET stream, DELETE — what Claude Code, claude.ai and other deployed clients use. An unknown session id gets `404`. |
| any other request without `_meta` version and without `Mcp-Session-Id` | Answered by itself as plain JSON under 2025-era rules (stateless mode). |

A 2026-07-28 `tools/call`, several of which may run in parallel:

```bash
curl -s https://mcp.mem.edufeed.org/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: tools/call' \
  -H 'Mcp-Name: list_bundeslaender' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_bundeslaender","arguments":{},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"curl","version":"0"},"io.modelcontextprotocol/clientCapabilities":{}}}}'
```

The headers must agree with the body (`400`, error `-32020` otherwise); an unsupported version gets `400` with error `-32022` and the supported versions. Authentication and the Host/Origin allow-lists apply to both eras alike. stdio serves both eras too: the client's first message picks one.

## Deployment (Docker)

A `Dockerfile` and `docker-compose.yml` are included for self-hosted deployment. The container runs the server in HTTP mode behind your own reverse proxy (TLS is expected to be terminated upstream).

Container images are built by Forgejo Actions on every push to `main` and every `vX.Y.Z` tag, then published to the Forgejo registry at `git.edufeed.org/laoc/mem-mcp`. Available tags: `:latest`, `:main`, `:sha-<short>`, `:vX.Y.Z`.

```bash
# One-time on the deploy host: authenticate to the Forgejo registry.
# Skip this step if the package is set to public in Forgejo.
docker login git.edufeed.org

# First-time setup: configure environment.
cp .env.example .env
# Set OAUTH_ISSUER / OAUTH_RESOURCE_URL / HTTP_ALLOWED_HOSTS for production (see HTTP Mode).

# Deploy / update.
docker compose pull
docker compose up -d

# Logs
docker compose logs -f
```

By default the container binds to `127.0.0.1:3000` on the host, so it's only reachable via a reverse proxy on the same machine. Adjust the `ports:` entry in `docker-compose.yml` if you need LAN exposure.

### Production checklist

Before exposing the service publicly:

- **Pick a hostname.** Replace `mcp.example.org` in the reverse-proxy snippets below with your real FQDN and create the DNS record.
- **Decide on OAuth metadata.** Reads are anonymous either way. Set `OAUTH_ISSUER` (and `OAUTH_RESOURCE_URL=https://mcp.example.org/mcp`) if clients that require OAuth discovery, such as claude.ai custom connectors, should be able to connect; leave it unset for a purely anonymous endpoint.
- **Set `HTTP_ALLOWED_HOSTS`** to your public hostname so the advertised resource URL cannot be steered by a forged `Host`/`X-Forwarded-Host` header.
- **Rate-limit at the edge.** The endpoint is anonymous-public; cap requests per source IP in your reverse proxy.
- **Pin the image tag.** `:latest` makes updates implicit. For deliberate rollouts, change `image:` in `docker-compose.yml` to a release tag (`:vX.Y.Z`) or commit pin (`:sha-<short>`) and bump it on purpose.
- **Confirm registry access.** `git.edufeed.org/laoc/mem-mcp` may be private. If `docker compose pull` fails with `unauthorized`, run `docker login git.edufeed.org` once on the host (or set the package to public in Forgejo).
- **Allow egress to the SPARQL endpoint.** The container must reach `https://sparql-mirror.mem.edufeed.org/sparql` (or whatever `SPARQL_ENDPOINT` points at). If outbound traffic is firewalled, allow-list that host.

### Building locally (development only)

```bash
docker build -t mem-ontology-mcp:dev .
docker run --rm -p 127.0.0.1:3000:3000 --env-file .env mem-ontology-mcp:dev
```

### Reverse proxy example (Caddy)

```caddyfile
mcp.example.org {
    reverse_proxy 127.0.0.1:3000
}
```

### Reverse proxy example (nginx)

```nginx
location /mcp {
    proxy_pass http://127.0.0.1:3000/mcp;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    # Streamable HTTP uses SSE for server->client messages.
    proxy_buffering off;
    proxy_read_timeout 3600s;
}
```

Clients then connect to `https://mcp.example.org/mcp` — no credentials required. The proxy must forward `Host` (or `X-Forwarded-Host`) and `X-Forwarded-Proto`, as the snippets above do, so the OAuth metadata names the public URL.

## License

Unlicense
