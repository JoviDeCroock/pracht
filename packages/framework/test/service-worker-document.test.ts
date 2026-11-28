import { afterEach, describe, expect, it } from "vitest";

import { buildHtmlDocument } from "../src/runtime-html.ts";
import { setServiceWorkerRegisterEntryUrl } from "../src/runtime-service-worker.ts";

const REGISTER_URL = "/assets/service-worker-register-abc.js";
const registerTag = `<script type="module" src="${REGISTER_URL}"></script>`;

afterEach(() => {
  setServiceWorkerRegisterEntryUrl(undefined);
});

describe("service worker registration in documents", () => {
  it("is absent from every document of an app without a worker", () => {
    const withEntry = buildHtmlDocument({
      head: {},
      body: "",
      clientEntryUrl: "/assets/client.js",
    });
    const withoutEntry = buildHtmlDocument({ head: {}, body: "" });
    expect(withEntry).not.toContain("service-worker");
    expect(withoutEntry).not.toContain("<script");
  });

  it("is a script of its own on a document that loads no client entry", () => {
    setServiceWorkerRegisterEntryUrl(REGISTER_URL);
    expect(buildHtmlDocument({ head: {}, body: "<p>static</p>" })).toContain(registerTag);
  });

  it("is left to the client entry or islands bootstrap when the document loads one", () => {
    setServiceWorkerRegisterEntryUrl(REGISTER_URL);
    const html = buildHtmlDocument({ head: {}, body: "", clientEntryUrl: "/assets/client.js" });
    expect(html).not.toContain(registerTag);
  });
});
