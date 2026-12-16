/** Production browser timings. Keep instrumentation out of the byte-gated fixtures. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";
import { latency } from "./latency.mjs";
import { scaleRoutePath, writeScaleApp } from "./scale-app.mjs";

const iterations = Number(process.argv[2] ?? 10);
if (!Number.isSafeInteger(iterations) || iterations < 1)
  throw new Error("Expected a positive sample count");
const root = join(import.meta.dirname, "..");
const links = 1000;

async function measure(browser, origin) {
  // A new context gives every sample an empty HTTP and module cache.
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "warning" || message.type() === "error") errors.push(message.text());
  });
  try {
    await page.addInitScript(() => {
      // Record request starts in the same task as the click. A single
      // response alone would also pass if the loader had been prefetched.
      const originalFetch = window.fetch;
      window.stateRequests = [];
      window.fetch = (input, init) => {
        const request = new Request(input, init);
        if (request.headers.has("x-pracht-route-state-request")) {
          const record = { path: new URL(request.url).pathname, click: window.currentClick };
          window.stateRequests.push(record);
          return originalFetch(request).then((response) => {
            record.ok = response.ok;
            return response;
          });
        }
        return originalFetch(request);
      };
      const observer = new MutationObserver(() => {
        if (document.documentElement?.hasAttribute("data-pracht-hydrated")) {
          performance.mark("ready");
          observer.disconnect();
        }
      });
      observer.observe(document, {
        subtree: true,
        attributes: true,
        attributeFilter: ["data-pracht-hydrated"],
      });
    });
    const response = await page.goto(origin);
    if (!response.ok()) throw new Error(`Document returned ${response.status()}`);
    await page.waitForFunction(() => performance.getEntriesByName("ready").length > 0);
    if ((await page.locator("nav a").count()) !== links) throw new Error("Wrong link count");

    // Click without hovering or focusing first. A document navigation destroys
    // this execution context and fails the sample instead of looking fast.
    const { stateRequests, ...timings } = await page.evaluate(async () => {
      async function navigate(index) {
        const heading = () => document.querySelector("h1")?.textContent;
        if (heading() !== "Route " + (index - 1)) throw new Error("Unexpected start route");
        return new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error("Navigation timed out")), 10000);
          const observer = new MutationObserver(() => {
            if (heading() !== "Route " + index) return;
            observer.disconnect();
            clearTimeout(timeout);
            resolve(performance.now() - start);
          });
          observer.observe(document.body, { childList: true, subtree: true, characterData: true });
          window.currentClick = index;
          const start = performance.now();
          document.querySelector("section a").click();
        });
      }
      return {
        readyMs: performance.getEntriesByName("ready")[0].startTime,
        navigationMs: await navigate(1),
        loaderNavigationMs: await navigate(2),
        stateRequests: window.stateRequests,
      };
    });
    if (
      stateRequests.length !== 1 ||
      stateRequests[0].click !== 2 ||
      stateRequests[0].path !== scaleRoutePath(2) ||
      !stateRequests[0].ok
    ) {
      throw new Error(
        "Expected one loader request for route 2, received " + JSON.stringify(stateRequests),
      );
    }
    if (errors.length) throw new Error(errors.join("\n"));
    return timings;
  } finally {
    await page.close();
  }
}

async function probe(browser, dir, routes) {
  writeScaleApp(dir, routes, join(import.meta.dirname, "fixtures/ladder/node_modules"));
  const hrefs = Array.from(
    { length: links },
    (_, index) => scaleRoutePath(index % routes).replace(":id", "1") + "?item=" + index,
  );
  writeFileSync(
    join(dir, "src/shells/site.tsx"),
    `
    const links = ${JSON.stringify(hrefs)};
    export function Shell({ children }) {
      return <main>{children}<nav>{links.map(href => <a key={href} href={href}>Item</a>)}</nav></main>;
    }
  `,
  );
  execFileSync(process.execPath, [join(root, "packages/cli/bin/pracht.js"), "build"], { cwd: dir });
  const { handler } = await import(pathToFileURL(join(dir, "dist/server/server.js")).href);
  const server = createServer(handler);
  try {
    await new Promise((resolve, reject) =>
      server.once("error", reject).listen(0, "127.0.0.1", resolve),
    );
    const origin = "http://127.0.0.1:" + server.address().port;
    await measure(browser, origin);
    const samples = [];
    for (let i = 0; i < iterations; i++) samples.push(await measure(browser, origin));
    const summary = Object.fromEntries(
      Object.keys(samples[0]).map((key) => [key, latency(samples.map((row) => row[key]))]),
    );
    return { routes, links, summary, samples };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

mkdirSync(join(root, ".tmp"), { recursive: true });
const browser = await chromium.launch();
const dir = mkdtempSync(join(root, ".tmp/browser-"));
try {
  const rows = [];
  for (const routes of [50, 500])
    rows.push(await probe(browser, join(dir, String(routes)), routes));
  console.log(JSON.stringify(rows, null, 2));
} finally {
  await browser.close();
  rmSync(dir, { recursive: true, force: true });
}
