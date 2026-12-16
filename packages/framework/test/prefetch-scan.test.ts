// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { defineApp, resolveApp, route } from "../src/app.ts";
import { setupPrefetching } from "../src/prefetch.ts";
import * as matching from "../src/route-matching.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("defers matching plain links until intent, including links added after setup", async () => {
  const app = resolveApp(
    defineApp({
      routes: [route("/items/:id", "./items.tsx", { id: "items", render: "ssr" })],
    }),
  );
  const match = vi.spyOn(matching, "matchResolvedRoute");
  const warm = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ data: {} })),
  );
  document.body.innerHTML = '<a href="/items/1">One</a>';
  setupPrefetching(app, warm);
  document.body.insertAdjacentHTML(
    "beforeend",
    '<a href="/items/2">Two</a><nav><a href="/items/3">Three</a></nav>',
  );
  await Promise.resolve();
  expect(match).not.toHaveBeenCalled();

  document.querySelector("nav a")!.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  expect(match).toHaveBeenCalledExactlyOnceWith(app, "/items/3");
  expect(warm).toHaveBeenCalledWith(expect.objectContaining({ params: { id: "3" } }));

  document.body.insertAdjacentHTML(
    "beforeend",
    '<a href="/items/4" data-pracht-prefetch="render">Four</a>',
  );
  await Promise.resolve();
  expect(warm).toHaveBeenCalledWith(expect.objectContaining({ params: { id: "4" } }));
});

it("still observes plain links when a route defaults to viewport", () => {
  const observe = vi.fn();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe = observe;
    },
  );
  const app = resolveApp(
    defineApp({
      routes: [
        route("/nearby", "./nearby.tsx", { id: "nearby", render: "ssr", prefetch: "viewport" }),
      ],
    }),
  );
  document.body.innerHTML =
    '<a href="/nearby">Nearby</a><a href="/nearby" data-pracht-prefetch="none">Skip</a>';
  setupPrefetching(app);
  expect(observe).toHaveBeenCalledExactlyOnceWith(document.querySelector("a"));
});
