import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { collectServiceWorkerManifest } from "../src/service-worker-manifest.ts";

let clientDir: string;

function writeFile(path: string, content = "x"): void {
  const file = join(clientDir, path);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
}

function collect(overrides: Partial<Parameters<typeof collectServiceWorkerManifest>[0]> = {}) {
  return collectServiceWorkerManifest({
    clientDir,
    publicFiles: [],
    assetsDir: "assets",
    base: "/",
    trailingSlash: "ignore",
    pages: [],
    version: "build-1",
    ...overrides,
  });
}

beforeEach(() => {
  clientDir = mkdtempSync(join(tmpdir(), "pracht-sw-manifest-"));
});

afterEach(() => {
  rmSync(clientDir, { force: true, recursive: true });
});

describe("collectServiceWorkerManifest", () => {
  it("sorts the client output into build output and public files", () => {
    writeFile("assets/client-abc.js");
    writeFile("assets/site-abc.css");
    writeFile("assets/client-abc.js.map");
    writeFile("robots.txt");
    writeFile("icons/app.svg");
    // Written by the build, read by no browser: not a worker's to hold.
    writeFile("index.html");
    writeFile("about/index.html");
    writeFile("llms.txt");
    writeFile("_pracht/headers.json");
    writeFile("_pracht/state/about.json");
    writeFile(".vite/manifest.json", "{}");

    expect(collect({ publicFiles: ["robots.txt", "icons/app.svg"] })).toEqual({
      version: "build-1",
      build: ["/assets/client-abc.js", "/assets/site-abc.css"],
      files: ["/icons/app.svg", "/robots.txt"],
      prerendered: [],
    });
  });

  it("lists output the Vite manifest names even outside the assets directory", () => {
    writeFile("bundles/client.js");
    writeFile(
      ".vite/manifest.json",
      JSON.stringify({ "virtual:pracht/client": { file: "bundles/client.js", css: [] } }),
    );
    expect(collect().build).toEqual(["/bundles/client.js"]);
  });

  it("lists what the build names, and nothing else, when assets go to the output root", () => {
    writeFile("client-abc.js");
    writeFile("static-page-abc.css");
    writeFile("index.html");
    writeFile("llms.txt");
    writeFile(".vite/manifest.json", JSON.stringify({ entry: { file: "client-abc.js" } }));
    const manifest = collectServiceWorkerManifest(
      {
        clientDir,
        publicFiles: [],
        assetsDir: "",
        base: "/",
        trailingSlash: "ignore",
        pages: [],
        version: "build-1",
      },
      // The client manifest plus the stylesheet the server build wrote.
      ["client-abc.js", "static-page-abc.css"],
    );
    expect(manifest.build).toEqual(["/client-abc.js", "/static-page-abc.css"]);
  });

  it("keeps a public file under the assets directory out of the build list", () => {
    writeFile("assets/logo.png");
    expect(collect({ publicFiles: ["assets/logo.png"] })).toMatchObject({
      build: [],
      files: ["/assets/logo.png"],
    });
  });

  it("leaves out public files a host does not serve", () => {
    for (const file of ["_headers", "_redirects", ".DS_Store", "nested/.hidden", "ok.txt"]) {
      writeFile(file);
    }
    writeFile(".well-known/security.txt");
    expect(
      collect({
        publicFiles: [
          "_headers",
          "_redirects",
          ".DS_Store",
          "nested/.hidden",
          "ok.txt",
          ".well-known/security.txt",
        ],
      }).files,
    ).toEqual(["/.well-known/security.txt", "/ok.txt"]);
  });

  it("writes every URL under the deploy base, encoded as a browser requests it", () => {
    writeFile("assets/client-abc.js");
    writeFile("hello world.txt");
    writeFile("100%.txt");
    expect(
      collect({
        base: "/docs/",
        publicFiles: ["hello world.txt", "100%.txt"],
        pages: ["/", "/about"],
      }),
    ).toEqual({
      version: "build-1",
      build: ["/docs/assets/client-abc.js"],
      files: ["/docs/100%25.txt", "/docs/hello%20world.txt"],
      prerendered: ["/docs/", "/docs/about"],
    });
  });

  it("keeps pages on the site's origin when assets are on a CDN base", () => {
    writeFile("assets/client-abc.js");
    expect(collect({ base: "https://cdn.example/app/", pages: ["/", "/about"] })).toMatchObject({
      build: ["https://cdn.example/app/assets/client-abc.js"],
      prerendered: ["/", "/about"],
    });
  });

  it("lists pages in the spelling the trailing-slash policy makes canonical", () => {
    const pages = ["/", "/about", "/feed.xml", "/guide/"];
    expect(collect({ pages, trailingSlash: "always" }).prerendered).toEqual([
      "/",
      "/about/",
      "/feed.xml",
      "/guide/",
    ]);
    expect(collect({ pages, trailingSlash: "never" }).prerendered).toEqual([
      "/",
      "/about",
      "/feed.xml",
      "/guide",
    ]);
  });
});
