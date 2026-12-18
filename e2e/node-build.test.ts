import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import { fixtureCopyFilter } from "./fixture-copy.ts";
import { acquireE2EWorkerPort, type E2EWorkerPortLease } from "./ports.ts";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const fixtureDir = resolve(repoRoot, "examples/basic");
const cliEntry = resolve(repoRoot, "packages/cli/bin/pracht.js");

test("pracht build emits a deployable Node server entry", async () => {
  test.setTimeout(120_000);

  const { exampleDir, tempDir } = createTempExampleDir("pracht-node-build-");
  const distDir = resolve(exampleDir, "dist");
  const serverEntryPath = resolve(exampleDir, "dist/server/server.js");
  let server: ReturnType<typeof spawn> | undefined;
  let portLease: E2EWorkerPortLease | undefined;

  try {
    portLease = await acquireE2EWorkerPort();
    const { port } = portLease;
    const origin = `http://127.0.0.1:${port}`;
    rmSync(distDir, { force: true, recursive: true });

    buildExample(exampleDir, { PRACHT_ADAPTER: "node", PRACHT_ORIGIN: origin });

    expect(existsSync(serverEntryPath)).toBe(true);

    // The ISG manifest stays server-side; it must not be exposed in the
    // publicly served client dir on the Node target.
    expect(existsSync(resolve(exampleDir, "dist/server/isg-manifest.json"))).toBe(true);
    expect(existsSync(resolve(exampleDir, "dist/client/_pracht/isg.json"))).toBe(false);

    const markdownManifest = JSON.parse(
      readFileSync(resolve(exampleDir, "dist/server/markdown-manifest.json"), "utf-8"),
    );
    expect(markdownManifest).toEqual({
      "/": true,
      "/products/1": true,
      "/products/2": true,
      "/products/3": true,
    });
    expect(
      JSON.parse(readFileSync(resolve(exampleDir, "dist/client/_pracht/markdown.json"), "utf-8")),
    ).toEqual(markdownManifest);

    // Pages share header sets, so the manifest stores each once and the
    // server below still answers every page with its own headers.
    const headersManifest = JSON.parse(
      readFileSync(resolve(exampleDir, "dist/server/headers-manifest.json"), "utf-8"),
    );
    expect(headersManifest.version).toBe(2);
    expect(headersManifest.sets.length).toBeLessThan(Object.keys(headersManifest.paths).length);

    const serverSource = readFileSync(serverEntryPath, "utf-8");
    expect(serverSource).toContain('buildTarget = "node"');
    expect(serverSource).toContain("createNodeRequestHandler");
    expect(serverSource).toContain("createServer(handler)");

    server = spawn(process.execPath, [serverEntryPath], {
      cwd: exampleDir,
      env: {
        ...process.env,
        PORT: String(port),
        PRACHT_ORIGIN: origin,
      },
      stdio: "pipe",
    });

    await waitForServer(`http://127.0.0.1:${port}/`);

    const homeResponse = await fetch(`http://127.0.0.1:${port}/`);
    expect(homeResponse.status).toBe(200);
    expect(homeResponse.headers.get("x-pracht-shell")).toBe("public");
    const homeHtml = await homeResponse.text();
    expect(homeHtml).toContain("Pracht starts with an explicit app manifest.");
    expect(homeHtml).not.toContain("/@pracht/client.js");
    expect(homeHtml).toMatch(/<script type="module" src="\/assets\/client-[^"]+\.js"><\/script>/);
    expect(homeHtml).toContain('rel="modulepreload"');

    const agentToolsResponse = await fetch(`http://127.0.0.1:${port}/agent-tools`);
    expect(agentToolsResponse.status).toBe(200);
    const agentToolsHtml = await agentToolsResponse.text();
    expect(agentToolsHtml).not.toContain("<pracht-island");
    // examples/basic leaves `viewTransitions` off, so its islands documents
    // carry no cross-document view transition rule.
    expect(agentToolsHtml).not.toContain("@view-transition");
    expect(agentToolsHtml).toMatch(
      /<script type="module" src="\/assets\/islands-client-[^"]+\.js" data-pracht-webmcp-tools="notes.search"><\/script>/,
    );

    const homeMarkdown = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { accept: "text/markdown" },
    });
    expect(homeMarkdown.headers.get("content-type")).toContain("text/markdown");
    expect(await homeMarkdown.text()).toContain("# Pracht Example");

    const productMarkdown = await fetch(`${origin}/products/1`, {
      headers: { accept: "text/markdown" },
    });
    expect(productMarkdown.headers.get("content-type")).toContain("text/markdown");
    expect(productMarkdown.headers.get("vary")).toContain("Accept");
    expect(await productMarkdown.text()).toBe("# Product 1\n");

    // An SSG page with a `markdown` export and no middleware also gets a
    // `.md` file: its build-time `Accept: text/markdown` answer, linked from
    // the page's head, served with that answer's headers whatever the client
    // accepts. The products
    // route negotiates through middleware, so its pages get none.
    const rootMarkdownSource = readFileSync(resolve(exampleDir, "dist/client/index.md"), "utf-8");
    expect(rootMarkdownSource.startsWith("# Pracht Example\n")).toBe(true);
    expect(existsSync(resolve(exampleDir, "dist/client/products/1.md"))).toBe(false);
    expect(homeHtml).toContain('<link rel="alternate" type="text/markdown" href="/index.md">');
    for (const accept of ["*/*", "text/markdown"]) {
      const rootMarkdownFile = await fetch(`${origin}/index.md`, { headers: { accept } });
      expect(rootMarkdownFile.status).toBe(200);
      expect(rootMarkdownFile.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(rootMarkdownFile.headers.get("x-pracht-shell")).toBe("public");
      expect(await rootMarkdownFile.text()).toBe(rootMarkdownSource);
    }
    const productMarkdownFile = await fetch(`${origin}/products/1.md`);
    expect(productMarkdownFile.headers.get("content-type") ?? "").not.toContain("text/markdown");

    // Dynamic SSG routes should be prerendered as static HTML files
    for (const id of ["1", "2", "3"]) {
      const htmlPath = resolve(exampleDir, `dist/client/products/${id}/index.html`);
      expect(existsSync(htmlPath)).toBe(true);

      const productResponse = await fetch(`http://127.0.0.1:${port}/products/${id}`);
      expect(productResponse.status).toBe(200);
      const productHtml = await productResponse.text();
      expect(productHtml).toContain("Price:");
    }

    // llms.txt is generated from the resolved app graph and served as a
    // regular static file from dist/client.
    const llmsTxtPath = resolve(exampleDir, "dist/client/llms.txt");
    expect(existsSync(llmsTxtPath)).toBe(true);
    const llmsTxt = readFileSync(llmsTxtPath, "utf-8");
    expect(llmsTxt.startsWith("# Pracht Example\n")).toBe(true);
    expect(llmsTxt).toContain("> Example app for the pracht framework.");
    // Pages with a `.md` file are listed by it.
    expect(llmsTxt).toContain("- [/](/index.md): Markdown version of `/`");
    // Dynamic SSG instances are listed; the raw pattern is not.
    expect(llmsTxt).toContain("- [/products/1](/products/1): supports `Accept: text/markdown`");
    expect(llmsTxt).toContain("- [/products/3](/products/3): supports `Accept: text/markdown`");
    expect(llmsTxt).not.toContain("/products/:productId");
    expect(llmsTxt).toContain("- [/api/echo](/api/echo): POST");
    expect(llmsTxt).toContain("- [/api/health](/api/health): GET");
    // HTTP-exposed capabilities are listed with their dispatch endpoint,
    // effect class, and description; destructive ones note the confirmation.
    expect(llmsTxt).toContain("## Capabilities");
    expect(llmsTxt).toContain(
      "- [notes.search](/api/capabilities/notes/search): POST (read) — Find notes whose title or body matches the query.",
    );
    expect(llmsTxt).toContain(
      "- [notes.create](/api/capabilities/notes/create): POST (write) — Add a new note with a title and body.",
    );
    expect(llmsTxt).toContain(
      "- [notes.purge](/api/capabilities/notes/purge): POST (destructive, requires confirmation) — Permanently delete every note whose title starts with the prefix.",
    );

    const llmsTxtResponse = await fetch(`http://127.0.0.1:${port}/llms.txt`);
    expect(llmsTxtResponse.status).toBe(200);
    expect(llmsTxtResponse.headers.get("content-type")).toContain("text/plain");
    expect(await llmsTxtResponse.text()).toBe(llmsTxt);

    const openApiPath = resolve(exampleDir, "dist/client/openapi.json");
    const openApiUiPath = resolve(exampleDir, "dist/client/docs/index.html");
    expect(existsSync(openApiPath)).toBe(true);
    expect(existsSync(openApiUiPath)).toBe(true);
    const openApi = JSON.parse(readFileSync(openApiPath, "utf-8"));
    expect(openApi).toMatchObject({
      openapi: "3.1.0",
      info: { title: "Pracht Example API", version: "1.0.0" },
    });
    expect(openApi.paths["/api/health"].get).toBeDefined();
    expect(readFileSync(openApiUiPath, "utf-8")).toContain('{"url":"/openapi.json"}');

    const openApiResponse = await fetch(`http://127.0.0.1:${port}/openapi.json`);
    expect(openApiResponse.status).toBe(200);
    await expect(openApiResponse.json()).resolves.toEqual(openApi);

    const openApiUiResponse = await fetch(`http://127.0.0.1:${port}/docs`);
    expect(openApiUiResponse.status).toBe(200);
    expect(await openApiUiResponse.text()).toContain("Scalar.createApiReference");

    const apiResponse = await fetch(`http://127.0.0.1:${port}/api/health`);
    expect(apiResponse.status).toBe(200);
    await expect(apiResponse.json()).resolves.toEqual({ status: "ok" });

    // The app's notFound page renders for unmatched URLs, inside its shell.
    const notFoundResponse = await fetch(`http://127.0.0.1:${port}/nope`);
    expect(notFoundResponse.status).toBe(404);
    expect(notFoundResponse.headers.get("content-type")).toContain("text/html");
    expect(notFoundResponse.headers.get("x-pracht-shell")).toBe("public");
    const notFoundHtml = await notFoundResponse.text();
    expect(notFoundHtml).toContain("404 — page not found");
    // It is not a route, so it is never prerendered to a path of its own.
    expect(existsSync(resolve(exampleDir, "dist/client/nope/index.html"))).toBe(false);

    // ...and it never shadows a static asset: the adapter serves those first.
    const robotsResponse = await fetch(`http://127.0.0.1:${port}/robots.txt`);
    expect(robotsResponse.status).toBe(200);
    expect(robotsResponse.headers.get("content-type")).toContain("text/plain");
    await expect(robotsResponse.text()).resolves.toContain("User-agent");

    // The @pracht/image endpoint resizes same-origin sources and negotiates
    // modern formats via the Accept header.
    const galleryResponse = await fetch(`http://127.0.0.1:${port}/gallery`);
    expect(galleryResponse.status).toBe(200);
    const galleryHtml = await galleryResponse.text();
    expect(galleryHtml).toContain("srcset=");
    expect(galleryHtml).toContain("/api/_pracht/image?url=%2Fbanner.jpg&amp;w=");
    expect(galleryHtml).toContain('fetchpriority="high"');

    // The `?pracht` build-time import: the source file went through Vite's
    // asset pipeline (hashed URL), sharp supplied intrinsic dimensions, and
    // placeholder="blur" painted the inline preview as a CSS background so it
    // is visible before the image loads with zero hydration.
    const sunsetImg = galleryHtml.match(/<img[^>]*sunset[^>]*>/)?.[0];
    expect(sunsetImg).toBeDefined();
    expect(sunsetImg).toMatch(/url=%2Fassets%2Fsunset-[\w-]+\.jpg/);
    expect(sunsetImg).toContain('width="960"');
    expect(sunsetImg).toContain('height="540"');
    expect(sunsetImg).toContain("background-image:url(&quot;data:image/webp;base64,");
    const blurDataURI = sunsetImg?.match(/data:image\/webp;base64,[A-Za-z0-9+/=]*/)?.[0];
    expect(blurDataURI).toBeDefined();
    expect(blurDataURI!.length).toBeLessThan(1000);
    const hashedSunset = sunsetImg!.match(/url=(%2Fassets%2Fsunset-[\w-]+\.jpg)/)![1];
    const sunsetAssetResponse = await fetch(
      `http://127.0.0.1:${port}${decodeURIComponent(hashedSunset)}`,
    );
    expect(sunsetAssetResponse.status).toBe(200);
    expect(sunsetAssetResponse.headers.get("content-type")).toContain("image/jpeg");
    // The endpoint resizes the hashed asset like any same-origin source.
    const sunsetResized = await fetch(
      `http://127.0.0.1:${port}/api/_pracht/image?url=${hashedSunset}&w=640&q=75`,
      { headers: { accept: "image/webp,*/*" } },
    );
    expect(sunsetResized.status).toBe(200);
    expect(sunsetResized.headers.get("content-type")).toBe("image/webp");

    const imageResponse = await fetch(
      `http://127.0.0.1:${port}/api/_pracht/image?url=%2Fbanner.jpg&w=640&q=75`,
      { headers: { accept: "image/webp,*/*" } },
    );
    expect(imageResponse.status).toBe(200);
    expect(imageResponse.headers.get("content-type")).toBe("image/webp");
    expect(imageResponse.headers.get("cache-control")).toBe(
      "public, max-age=14400, must-revalidate",
    );

    const imageHeadResponse = await fetch(
      `http://127.0.0.1:${port}/api/_pracht/image?url=%2Fbanner.jpg&w=640&q=75`,
      { headers: { accept: "image/webp,*/*" }, method: "HEAD" },
    );
    expect(imageHeadResponse.status).toBe(200);
    expect(imageHeadResponse.headers.get("content-type")).toBe("image/webp");
    expect(imageHeadResponse.headers.get("cache-control")).toBe(
      "public, max-age=14400, must-revalidate",
    );
    expect((await imageHeadResponse.arrayBuffer()).byteLength).toBe(0);

    const disallowedImageResponse = await fetch(
      `http://127.0.0.1:${port}/api/_pracht/image?url=${encodeURIComponent("https://example.com/a.png")}&w=640`,
    );
    expect(disallowedImageResponse.status).toBe(403);

    const dashboardResponse = await fetch(`http://127.0.0.1:${port}/dashboard`, {
      headers: { cookie: await signIn(port) },
    });
    expect(dashboardResponse.status).toBe(200);
    expect(dashboardResponse.headers.get("x-pracht-shell")).toBe("app");
    const dashboardHtml = await dashboardResponse.text();
    expect(dashboardHtml).toContain("Ada Lovelace");
    expect(dashboardHtml).not.toContain("/@pracht/client.js");
    expect(dashboardHtml).toMatch(
      /<script type="module" src="\/assets\/client-[^"]+\.js"><\/script>/,
    );
    expect(dashboardHtml).toContain('rel="modulepreload"');

    const pricingResponse = await fetch(`http://127.0.0.1:${port}/pricing`);
    expect(pricingResponse.status).toBe(200);
    expect(pricingResponse.headers.get("x-pracht-shell")).toBe("public");
    expect(pricingResponse.headers.get("vary")).toContain("x-pracht-route-state-request");

    const routeStateResponse = await fetch(`http://127.0.0.1:${port}/pricing`, {
      headers: { "x-pracht-route-state-request": "1" },
    });
    expect(routeStateResponse.status).toBe(200);
    expect(routeStateResponse.headers.get("content-type")).toContain("application/json");
    expect(routeStateResponse.headers.get("x-pracht-shell")).toBeNull();
    expect(routeStateResponse.headers.get("vary")).toContain("x-pracht-route-state-request");
    expect(routeStateResponse.headers.get("cache-control")).toBe("no-store");
    await expect(routeStateResponse.json()).resolves.toEqual({
      data: {
        plan: "MVP",
        refreshedAt: "Build time",
      },
      fontHead: { preloadLinks: [], css: "" },
      title: "Pracht Example",
    });

    const homeHeaderRouteStateResponse = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { "x-pracht-route-state-request": "1" },
    });
    expect(homeHeaderRouteStateResponse.status).toBe(200);
    expect(homeHeaderRouteStateResponse.headers.get("content-type")).toContain("application/json");
    await expect(homeHeaderRouteStateResponse.json()).resolves.toEqual({
      data: {
        highlights: [
          "Hybrid route manifest",
          "Per-route rendering modes",
          "Thin deployment adapters",
        ],
      },
      fontHead: { preloadLinks: [], css: "" },
      title: "Pracht Example",
    });

    const homeQueryRouteStateResponse = await fetch(`http://127.0.0.1:${port}/?_data=1`);
    expect(homeQueryRouteStateResponse.status).toBe(200);
    expect(homeQueryRouteStateResponse.headers.get("content-type")).toContain("application/json");
    await expect(homeQueryRouteStateResponse.json()).resolves.toEqual({
      data: {
        highlights: [
          "Hybrid route manifest",
          "Per-route rendering modes",
          "Thin deployment adapters",
        ],
      },
      fontHead: { preloadLinks: [], css: "" },
      title: "Pracht Example",
    });

    // Hashed assets should have immutable cache headers
    const assetMatch = homeHtml.match(/"(\/assets\/[^"]+)"/);
    expect(assetMatch).toBeTruthy();

    const assetResponse = await fetch(`http://127.0.0.1:${port}${assetMatch![1]}`);
    expect(assetResponse.status).toBe(200);
    expect(assetResponse.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");

    // HTML responses should have conservative cache headers
    expect(homeResponse.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");

    // Responses are compressed by Accept-Encoding negotiation: brotli is
    // preferred, the compressed variant varies on Accept-Encoding, and its
    // ETag never collides with the identity variant's. (fetch decompresses
    // transparently, so the body assertions stay readable.)
    const compressedHome = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { "accept-encoding": "gzip, br" },
    });
    expect(compressedHome.status).toBe(200);
    expect(compressedHome.headers.get("content-encoding")).toBe("br");
    expect(compressedHome.headers.get("vary")).toContain("Accept-Encoding");
    expect(compressedHome.headers.get("etag")).toContain("-br");
    await expect(compressedHome.text()).resolves.toContain(
      "Pracht starts with an explicit app manifest.",
    );

    const compressedAsset = await fetch(`http://127.0.0.1:${port}${assetMatch![1]}`, {
      headers: { "accept-encoding": "gzip" },
    });
    expect(compressedAsset.status).toBe(200);
    expect(compressedAsset.headers.get("content-encoding")).toBe("gzip");
    expect(compressedAsset.headers.get("vary")).toContain("Accept-Encoding");

    const compressedRouteState = await fetch(`http://127.0.0.1:${port}/pricing`, {
      headers: { "accept-encoding": "br", "x-pracht-route-state-request": "1" },
    });
    expect(compressedRouteState.status).toBe(200);
    expect(compressedRouteState.headers.get("content-encoding")).toBe("br");
  } finally {
    if (server) {
      server.kill("SIGTERM");
      await waitForExit(server);
    }
    portLease?.release();
    rmSync(tempDir, { force: true, recursive: true });
  }
});

test("precompileSsrJsx opt-in precompiles server JSX and keeps the app deployable", async () => {
  test.setTimeout(120_000);

  const { exampleDir, tempDir } = createTempExampleDir("pracht-precompile-ssr-jsx-");
  const viteConfigPath = resolve(exampleDir, "vite.config.ts");
  const distDir = resolve(exampleDir, "dist");
  let server: ReturnType<typeof spawn> | undefined;
  let portLease: E2EWorkerPortLease | undefined;

  try {
    const viteConfig = readFileSync(viteConfigPath, "utf-8");
    expect(viteConfig).toContain("adapter: await resolveAdapter(target),");
    writeFileSync(
      viteConfigPath,
      viteConfig.replace(
        "adapter: await resolveAdapter(target),",
        "adapter: await resolveAdapter(target),\n        precompileSsrJsx: true,",
      ),
      "utf-8",
    );

    rmSync(distDir, { force: true, recursive: true });
    buildExample(exampleDir, { PRACHT_ADAPTER: "node" });

    const serverBundle = readTextFiles(resolve(exampleDir, "dist/server"));
    const clientBundle = readTextFiles(resolve(exampleDir, "dist/client/assets"));

    expect(serverBundle).toContain("jsxTemplate");
    expect(serverBundle).toContain("$$_tpl_");
    expect(clientBundle).not.toContain("$$_tpl_");

    const serverEntryPath = resolve(exampleDir, "dist/server/server.js");
    portLease = await acquireE2EWorkerPort();
    const { port } = portLease;
    server = spawn(process.execPath, [serverEntryPath], {
      cwd: exampleDir,
      env: {
        ...process.env,
        PORT: String(port),
      },
      stdio: "pipe",
    });

    await waitForServer(`http://127.0.0.1:${port}/`);

    const homeResponse = await fetch(`http://127.0.0.1:${port}/`);
    expect(homeResponse.status).toBe(200);
    const homeHtml = await homeResponse.text();
    expect(homeHtml).toContain("Pracht starts with an explicit app manifest.");
    expect(homeHtml).toContain("Hybrid route manifest");

    const dashboardResponse = await fetch(`http://127.0.0.1:${port}/dashboard`, {
      headers: { cookie: await signIn(port) },
    });
    expect(dashboardResponse.status).toBe(200);
    expect(await dashboardResponse.text()).toContain("Ada Lovelace");
  } finally {
    if (server) {
      server.kill("SIGTERM");
      await waitForExit(server);
    }
    portLease?.release();
    rmSync(tempDir, { force: true, recursive: true });
  }
});

test("SSR-only builds keep static assets on the fast path for Markdown requests", async () => {
  test.setTimeout(120_000);

  const { exampleDir, tempDir } = createTempExampleDir("pracht-node-ssr-only-");
  let server: ReturnType<typeof spawn> | undefined;
  let portLease: E2EWorkerPortLease | undefined;
  try {
    portLease = await acquireE2EWorkerPort();
    const { port } = portLease;
    const origin = `http://127.0.0.1:${port}`;
    const routesPath = resolve(exampleDir, "src/routes.ts");
    const routesSource = readFileSync(routesPath, "utf-8")
      .replaceAll('render: "ssg"', 'render: "ssr"')
      .replaceAll('render: "isg"', 'render: "ssr"')
      // Matching on the render mode and stripping any `revalidate:` property
      // keeps this working when the example's ISG policy changes shape. The
      // assertions below fail loudly if it ever stops matching, instead of
      // silently leaving prerendered routes in place.
      .replace(/^[^\S\n]*revalidate: .*\n/gm, "");
    expect(routesSource).not.toContain('render: "ssg"');
    expect(routesSource).not.toContain('render: "isg"');
    expect(routesSource).not.toContain("revalidate:");
    writeFileSync(routesPath, routesSource, "utf-8");

    // A markdown file published as a plain static asset — the shape a skills
    // catalog or docs corpus takes, distinct from a route's `markdown` export.
    writeFileSync(resolve(exampleDir, "public/skill.md"), "# Skill\n", "utf-8");

    buildExample(exampleDir, { PRACHT_ADAPTER: "node", PRACHT_ORIGIN: origin });

    expect(
      JSON.parse(readFileSync(resolve(exampleDir, "dist/server/markdown-manifest.json"), "utf-8")),
    ).toEqual({});
    expect(
      JSON.parse(readFileSync(resolve(exampleDir, "dist/client/_pracht/markdown.json"), "utf-8")),
    ).toEqual({});
    // SSR pages render per request; a static `.md` would be a stale copy.
    expect(existsSync(resolve(exampleDir, "dist/client/index.md"))).toBe(false);

    const serverEntryPath = resolve(exampleDir, "dist/server/server.js");
    server = spawn(process.execPath, [serverEntryPath], {
      cwd: exampleDir,
      env: { ...process.env, PORT: String(port) },
      stdio: "pipe",
    });
    await waitForServer(`${origin}/`);

    const response = await fetch(`${origin}/robots.txt`, {
      headers: { accept: "text/markdown" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    await expect(response.text()).resolves.toContain("User-agent");

    const markdown = await fetch(`${origin}/skill.md`);
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    await expect(markdown.text()).resolves.toContain("# Skill");
  } finally {
    if (server) {
      server.kill("SIGTERM");
      await waitForExit(server);
    }
    portLease?.release();
    rmSync(tempDir, { force: true, recursive: true });
  }
});

test("page Markdown files never replace a public/ file and can be switched off", () => {
  test.setTimeout(180_000);

  const { exampleDir, tempDir } = createTempExampleDir("pracht-node-markdown-files-");
  try {
    const publicMarkdown = resolve(exampleDir, "public/index.md");
    mkdirSync(dirname(publicMarkdown), { recursive: true });
    writeFileSync(publicMarkdown, "# Hand-written\n", "utf-8");

    const output = buildExampleOutput(exampleDir, { PRACHT_ADAPTER: "node" });
    const clientDir = resolve(exampleDir, "dist/client");
    expect(readFileSync(resolve(clientDir, "index.md"), "utf-8")).toBe("# Hand-written\n");
    expect(readFileSync(resolve(clientDir, "index.html"), "utf-8")).not.toContain(
      'type="text/markdown"',
    );
    expect(output).toContain("/ (/index.md already exists)");
    expect(output).toContain("/products/1 (middleware decides)");
    expect(readFileSync(resolve(clientDir, "llms.txt"), "utf-8")).toContain(
      "- [/](/): supports `Accept: text/markdown`",
    );

    // A page that noindexes itself through `head()` gets no public copy.
    rmSync(publicMarkdown);
    const homeRoutePath = resolve(exampleDir, "src/routes/home.tsx");
    const homeRoute = readFileSync(homeRoutePath, "utf-8");
    writeFileSync(
      homeRoutePath,
      `${homeRoute}\nexport function head() {\n  return { meta: [{ content: "noindex", name: "robots" }] };\n}\n`,
      "utf-8",
    );
    const noindexOutput = buildExampleOutput(exampleDir, { PRACHT_ADAPTER: "node" });
    expect(noindexOutput).toContain('/ (the page has <meta name="robots" content="noindex">)');
    expect(existsSync(resolve(clientDir, "index.md"))).toBe(false);
    expect(readFileSync(resolve(clientDir, "index.html"), "utf-8")).not.toContain(
      'type="text/markdown"',
    );
    expect(readFileSync(resolve(clientDir, "llms.txt"), "utf-8")).not.toContain(".md)");

    // A loader that refuses the Markdown request keeps the export private.
    const gatedLoader = homeRoute.replace(
      "export async function loader(_args: LoaderArgs) {\n",
      "export async function loader({ request }: LoaderArgs) {\n" +
        '  if (request.headers.get("accept")?.includes("text/markdown")) {\n' +
        '    return new Response("Unauthorized", { status: 401 });\n' +
        "  }\n",
    );
    expect(gatedLoader).not.toBe(homeRoute);
    writeFileSync(homeRoutePath, gatedLoader, "utf-8");
    const gatedOutput = buildExampleOutput(exampleDir, { PRACHT_ADAPTER: "node" });
    expect(gatedOutput).toContain("/ (Accept: text/markdown answered 401)");
    expect(existsSync(resolve(clientDir, "index.md"))).toBe(false);
    expect(readFileSync(resolve(clientDir, "index.html"), "utf-8")).not.toContain(
      'type="text/markdown"',
    );
    expect(readFileSync(resolve(clientDir, "llms.txt"), "utf-8")).not.toContain(".md)");
    writeFileSync(homeRoutePath, homeRoute, "utf-8");

    const viteConfigPath = resolve(exampleDir, "vite.config.ts");
    writeFileSync(
      viteConfigPath,
      readFileSync(viteConfigPath, "utf-8").replace(
        '        apiDir: "/src/api",',
        '        apiDir: "/src/api",\n        markdownFiles: false,',
      ),
      "utf-8",
    );
    expect(readFileSync(viteConfigPath, "utf-8")).toContain("markdownFiles: false");
    buildExampleOutput(exampleDir, { PRACHT_ADAPTER: "node" });
    expect(existsSync(resolve(clientDir, "index.md"))).toBe(false);
    expect(readFileSync(resolve(clientDir, "index.html"), "utf-8")).not.toContain(
      'type="text/markdown"',
    );
    expect(readFileSync(resolve(clientDir, "llms.txt"), "utf-8")).not.toContain(".md)");
  } finally {
    rmSync(tempDir, { force: true, recursive: true });
  }
});

test("public/ folder assets are copied to dist/client/", async () => {
  test.setTimeout(120_000);

  const { exampleDir, tempDir } = createTempExampleDir("pracht-public-dir-");
  const distDir = resolve(exampleDir, "dist");

  try {
    rmSync(distDir, { force: true, recursive: true });

    const publicDir = resolve(exampleDir, "public");
    mkdirSync(publicDir, { recursive: true });
    writeFileSync(resolve(publicDir, "robots.txt"), "User-agent: *\nAllow: /\n", "utf-8");
    writeFileSync(resolve(publicDir, "optimizable.txt"), "original\n", "utf-8");
    mkdirSync(resolve(publicDir, "icons"), { recursive: true });
    writeFileSync(resolve(publicDir, "icons/favicon.ico"), "fake-ico", "utf-8");
    installPublicAssetRewritePlugin(exampleDir);

    buildExample(exampleDir, { PRACHT_ADAPTER: "node" });

    expect(existsSync(resolve(exampleDir, "dist/client/robots.txt"))).toBe(true);
    expect(readFileSync(resolve(exampleDir, "dist/client/robots.txt"), "utf-8")).toContain(
      "User-agent",
    );
    expect(existsSync(resolve(exampleDir, "dist/client/icons/favicon.ico"))).toBe(true);
    // An asset-rewriting plugin (an image optimizer, say) owns the copy that
    // ships: the build must not restore the untouched source over its output.
    expect(readFileSync(resolve(exampleDir, "dist/client/optimizable.txt"), "utf-8")).toBe(
      "rewritten\n",
    );
    // The server bundle is build tooling, so `public/` is not duplicated into
    // it -- otherwise every asset plugin pays for a second, discarded pass.
    expect(existsSync(resolve(exampleDir, "dist/server/robots.txt"))).toBe(false);
  } finally {
    rmSync(tempDir, { force: true, recursive: true });
  }
});

/**
 * Adds a build plugin to the copied example that rewrites a `public/` file
 * after Vite has copied it into the out directory, the way an image optimizer
 * rewrites compressed images in place.
 */
function installPublicAssetRewritePlugin(exampleDir: string): void {
  writeFileSync(
    resolve(exampleDir, "rewrite-public-asset.mjs"),
    [
      'import { existsSync, writeFileSync } from "node:fs";',
      'import { resolve } from "node:path";',
      "",
      "export function rewritePublicAsset() {",
      '  let root = "";',
      '  let outDir = "";',
      "  return {",
      '    name: "e2e-rewrite-public-asset",',
      '    apply: "build",',
      '    enforce: "post",',
      "    configResolved(config) {",
      "      root = config.root;",
      "      outDir = config.build.outDir;",
      "    },",
      "    closeBundle() {",
      '      const file = resolve(root, outDir, "optimizable.txt");',
      '      if (existsSync(file)) writeFileSync(file, "rewritten\\n", "utf-8");',
      "    },",
      "  };",
      "}",
      "",
    ].join("\n"),
    "utf-8",
  );

  const configPath = resolve(exampleDir, "vite.config.ts");
  const config = readFileSync(configPath, "utf-8")
    .replace(
      'import { defineConfig } from "vite";',
      'import { defineConfig } from "vite";\nimport { rewritePublicAsset } from "./rewrite-public-asset.mjs";',
    )
    .replace("    plugins: [", "    plugins: [\n      rewritePublicAsset(),");
  writeFileSync(configPath, config, "utf-8");
}

/**
 * Log in against the built server and return the `Cookie` header for the
 * session it issued. The example gates `/dashboard` with `@pracht/session`, so
 * a hand-written `session=1` no longer opens anything — which is the point.
 * A bare `fetch` sends no browser provenance headers, so the framework's
 * same-origin check on mutation API requests lets it through.
 */
async function signIn(port: number): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email: "ada@example.com", password: "lovelace" }).toString(),
    redirect: "manual",
  });
  expect(response.status).toBe(303);
  const setCookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith("__Host-session="));
  expect(setCookie, "login did not issue a session cookie").toBeDefined();
  return (setCookie as string).split(";")[0];
}

function createTempExampleDir(prefix: string): { exampleDir: string; tempDir: string } {
  const tempRoot = resolve(repoRoot, ".tmp");
  mkdirSync(tempRoot, { recursive: true });
  const tempDir = mkdtempSync(resolve(tempRoot, prefix));
  const exampleDir = resolve(tempDir, "project");

  try {
    cpSync(fixtureDir, exampleDir, { filter: fixtureCopyFilter(fixtureDir), recursive: true });

    return { exampleDir, tempDir };
  } catch (error) {
    rmSync(tempDir, { force: true, recursive: true });
    throw error;
  }
}

function buildExample(exampleDir: string, env: Record<string, string>): void {
  execFileSync(process.execPath, [cliEntry, "build"], {
    cwd: exampleDir,
    env: {
      ...process.env,
      NODE_OPTIONS: "--experimental-strip-types",
      ...env,
    },
    stdio: "pipe",
  });
}

function buildExampleOutput(exampleDir: string, env: Record<string, string>): string {
  const result = spawnSync(process.execPath, [cliEntry, "build"], {
    cwd: exampleDir,
    encoding: "utf-8",
    env: {
      ...process.env,
      NODE_OPTIONS: "--experimental-strip-types",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || "build failed");
  return `${result.stdout}\n${result.stderr}`;
}

function readTextFiles(dir: string): string {
  let text = "";
  for (const entry of readdirSync(dir)) {
    const path = resolve(dir, entry);
    const stats = statSync(path);
    if (stats.isDirectory()) {
      text += readTextFiles(path);
    } else if (/\.(?:js|mjs|html|json)$/.test(entry)) {
      text += `\n${readFileSync(path, "utf-8")}`;
    }
  }
  return text;
}

async function waitForServer(url: string): Promise<void> {
  const deadline = Date.now() + 15_000;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        return;
      }
    } catch {
      // Server is still starting.
    }

    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  }

  throw new Error(`Timed out waiting for ${url}`);
}

async function waitForExit(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  await new Promise<void>((resolveDone) => {
    child.once("exit", () => resolveDone());
    setTimeout(() => resolveDone(), 5_000);
  });
}
