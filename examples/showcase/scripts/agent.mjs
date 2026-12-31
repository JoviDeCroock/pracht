#!/usr/bin/env node
/**
 * A signed agent for the Launchpad showcase.
 *
 *   node scripts/agent.mjs                        # against http://localhost:5173
 *   node scripts/agent.mjs --url https://…        # against a deployment
 *   node scripts/agent.mjs --search api           # compare HTTP and MCP without writing
 *   node scripts/agent.mjs --unsigned             # no signature: watch the policy bite
 *   node scripts/agent.mjs --keys                 # print the public key to pin
 *
 * It walks the HTTP projection, then the remote MCP endpoint at /mcp, signing
 * every request per draft-meunier-web-bot-auth-architecture-02
 * (Ed25519 over `("@authority" "signature-agent")`, tag `web-bot-auth`) using a
 * keypair derived from the seed constant below. The *public* half is pinned in
 * src/routes.ts, so the server can verify it with no network fetch.
 *
 * Deriving the key from a seed rather than committing a private key file keeps
 * this file self-contained and makes it obvious the material is demo-only.
 */

import { createHash, createPrivateKey, createPublicKey, sign as edSign } from "node:crypto";
import { isDeepStrictEqual, parseArgs } from "node:util";

const AGENT_DOMAIN = "demo-agent.launchpad";
const SEED_PHRASE = "pracht-showcase-demo-agent-v1";

// --- key material -----------------------------------------------------------

const seed = createHash("sha256").update(SEED_PHRASE).digest();
const privateKey = createPrivateKey({
  // PKCS#8 header for an Ed25519 private key, followed by the 32-byte seed.
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
  format: "der",
  type: "pkcs8",
});
const publicJwk = createPublicKey(privateKey).export({ format: "jwk" });
// RFC 8037 thumbprint: SHA-256 over the canonical JWK, base64url.
const keyId = createHash("sha256")
  .update(JSON.stringify({ crv: publicJwk.crv, kty: publicJwk.kty, x: publicJwk.x }))
  .digest("base64url");

// --- argv -------------------------------------------------------------------

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "http://localhost:5173" },
    unsigned: { type: "boolean" },
    keys: { type: "boolean" },
    search: { type: "string" },
  },
});

const baseUrl = values.url.replace(/\/$/, "");
const signed = !values.unsigned;

if (values.keys) {
  console.log(JSON.stringify({ x: publicJwk.x, agent: AGENT_DOMAIN, keyId }, null, 2));
  process.exit(0);
}

// --- signing ----------------------------------------------------------------

function signatureHeaders(url) {
  const authority = new URL(url).host;
  const now = Math.floor(Date.now() / 1000);
  const signatureAgent = `"https://${AGENT_DOMAIN}"`;
  const params =
    `("@authority" "signature-agent");created=${now};expires=${now + 300}` +
    `;keyid="${keyId}";alg="ed25519";tag="web-bot-auth"`;
  const base = [
    `"@authority": ${authority}`,
    `"signature-agent": ${signatureAgent}`,
    `"@signature-params": ${params}`,
  ].join("\n");

  return {
    "signature-agent": signatureAgent,
    "signature-input": `sig1=${params}`,
    signature: `sig1=:${edSign(null, Buffer.from(base, "utf-8"), privateKey).toString("base64")}:`,
  };
}

// --- transport --------------------------------------------------------------

async function call(capability, input = {}, options = {}) {
  const path = `/api/capabilities/${capability.replaceAll(".", "/")}`;
  const url = `${baseUrl}${path}`;
  const headers = { "content-type": "application/json" };
  if (signed) Object.assign(headers, signatureHeaders(url));
  if (options.confirm) headers["x-pracht-confirm"] = options.confirm;

  const started = Date.now();
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(input),
  });
  const body = await response.json().catch(() => ({ ok: false, error: { code: "invalid_json" } }));
  return { status: response.status, ms: Date.now() - started, ...body };
}

let rpcId = 0;

/**
 * The remote MCP projection: one stateless Streamable HTTP endpoint, no session
 * handshake. The same Web Bot Auth headers verify here, so a signed client gets
 * the same identity it gets on `/api/capabilities/*` — policy belongs to the
 * capability, not the transport.
 */
async function rpc(method, params) {
  const url = `${baseUrl}/mcp`;
  const headers = { "content-type": "application/json", accept: "application/json" };
  if (signed) Object.assign(headers, signatureHeaders(url));

  const started = Date.now();
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, ...(params ? { params } : {}) }),
  });
  const body = await response.json().catch(() => null);
  const ms = Date.now() - started;

  if (!response.ok || body?.error) {
    return {
      status: response.status,
      ms,
      ok: false,
      error: { code: body?.error?.code ?? "transport_error", message: body?.error?.message ?? "" },
    };
  }
  const result = body?.result;
  // An execution failure is a *result*, not a JSON-RPC error: the call worked,
  // and the model has to read the failure to react to it.
  if (result?.isError) {
    return {
      status: response.status,
      ms,
      ok: false,
      error: {
        code: result._meta?.["io.pracht/error"]?.code ?? "tool_error",
        message: result.content?.[0]?.text ?? "",
      },
    };
  }
  return { status: response.status, ms, ok: true, data: result?.structuredContent ?? result };
}

// --- output -----------------------------------------------------------------

const c = {
  dim: (s) => `[2m${s}[0m`,
  bold: (s) => `[1m${s}[0m`,
  green: (s) => `[32m${s}[0m`,
  yellow: (s) => `[33m${s}[0m`,
  red: (s) => `[31m${s}[0m`,
  cyan: (s) => `[36m${s}[0m`,
};

let step = 0;
function report(label, result) {
  step += 1;
  const code = result.ok ? "ok" : (result.error?.code ?? "error");
  const paint = result.ok ? c.green : result.status === 409 ? c.yellow : c.red;
  console.log(
    `${c.dim(String(step).padStart(2, " "))} ${c.bold(label.padEnd(34))} ` +
      `${paint(String(result.status).padEnd(4))} ${paint(code.padEnd(26))} ${c.dim(`${result.ms}ms`)}`,
  );
  const payload = result.ok ? result.data : result.error;
  if (payload) {
    console.log(c.dim(`   ${JSON.stringify(payload).slice(0, 160)}`));
  }
}

// --- the run ----------------------------------------------------------------

console.log();
console.log(c.bold(`  Launchpad agent  →  ${baseUrl}`));
console.log(
  c.dim(
    `  identity: ${signed ? `${AGENT_DOMAIN} (keyid ${keyId.slice(0, 12)}…)` : "unsigned — no Web Bot Auth headers"}`,
  ),
);
console.log();

if (values.search !== undefined) {
  // Match the playground's useCapability("projects.search") call.
  const input = { query: values.search, limit: 5 };
  console.log(`  Search for ${JSON.stringify(input.query)} at ${baseUrl}/playground`);
  const http = await call("projects.search", input);
  const mcp = await rpc("tools/call", { name: "projects_search", arguments: input });
  report("HTTP projects.search", http);
  report("MCP  projects_search", mcp);

  if (!http.ok || !mcp.ok || !Array.isArray(http.data?.projects)) process.exit(1);
  if (!isDeepStrictEqual(http.data, mcp.data)) {
    console.error("  The two searches returned different results.");
    process.exit(1);
  }

  console.log(`  Both returned ${http.data.count} project(s)`);
  for (const project of http.data.projects) {
    console.log(
      `  • ${JSON.stringify(project.name)} — ${project.status} (${project.deploys} deploys)`,
    );
  }
  process.exit(0);
}

report("agent.whoami", await call("agent.whoami"));
report("agent.brief (require policy)", await call("agent.brief"));
report("projects.search", await call("projects.search", { query: "", limit: 5 }));

const created = await call("projects.create", {
  name: `Vega ${Math.floor(Math.random() * 1000)}`,
  summary: "Created by the demo agent.",
});
report("projects.create", created);

const projectId = created.ok ? created.data.project.id : "corvus";
const idempotencyKey = `agent-${Date.now()}`;
report("projects.deploy", await call("projects.deploy", { projectId, idempotencyKey }));
report(
  "projects.deploy (same key, retry)",
  await call("projects.deploy", { projectId, idempotencyKey }),
);

console.log();
console.log(c.cyan("  Remote MCP — the same graph, one endpoint at /mcp"));

const listed = await rpc("tools/list");
report("mcp: tools/list", listed);
if (listed.ok) {
  const names = (listed.data.tools ?? []).map((tool) => tool.name);
  console.log(c.dim(`   tools: ${names.join(", ") || "(none)"}`));
  console.log(
    names.includes("projects_archive")
      ? c.red("   projects_archive is listed — this showcase should keep archive HTTP-only")
      : c.dim("   projects_archive absent: this showcase keeps archive HTTP-only"),
  );
}
report(
  "mcp: tools/call projects_search",
  await rpc("tools/call", { name: "projects_search", arguments: { query: "", limit: 3 } }),
);
report("mcp: tools/call agent_brief", await rpc("tools/call", { name: "agent_brief" }));

console.log();
console.log(c.cyan("  Destructive flow — projects.archive"));

const archiveInput = { projectId: "corvus", reason: "Superseded by the demo agent run." };
const prepared = await call("projects.archive", archiveInput);
report("archive: prepare (no token)", prepared);

const token = prepared.error?.confirmationToken;
if (!token) {
  console.log();
  console.log(
    c.dim(
      "  No confirmation token. Human approval binds to the end user, and a signed agent alone\n" +
        "  names only the agent — sign in and use the browser flow at /app.",
    ),
  );
  console.log();
  process.exit(0);
}

const committed = await call("projects.archive", archiveInput, { confirm: token });
report("archive: commit (token)", committed);

if (!committed.ok && committed.error?.code === "confirmation_pending") {
  console.log();
  console.log(
    `  ${c.yellow("Waiting on a human.")} Approve proposal ${c.bold(
      (committed.error.approvalId ?? "").slice(0, 16) + "…",
    )}`,
  );
  console.log(`  at ${c.cyan(`${baseUrl}/app/approvals`)} — sign in first, then press Approve.`);
  console.log();
  console.log(c.dim("  Polling every 3s for up to 2 minutes…"));

  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const retry = await call("projects.archive", archiveInput, { confirm: token });
    if (retry.ok || retry.error?.code !== "confirmation_pending") {
      report("archive: commit (after decision)", retry);
      break;
    }
    process.stdout.write(c.dim("."));
  }
}

console.log();
console.log(c.dim(`  Audit trail: ${baseUrl}/app/audit`));
console.log();
