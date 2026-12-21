# @pracht/capabilities

## 1.2.0

### Patch Changes

- [#560](https://github.com/JoviDeCroock/pracht/pull/560) [`7ca1ea9`](https://github.com/JoviDeCroock/pracht/commit/7ca1ea98d0c3930160efc88feb1199751aa29532) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - A non-boolean `api.requireSameOrigin` or `createCapabilityHost({ requireSameOrigin })` now throws, instead of a falsy value such as `0` silently turning the same-origin check off.

## 1.1.0

## 1.0.1

## 1.0.0

### Major Changes

- [`e48e678`](https://github.com/JoviDeCroock/pracht/commit/e48e678242b91fcc624a65e18bbd5b59a3564fc7) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Pracht 1.0: the public API is now stable, and breaking changes are reserved for major releases.

### Minor Changes

- [#532](https://github.com/JoviDeCroock/pracht/pull/532) [`ba4eff3`](https://github.com/JoviDeCroock/pracht/commit/ba4eff3ff5211a5a0cdc5d2240e5cd81ae6fb76d) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Render invalid native capability forms with field errors and explicitly retained text, and share grouped validation feedback with enhanced forms.

### Patch Changes

- [#524](https://github.com/JoviDeCroock/pracht/pull/524) [`d7fb440`](https://github.com/JoviDeCroock/pracht/commit/d7fb4404cca88309c5d6b7bfc9d0e820998c29fb) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Each package's npm page now links to its page on the pracht documentation site.

## 0.21.0

### Minor Changes

- [#513](https://github.com/JoviDeCroock/pracht/pull/513) [`d37f96f`](https://github.com/JoviDeCroock/pracht/commit/d37f96ff52b54385f842479597ee5cc729384d5a) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Malformed capability `expose` values (including a non-boolean `expose.mcp` and unknown keys such as `mpc`) and invalid OAuth scopes now fail at definition, in `pracht verify`, and at build time instead of being ignored. An `expose` that is not an inline literal now fails `pracht verify` as it fails the build, and `pracht typegen` and `pracht build` fail when a capability's exposure, scopes, `agentPolicy`, or `middleware` differ between the executed module and its source.

- [#509](https://github.com/JoviDeCroock/pracht/pull/509) [`327403e`](https://github.com/JoviDeCroock/pracht/commit/327403ea7d64beb3d9d4fdaa309cc4b8eace9476) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - An app with `agents.confirmation.mode: "human"` and capabilities now refuses to start (and `pracht build` and `pracht verify` fail) unless `setCapabilityApprovalPrincipalResolver()` or `agents.mcp.auth` can identify the end user, and a destructive call that still resolves no end user is refused with `403 confirmation_unavailable`. To migrate, call `setCapabilityApprovalPrincipalResolver()` from a capability module or a server-only module it imports, returning the signed-in user's id, or protect remote MCP with `agents.mcp.auth`.

- [#502](https://github.com/JoviDeCroock/pracht/pull/502) [`32a4b15`](https://github.com/JoviDeCroock/pracht/commit/32a4b1592155d83a941034a303f5c11e76d77fd5) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - `agents.mcp.allowedOrigins` lets listed browser origins call the remote MCP endpoint with CORS; a preflight from an unlisted origin now gets 403 instead of 405, and a client's JSON-RPC response to the endpoint gets 202 instead of 400.

- [#502](https://github.com/JoviDeCroock/pracht/pull/502) [`0d19bfe`](https://github.com/JoviDeCroock/pracht/commit/0d19bfebe1335149418ebf56c965af03c1e1d56f) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - `pracht verify`, `pracht inspect`, the dev banner, and `/_pracht` now decide whether an `expose.mcp` tool is served with the MCP endpoint's own rule (exported as `mcpToolServing`), so `agents` passed as a shared constant with string module paths no longer reads as unconfigured and scoped tools without `agents.mcp.auth` show as unserved.

- [#502](https://github.com/JoviDeCroock/pracht/pull/502) [`417cda3`](https://github.com/JoviDeCroock/pracht/commit/417cda383a53f9a8de7747640e32481ece543378) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Remote MCP `tools/list` now pages its results (100 tools per page by default, configurable with `agents.mcp.pageSize`), and `expose: { mcp: { scopes } }` limits a tool to OAuth tokens that carry those scopes.

- [#465](https://github.com/JoviDeCroock/pracht/pull/465) [`ed90679`](https://github.com/JoviDeCroock/pracht/commit/ed9067934c91e9e4f1a1fd0a925b8d7e97cffda7) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - `agents.webBotAuth.requireComponents` (for example `["@method", "@path"]`) makes Web Bot Auth signatures verify only when they cover those components, so a captured signature can no longer be replayed onto another endpoint.

### Patch Changes

- [#513](https://github.com/JoviDeCroock/pracht/pull/513) [`4e848b4`](https://github.com/JoviDeCroock/pracht/commit/4e848b4e115e3a3ff747df527e238453d7576ef9) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - App-graph capability entries (`pracht inspect capabilities --json`, `/_pracht`) now carry `webmcpUntrustedContent` when a WebMCP tool sets `untrustedContent`, and a committed `.pracht/app-graph.json` stays current across the upgrade.

- [#457](https://github.com/JoviDeCroock/pracht/pull/457) [`3a9c0f1`](https://github.com/JoviDeCroock/pracht/commit/3a9c0f101e545ffb606498335f280d587d4099c6) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Human-mode approvals now bind the end user (the principal resolver, or the verified OAuth subject on remote MCP), so one user of a shared agent can no longer spend another user's approval.

- [#520](https://github.com/JoviDeCroock/pracht/pull/520) [`40ca0af`](https://github.com/JoviDeCroock/pracht/commit/40ca0af4a8ae20f5994923cdd0298a2fdb8b19e7) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - `defineApi()` body validation and the ISG revalidation webhook now reject request bodies over 1 MiB with a 413 on every adapter, including Cloudflare, Netlify, and Vercel Edge. Raise the limit for one handler with `defineApi({ maxBodySize })`.

- [#502](https://github.com/JoviDeCroock/pracht/pull/502) [`253cbfd`](https://github.com/JoviDeCroock/pracht/commit/253cbfd8d15fb5bd73d4d34e9a1b38170a667a41) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - A capability's `signal` now aborts when the HTTP or remote MCP caller disconnects, and it uses `defineApp({ loaderTimeoutMs })` as its budget instead of a fixed 30 seconds; on the Node adapter `request.signal` no longer aborts as soon as a POST body has been read, and `pracht dev` now aborts it when the client disconnects.

- [#513](https://github.com/JoviDeCroock/pracht/pull/513) [`76e5188`](https://github.com/JoviDeCroock/pracht/commit/76e5188b2b1a5ac646660c36dc3ff114b1ef05ab) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - `createCapabilityHost()` accepts `loaderTimeoutMs` to set each request's budget, as `defineApp()` does, instead of always using 30 seconds.

- [#502](https://github.com/JoviDeCroock/pracht/pull/502) [`b54a359`](https://github.com/JoviDeCroock/pracht/commit/b54a359850b9ca8c7fc5deddd0880e8d1b253c7d) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - A capability module that fails to load now makes only that capability unavailable instead of every capability, page views no longer import capability modules, and the `pracht dev` startup banner reads capabilities from source instead of running their modules, except destructive tools served over remote MCP.

- [#513](https://github.com/JoviDeCroock/pracht/pull/513) [`5299c2c`](https://github.com/JoviDeCroock/pracht/commit/5299c2c808cddf15fbc0197f0a97020cda8b2bc9) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - A capability ended by the request time budget (`loaderTimeoutMs`) now logs a server-side line naming it, and the remote MCP endpoint logs once why it refuses every request when destructive tools cannot run their confirmation flow.

- [#513](https://github.com/JoviDeCroock/pracht/pull/513) [`de917e3`](https://github.com/JoviDeCroock/pracht/commit/de917e3d010d433051102d730440fd45ad702ecf) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - A request answered with a 4xx, including a capability call rejected before it runs, no longer keeps its `signal` and request state in memory until the budget runs out.

- [#513](https://github.com/JoviDeCroock/pracht/pull/513) [`2671f7c`](https://github.com/JoviDeCroock/pracht/commit/2671f7c2d58574ac2e38230721268fdaa790d6d8) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - The published JavaScript no longer carries doc comments, which shrinks an app's server bundle by about a third.

- [#498](https://github.com/JoviDeCroock/pracht/pull/498) [`9bc84fa`](https://github.com/JoviDeCroock/pracht/commit/9bc84fa7c3dce065c89692afd263f16afaaef55e) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Pages now download only the WebMCP tool schemas their route activates instead of every page tool's, and the dev page tools carry WebMCP's `debugging: true` annotation.

## 0.6.1

### Patch Changes

- [`ba566ef`](https://github.com/JoviDeCroock/pracht/commit/ba566ef33c565cf65329f569a66caf320272613f) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Capability HTTP endpoints and the remote MCP endpoint now refuse request bodies over 1 MiB with a 413 instead of buffering them unbounded.

## 0.6.0

### Minor Changes

- [#417](https://github.com/JoviDeCroock/pracht/pull/417) [`5affc0a`](https://github.com/JoviDeCroock/pracht/commit/5affc0adc916c5612a9749b939809aaebacfd7e7) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Loaders, middleware, API routes, `head()`/`headers()`, and capability `run()` now receive `waitUntil(promise)`, which keeps work running after the response on every adapter. Migration: code that builds these args by hand must pass `waitUntil` (for example `waitUntil: () => {}`).

## 0.5.0

### Minor Changes

- [#388](https://github.com/JoviDeCroock/pracht/pull/388) [`ee8b848`](https://github.com/JoviDeCroock/pracht/commit/ee8b848ce7f7d834cac5e6d72acedacfc8907476) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Standalone WebMCP registration now supports current consequential annotations and opt-in cross-origin exposure, while verify reports Chrome's advisory name budgets.

## 0.4.0

### Minor Changes

- [#371](https://github.com/JoviDeCroock/pracht/pull/371) [`3a3148b`](https://github.com/JoviDeCroock/pracht/commit/3a3148b2662e62e0bdbf79b7aa170bf0996be4ce) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Capability audit events and the dev Agents panel identify the verified OAuth account behind remote MCP calls and nested operations.

- [#376](https://github.com/JoviDeCroock/pracht/pull/376) [`cbe1f4d`](https://github.com/JoviDeCroock/pracht/commit/cbe1f4dd63e009cb73e748c0f8cd36f03b21a842) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Capabilities can now reuse Standard JSON Schema validators from APIs, forms, and loader-side validation, with non-literal WebMCP schemas derived server-side instead of bundled into the browser.

- [`04adc90`](https://github.com/JoviDeCroock/pracht/commit/04adc90db6304d3d5d118f27b1114d525668c162) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Add first-party sessions and pages-router parity for middleware, nested shells, capabilities, and agent configuration, while hardening request cancellation, client navigation, development responses, toolchain requirements, and scaffolded agent tooling. The authoring MCP command is now `pracht dev-mcp`, with `pracht mcp` retained as a deprecated alias.

- [#367](https://github.com/JoviDeCroock/pracht/pull/367) [`27e6b80`](https://github.com/JoviDeCroock/pracht/commit/27e6b806ff1c28a6c2b0d9d94ca23361dea9696e) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Applications outside Pracht can now host the capability HTTP and remote MCP pipeline and register lifecycle-owned WebMCP tools.

### Patch Changes

- [#369](https://github.com/JoviDeCroock/pracht/pull/369) [`6ae3d84`](https://github.com/JoviDeCroock/pracht/commit/6ae3d8425fe9760c77a9f9aafc91274bee052c13) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Log API handler and middleware failures in the dev terminal with phase and source-file attribution.

- [#372](https://github.com/JoviDeCroock/pracht/pull/372) [`6684cd8`](https://github.com/JoviDeCroock/pracht/commit/6684cd8356c9112ac933dd20e44464a231e7ad2f) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Keep page metadata, environment checks, route inspection, and prerendered headers consistent across framework tools and adapters.

- [#340](https://github.com/JoviDeCroock/pracht/pull/340) [`a269447`](https://github.com/JoviDeCroock/pracht/commit/a269447293b39d3bf3e23516318e0365c5ca8258) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Add opt-in streaming SSR with deferred loader data using render-to-string 6.7 and Preact 10 or 11.

- [#370](https://github.com/JoviDeCroock/pracht/pull/370) [`1014efe`](https://github.com/JoviDeCroock/pracht/commit/1014efe3f75b98fef02c32c364990ac5302fba8b) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Capability examples now compile with typed run inputs.

## 0.3.0

### Minor Changes

- [#344](https://github.com/JoviDeCroock/pracht/pull/344) [`3b0fdf7`](https://github.com/JoviDeCroock/pracht/commit/3b0fdf74944fb4db70ad7006678c05ca3b596be8) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Serve `destructive` capabilities over remote MCP with `agents: { mcp: { destructive: true } }`, and ship `createSqlApprovalStore()` as the first durable approval store.
  
  The opt-in keeps the server-verified prepare/commit gate, requires a durable approval store and a valid identity source in human mode, and carries confirmation tokens in MCP `_meta`. Without it, destructive MCP declarations stay unserved. Inspection loads applied setup middleware, preserves effective MCP status in capability and agent reports, and confines confirmed composition to the active request. Updated starter skills document the new transport contract.

- [#341](https://github.com/JoviDeCroock/pracht/pull/341) [`7ae02fe`](https://github.com/JoviDeCroock/pracht/commit/7ae02feeb2a46dcba8457c861015b48680c6a388) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - `pracht eval` scenarios can now run over the remote MCP transport with `"transport": "mcp"`.
  
  A scenario that opts in performs a real `initialize` handshake against the app's
  MCP endpoint (`/mcp`, or `"mcpPath"`) and issues every step as a `tools/call`
  with the projected tool name, so an `expose.mcp` capability is proven the way an
  MCP host reaches it. Expectations stay portable between transports: `ok` mirrors
  `isError`, `output` matches `structuredContent`, `errorCode` reads the
  projection's error metadata, and `status` is the capability dispatch status
  (read from the projection's status metadata, not the JSON-RPC POST, which is 200
  for every answered call). `signAs` signs the JSON-RPC POSTs, so an
  `agentPolicy: "require"` capability is provable over MCP too.
  
  Three MCP limits fail the scenario with an explanation instead of passing
  quietly: a capability the endpoint does not project, a step header other than
  `authorization` (the projection forwards nothing else), and the destructive
  confirmation flow — destructive capabilities cannot be served over MCP today, so
  no MCP tool can answer `confirmation_required`; `confirm` is wired to the
  `tools/call` `_meta` for when that opt-in lands. The default stays `"http"`;
  existing scenarios are unchanged.

- [#351](https://github.com/JoviDeCroock/pracht/pull/351) [`0e7da8a`](https://github.com/JoviDeCroock/pracht/commit/0e7da8a2339b3583c6e8c4d67fc22a969b3b816c) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Align the WebMCP projection with the current spec and its shipping hosts (ChatGPT desktop browser, Chrome/Edge origin trial).
  
  Page tools now resolve `execute()` to the capability envelope as a plain value — the host serializes it per the spec — instead of MCP-style content blocks, which reached agents double-encoded. Descriptors gain the capability `title`, the remote MCP projection's effect-derived hint set (`readOnlyHint`/`destructiveHint`/`idempotentHint`), and, via the new `expose.webmcp: { untrustedContent: true }` options form, the `untrustedContentHint` annotation. The shim targets `document.modelContext` only: the getter landed in Chromium 150 and the deprecated `navigator.modelContext` alias was removed in 152, so pre-150 origin-trial builds are no longer targeted. Names outside the WebMCP tool-name grammar are rejected at registry resolution and by `pracht verify`, which also warns when a page tool sits behind an effective `agentPolicy: "require"` (unsigned page fetches always 401) and when tool or parameter descriptions exceed the published agent-legibility budgets. Type note: the exported `CapabilityExposure` and `CapabilityProjection` shapes gained required `webmcpUntrustedContent` (and `title` on the projection) fields — code constructing these objects by hand needs the new fields.

## 0.2.0

### Minor Changes

- [#275](https://github.com/JoviDeCroock/pracht/pull/275) [`e0bd8a9`](https://github.com/JoviDeCroock/pracht/commit/e0bd8a928f8248664859d8ea0d9a9c78ae76e815) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Harden remote MCP capability composition, verified agent identity, and audit
  attribution.
  
  `CapabilityAuditEvent` gains `via`, which attributes server-side composition to
  the trusted HTTP or MCP request that caused it. Audit hooks receive immutable
  event and identity snapshots, including through request-local callbacks.
  
  MCP-originated `invokeCapability()` calls now re-apply the callee's
  `agentPolicy` and reject destructive effects before middleware or capability
  code can run. Trusted MCP provenance is bound to both the incoming transport
  request and the synthesized capability request, so adapter contexts that retain
  either request cannot escape the nested-call guard. Private non-destructive
  composition and named middleware remain available.
  
  Verified Web Bot Auth identity is exposed as a read-only immutable snapshot on
  request contexts, capability hosts, audit events, and test hosts. Binding that
  identity to frozen or sealed ordinary application contexts preserves their
  receivers, private fields, array branding, callable construction and property
  surfaces, reflection behavior, and writable source fields, including live
  descriptors, prototype changes made through another retained reference, and
  overlays frozen after retained source updates. Application-defined
  `Symbol.toStringTag` brands do not change whether an ordinary context can be
  overlaid. Immutable native built-ins, including platform globals and
  cross-realm instances, fail closed based on their actual prototypes because an
  overlay cannot preserve their internal slots; wrap them in a fresh mutable
  request-context object. Reusing a context across different
  verified identities fails closed, including when immutable contexts require an
  overlay, and reflected methods and accessors preserve their original
  private-field receivers across integrity operations. Receiver-bound helpers on
  immutable contexts continue to observe the original object, so apps that need
  helpers to read `agent` or middleware-added state should supply a mutable
  per-request context. Every one of these fail-closed cases is delivered as a
  response — a 500 from `handlePrachtRequest()`, an `internal_error` envelope from
  `invokeCapability()` — never as a rejection out of the adapter. HTTP and MCP
  composition retain the transport-verified identity even when application code
  supplies a replacement context object to `invokeCapability()`.

- [#264](https://github.com/JoviDeCroock/pracht/pull/264) [`7de4718`](https://github.com/JoviDeCroock/pracht/commit/7de4718761cb2fe1427f1a3c5ece8ffe6f2a1778) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Add a durable approval store for destructive capabilities.
  
  The stateless prepare/commit flow proves a commit is bound to one principal,
  one capability, and one exact input — but a captured token replays until it
  expires, and the calling agent can hand its own token straight back to itself.
  
  `setCapabilityApprovalStore()` closes the replay gap. Prepare records a
  proposal (keyed by a secret-derived digest of principal + capability + input +
  approval mode, so repeated prepares address one proposal without exposing
  low-entropy principals); commit verifies the HMAC first, then consumes the
  proposal exactly once. Store-backed tokens use a distinct version and bind the
  approval mode, so rolling deployments fail closed on older or differently
  configured replicas. `agents.confirmation.mode: "human"` also closes the
  self-approval gap by refusing the commit with `confirmation_pending` until a
  person approves out of band.
  `setCapabilityApprovalPrincipalResolver()` binds proposals to an
  application-authenticated user or tenant; human mode fails closed without that
  identity or a verified Web Bot Auth agent. `createMemoryApprovalStore()` ships
  as the reference implementation for tests, development, and single-instance
  deployments. Durable implementations must atomically insert proposals and
  compare-and-set consumption so concurrent prepares cannot resurrect a commit;
  consumed and rejected proposals stay closed until their TTL expires.
  
  The caller interaction is unchanged: callers still just echo the confirmation
  token. `CapabilityErrorCode` gains `confirmation_pending`, and the error
  payload gains an optional `approvalId`.

- [#265](https://github.com/JoviDeCroock/pracht/pull/265) [`24f412a`](https://github.com/JoviDeCroock/pracht/commit/24f412adaa6f790f6896a554ed6e180151fb5cfe) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Serve capabilities as remote MCP tools over stateless Streamable HTTP.
  
  `defineApp({ agents: { mcp: {} } })` opens one endpoint (default `/mcp`)
  projecting every capability that sets `expose.mcp` as an MCP tool. It is a
  transport adapter, not a second pipeline: `tools/call` synthesizes the request
  the HTTP projection would have received and calls the same dispatch, so input
  validation, named middleware, `agentPolicy`, output validation, and audit
  events are identical across HTTP, WebMCP, and MCP by construction. No MCP SDK
  dependency.
  
  `expose.mcp` does not require `expose.http`, so a capability can be reachable
  by remote agents without a public browser endpoint. Dotted capability names map
  to underscored tool names (`notes.search` → `notes_search`); collisions are a
  `pracht verify` error and the runtime refuses to serve an ambiguous tool list.
  Projected names beyond the 64-character host limit are rejected by verification
  and the runtime as well. Accepted JSON-RPC requests keep protocol errors on HTTP
  200 so Streamable HTTP clients can parse the structured error response.
  Cookie-bearing and browser-originated requests are rejected before capability
  dispatch, `Authorization` is forwarded, and destructive capabilities stay off
  the MCP surface. Rejecting `Origin` and `Sec-Fetch-Site` avoids trusting a
  Host-derived request URL and closes the DNS-rebinding path. Error results keep
  machine-readable details in `_meta` instead of off-schema `structuredContent`.
  The endpoint supports the `2025-11-25` and `2025-06-18` protocol profiles;
  MCP-exposed input and output schemas must be object-rooted until the complete
  `2026-07-28` wire codec ships.
  
  `CapabilityAuditEvent.transport` gains `"mcp"`, `AppGraph` gains
  `mcpEndpoint`, and `pracht dev` prints the endpoint next to the capability
  table (`mcp(unserved)` when `expose.mcp` is declared but no endpoint is
  configured).
  
  MCP audit attribution is internal dispatch state rather than a client-set
  header. A configured endpoint remains protocol-active with an empty graph and
  returns JSON-RPC errors when registry resolution fails. Custom endpoint paths
  are validated as exact same-origin pathnames and accept one trailing slash.
  Malformed non-object `tools/call.arguments` are rejected as JSON-RPC invalid
  params before capability dispatch. App-graph snapshots record MCP endpoint
  activation, moves, and removal, with activation flagged as an agent-surface
  widening by `pracht plan`.
  
  Capability HTTP paths may not collide with the configured MCP endpoint, and
  malformed `initialize` parameters now return JSON-RPC invalid params. MCP tool
  annotations also leave `destructiveHint` unset for `write` capabilities because
  the write effect alone does not prove an operation is purely additive.
  Middleware-produced success envelopes are revalidated against the advertised
  output schema before their data is returned as MCP `structuredContent` and
  before the audit outcome and status are finalized.
  Synthesized MCP requests retain the request-bound capability host, so named
  middleware and capability bodies can compose registered capabilities through
  `invokeCapability()` without losing the active application registry.

### Patch Changes

- [#276](https://github.com/JoviDeCroock/pracht/pull/276) [`1449857`](https://github.com/JoviDeCroock/pracht/commit/14498576af39f9c4e00276128a0ce5f86da6fb6c) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Drop the agent surface from server bundles that do not use it.
  
  `handlePrachtRequest` statically imported the capability dispatch and the Web Bot
  Auth verifier, so every app shipped them whether or not it registered a
  capability or configured `agents` — about 15 KB gzip (a third) of an
  islands-example server bundle.
  
  Both now load on demand, and the vite plugin defines `__PRACHT_AGENT_SURFACE__`
  as `false` for builds whose manifest provably registers neither, which lets the
  bundler eliminate them outright even when `llmsTxt` indexes pages and API
  routes. The analysis is deliberately one-sided: an
  unreadable or non-literal manifest, a parse failure, a spread, a shorthand
  registration, a computed key, or opaque syntax such as a regular-expression
  literal keeps the runtime, and a build that elided the runtime while capabilities
  are registered logs a loud error instead of 404ing quietly. Dev builds always
  keep the runtime so a freshly added capability works without a restart. Escaped
  quoted property names are decoded by the shared static scanner, while escaped
  identifier keys conservatively keep the runtime.

- [#271](https://github.com/JoviDeCroock/pracht/pull/271) [`eb6bd81`](https://github.com/JoviDeCroock/pracht/commit/eb6bd81a757fe697edf04d73570245979de6ce04) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Map capability middleware responses with status 429 to the typed
  `rate_limited` error code across HTTP, MCP, generated clients, and direct server
  invocation while preserving the middleware's `Retry-After` response header.

## 0.1.1

### Patch Changes

- [#253](https://github.com/JoviDeCroock/pracht/pull/253) [`06da850`](https://github.com/JoviDeCroock/pracht/commit/06da850b103bc259ae25bd8c0de79a7ab8e409a0) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Give the capability projection rules one home, and cross-check them in typegen.

  The HTTP path, effect, WebMCP exposure, and input schema of a capability were
  derived twice: once by the Vite plugin's static analysis (capability modules
  must never enter the client graph, so it cannot execute them) and once by the
  app graph, which loads the modules. Both now share
  `extractCapabilityProjection` from `@pracht/capabilities/static`.

  `pracht typegen` cross-checks the executed graph against that static pass and
  fails when they disagree — including when static analysis cannot read an exposed
  capability at all, which is what a computed `expose` or `effect` looks like.
  Without the check, generated types could describe an endpoint the client bundle
  never registers.

## 0.1.0

### Minor Changes

- [#211](https://github.com/JoviDeCroock/pracht/pull/211) [`82286b3`](https://github.com/JoviDeCroock/pracht/commit/82286b3a86e708c11e7287b9251ee62bf9cc0ae3) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - The capability graph: define a typed application operation once and project it to every surface — server code, a generated HTTP endpoint, WebMCP page tools for in-browser agents, the human UI, and llms.txt discovery — with a built-in agent trust layer. See docs/CAPABILITIES.md, docs/AGENT_TRUST.md, docs/LLMS_TXT.md, and the decision log in docs/CAPABILITY_GRAPH.md.

  **Capability core.** The new `@pracht/capabilities` package provides `defineCapability()`: a protocol-neutral operation with a dependency-free JSON Schema subset validator (unsupported keywords are rejected at definition time so they can never silently widen an exposed contract), effect classes (`read`/`write`/`destructive`), named middleware, and explicit exposure. Capabilities register in the app manifest via `defineApp({ capabilities: { ... } })` and are private by default. The package is also the single home of the wire protocol — `capabilityHttpPath()`, the confirmation and transport header names, the `CapabilityErrorCode` union, the envelope types, the schema→TypeScript printer, and the shared static extractor (`@pracht/capabilities/static`) — consumed by the framework, the Vite plugin, and the CLI so the contract cannot drift between packages. Static extraction masks regex literals during entry-point discovery, including regex expression statements after control-flow conditions, and accepts ECMAScript code-point escapes based on their numeric range rather than a fixed digit count.

  Capability validation also enforces the JSON data model at every boundary, including unconstrained/additional properties and schema `const`, `default`, and `enum` values, and applies JSON Schema string lengths by Unicode code point, so multipart files, prototype-named fields, astral Unicode characters, and other JavaScript-only values cannot bypass or distort validation and destructive-call confirmation bindings.

  The shared static extractor used by browser codegen and `pracht verify` ignores comments, string contents, and regex literals when locating capability definitions and registrations, parses both fixed-width and code-point Unicode escapes in inline literals, analyzes the module's default-exported capability, and scopes manifest extraction to the exported `defineApp()` configuration — so examples, commented-out code, or a helper capability defined earlier in the file cannot change the generated capability surface.

  **Projections.** `@pracht/core` resolves the registry and runs one dispatch pipeline (input validation → named middleware → `run()` → output validation) behind every surface: request-scoped `invokeCapability()` for direct server use (loaders, API routes, middleware), `POST /api/capabilities/<name>` with a typed `{ ok, data | error }` envelope, CSRF protection, and production redaction (custom HTTP paths that URL parsing could reinterpret as cross-origin or as a different pathname are rejected), and — via `@pracht/vite-plugin` — the generated `virtual:pracht/capabilities` browser client (`callCapability()`, with `confirm` sugar for confirmation tokens) and `virtual:pracht/webmcp`, a feature-detected WebMCP page-tool shim (`document.modelContext.registerTool`, Chrome origin trial). Direct invocation hosts are bound to their incoming `Request`, so overlapping apps or dev-server generations cannot route a call through another registry. Both virtual modules cost zero bytes when unused.

  **One contract for humans and agents.** `<Form capability="notes.create">` posts the framework's form component straight to the capability endpoint agents call: fields are coerced onto the input schema server-side, `onCapabilityResult` receives the typed envelope, and without JavaScript the endpoint accepts the form-encoded post and answers a successful document submission with a 303 back to the same-origin referring page. Enhanced submissions honor a clicked submitter's `formaction` and follow middleware redirects to their final browser URL, matching that no-JavaScript behavior: a redirect is handed back to the same-origin fetch as a readable target (with relative `Location` values resolved against the endpoint) and the browser navigates itself, so an external OAuth/SSO destination is never fetched through CORS and never submitted twice, and a cross-origin form target falls back to a native document submission (after client-side schema validation, if any). Effect classes drive the client cache: after any successful non-`read` browser call (`callCapability()` or `<Form capability>`) the active route's loader data revalidates automatically — a full reload under islands hydration — and `revalidate: false` opts out per call.

  **Agent trust layer.** Web Bot Auth verification (RFC 9421 HTTP Message Signatures, Ed25519 via WebCrypto, static keys or allowlisted `/.well-known/http-message-signatures-directory` JWKS lookups — fail closed everywhere) opts in via `defineApp({ agents: { webBotAuth } })` and surfaces the verified identity as `context.agent` — now typed end to end (`CapabilityContext`, `PrachtRequestContext`) with `"observe"`/`"require"` policies and per-capability `agentPolicy` overrides. Destructive capabilities may expose over HTTP only, gated by a server-verified prepare/commit confirmation flow (`409 confirmation_required` + short-lived HMAC token bound to principal, capability, and canonical input; requires `PRACHT_CONFIRMATION_SECRET`). The gate runs inside the named middleware chain, so rate limiting sees prepare and invalid-token attempts too. Every dispatch emits a structured audit event (`setCapabilityAuditHook()` / `onCapabilityAudit`) whose transport distinguishes `http`, `server`, and `webmcp`.

  **Discovery & DX.** The opt-in `pracht({ llmsTxt })` option emits llms.txt (https://llmstxt.org) from the resolved app graph — pages, API endpoints, and HTTP-exposed capabilities with effect classes — written at build time and served live in dev; `create-pracht` templates enable it by default. `pracht typegen` emits `src/pracht-capabilities.d.ts` so `invokeCapability()`, `callCapability()`, `<Form capability>`, and the test host infer input/output types from the capability name. `pracht eval` runs scripted agent-task scenarios (with `$steps[n]` references and a `confirm` field for the confirmation flow) against a live app, `--start` managing the server lifecycle. `createCapabilityTestHost()` unit-tests the full pipeline including simulated agent identities. `pracht inspect capabilities`, the MCP `inspect_capabilities` tool, `/_pracht` devtools, and the dev banner all render the same graph — with declared-but-unserved `expose.mcp` labeled `mcp(unserved)` and warned about by `pracht verify` until the remote MCP projection ships.
