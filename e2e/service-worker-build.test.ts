import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test, type Page } from "@playwright/test";

import { fixtureCopyFilter } from "./fixture-copy.ts";
import { acquireE2EWorkerPort, type E2EWorkerPortLease } from "./ports.ts";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const fixtureDir = resolve(repoRoot, "examples/static");
const cliEntry = resolve(repoRoot, "packages/cli/bin/pracht.js");

const WORKER_SOURCE = `import * as manifest from "virtual:pracht/service-worker";
import { serveOffline } from "@pracht/core/service-worker";

serveOffline(manifest, { fallback: "/plain" });
`;

const CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".json": "application/json",
};

/** A static host with no knowledge of pracht: files, `index.html`, and a 404. */
async function startStaticHost(clientDir: string, port: number): Promise<Server> {
  const server = createServer((request, response) => {
    const pathname = decodeURIComponent(new URL(request.url ?? "/", "http://host").pathname);
    const candidates = [pathname, `${pathname.replace(/\/$/, "")}/index.html`].map((path) =>
      resolve(clientDir, `.${path}`),
    );
    const file = candidates.find(
      (candidate) => candidate.startsWith(clientDir) && existsSync(candidate) && extname(candidate),
    );
    if (!file) {
      response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    response
      .writeHead(200, {
        "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
      })
      .end(readFileSync(file));
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  return server;
}

/** Stopping the host is what "offline" means here: nothing emulated, nothing answers. */
function stopHost(server: Server | undefined): Promise<void> {
  if (!server?.listening) return Promise.resolve();
  return new Promise((done) => {
    server.close(() => done());
    server.closeAllConnections();
  });
}

async function workerActivated(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    while (registration.active?.state !== "activated") {
      await new Promise((retry) => setTimeout(retry, 50));
    }
  });
}

function storedPaths(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const paths: string[] = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) paths.push(new URL(request.url).pathname);
    }
    return paths.sort();
  });
}

test("pracht build bundles the service worker and its pages work without a network", async ({
  page,
}) => {
  test.setTimeout(180_000);

  const tempRoot = resolve(repoRoot, ".tmp");
  mkdirSync(tempRoot, { recursive: true });
  const tempDir = mkdtempSync(resolve(tempRoot, "pracht-service-worker-"));
  const exampleDir = resolve(tempDir, "project");
  const clientDir = resolve(exampleDir, "dist/client");
  let host: Server | undefined;
  let portLease: E2EWorkerPortLease | undefined;

  try {
    cpSync(fixtureDir, exampleDir, { filter: fixtureCopyFilter(fixtureDir), recursive: true });
    writeFileSync(resolve(exampleDir, "src/service-worker.ts"), WORKER_SOURCE);
    mkdirSync(resolve(exampleDir, "public"), { recursive: true });
    writeFileSync(resolve(exampleDir, "public/robots.txt"), "User-agent: *\n");

    const output = String(
      execFileSync(process.execPath, [cliEntry, "build"], {
        cwd: exampleDir,
        env: { ...process.env, NODE_OPTIONS: "--experimental-strip-types" },
        stdio: "pipe",
      }),
    );
    expect(output).toContain("Service worker → dist/client/service-worker.js");

    // One classic script at the site root, carrying the build's lists.
    const worker = readFileSync(resolve(clientDir, "service-worker.js"), "utf-8");
    expect(worker).not.toMatch(/^\s*(?:import|export)\b/m);
    expect(worker).toContain("/robots.txt");
    expect(worker).toContain("/about");
    // The client entry registers it; no page needs a script of its own for that.
    const home = readFileSync(resolve(clientDir, "index.html"), "utf-8");
    expect(home).not.toContain("service-worker-register");
    expect(home).toMatch(/<script type="module" src="\/assets\/client-[^"]+\.js">/);

    portLease = await acquireE2EWorkerPort();
    const origin = `http://127.0.0.1:${portLease.port}`;
    host = await startStaticHost(clientDir, portLease.port);

    await page.goto(`${origin}/`);
    await workerActivated(page);
    const precached = await storedPaths(page);
    expect(precached).toContain("/robots.txt");
    expect(precached.some((path) => /^\/assets\/client-.*\.js$/.test(path))).toBe(true);
    // The fallback is downloaded up front; other pages wait for a visit.
    expect(precached).toContain("/plain");
    expect(precached).not.toContain("/about");

    // The first load was not controlled; from here on the worker answers.
    await page.reload();
    await page.goto(`${origin}/about`);
    await expect.poll(() => storedPaths(page)).toContain("/about");

    await stopHost(host);

    // A visited prerendered page loads, with its scripts, from the cache.
    await page.goto(`${origin}/about?utm_source=offline`);
    await expect(page.locator("h1")).toHaveText("About");
    // A page that was never visited is answered with the fallback, in place.
    const fallbackHtml = readFileSync(resolve(clientDir, "plain/index.html"), "utf-8");
    const fallback = await page.goto(`${origin}/posts/hello-world`);
    expect(fallback?.status()).toBe(200);
    expect(await fallback?.text()).toBe(fallbackHtml);
    expect(new URL(page.url()).pathname).toBe("/posts/hello-world");
    // Anything that is not a navigation is left to fail.
    await page.goto(`${origin}/`);
    expect(
      await page.evaluate(() =>
        fetch("/_pracht/state/about.json").then(
          (response) => `status ${response.status}`,
          () => "failed",
        ),
      ),
    ).toBe("failed");
  } finally {
    await stopHost(host);
    portLease?.release();
    rmSync(tempDir, { force: true, recursive: true });
  }
});
