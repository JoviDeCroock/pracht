// @vitest-environment jsdom
// The "Test components that use pracht hooks" example on the public testing
// recipe (examples/docs/src/routes/docs/recipes-testing.md): a component that
// reads route state, rendered with nothing but `PrachtRuntimeProvider` — no
// router, no server, no hydration state. Keep the two in step.
import { type ComponentProps, render } from "preact";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  Link,
  PrachtRuntimeProvider,
  useLocation,
  useParams,
  useRouteData,
  useSearchParams,
  type HrefRouteDefinition,
} from "../src/index.ts";

const routes = [
  { id: "projects-slug", path: "/projects/:slug" },
  { id: "projects-slug-settings", path: "/projects/:slug/settings" },
] as const satisfies readonly HrefRouteDefinition[];

// Same component as the `src/components/project-header.tsx` fence.
function ProjectHeader() {
  const { project } = useRouteData<{ project: { name: string } }>();
  const { slug } = useParams();
  const tab = useSearchParams().get("tab") ?? "overview";

  return (
    <header>
      <h1>{project.name}</h1>
      <p>Tab: {tab}</p>
      <Link route="projects-slug-settings" params={{ slug }}>
        Settings
      </Link>
    </header>
  );
}

let scratch: HTMLDivElement;

describe("PrachtRuntimeProvider outside the pracht runtime", () => {
  beforeEach(() => {
    scratch = document.createElement("div");
    document.body.appendChild(scratch);
    globalThis.__PRACHT_ROUTE_DEFINITIONS__ = undefined;
  });

  afterEach(() => {
    render(null, scratch);
    scratch.remove();
    globalThis.__PRACHT_ROUTE_DEFINITIONS__ = undefined;
  });

  it("supplies loader data, params, the URL, and Link's route table", () => {
    render(
      <PrachtRuntimeProvider
        routeId="projects-slug"
        url="/projects/pracht?tab=activity"
        data={{ project: { name: "Pracht" } }}
        params={{ slug: "pracht" }}
        routes={routes}
      >
        <ProjectHeader />
      </PrachtRuntimeProvider>,
      scratch,
    );

    expect(scratch.querySelector("h1")?.textContent).toBe("Pracht");
    expect(scratch.querySelector("p")?.textContent).toBe("Tab: activity");
    expect(scratch.querySelector("a")?.getAttribute("href")).toBe("/projects/pracht/settings");
  });

  it("resolves each <Link route> against its own provider's route table", () => {
    const outerRoutes = [{ id: "settings", path: "/projects/:slug/settings" }] as const;
    const innerRoutes = [{ id: "settings", path: "/p/:slug/config" }] as const;

    // Every provider also registers its table globally as it renders. The
    // outer link renders after the inner provider has done so, so it only
    // reads the outer table if links prefer their own provider's.
    render(
      <PrachtRuntimeProvider routeId="outer" url="/" data={undefined} routes={outerRoutes}>
        <PrachtRuntimeProvider routeId="inner" url="/" data={undefined} routes={innerRoutes}>
          <Link id="inner" route={"settings" as never} params={{ slug: "pracht" }} />
        </PrachtRuntimeProvider>
        <Link id="outer" route={"settings" as never} params={{ slug: "pracht" }} />
      </PrachtRuntimeProvider>,
      scratch,
    );

    expect(scratch.querySelector("#outer")?.getAttribute("href")).toBe("/projects/pracht/settings");
    expect(scratch.querySelector("#inner")?.getAttribute("href")).toBe("/p/pracht/config");
  });

  it("falls back to empty route state and the browser URL when rendered without it", () => {
    let seen: { data: unknown; params: unknown; pathname: string; search: string } | undefined;

    function Probe() {
      const { pathname, search } = useLocation();
      seen = { data: useRouteData(), params: useParams(), pathname, search };
      return null;
    }

    // JSDOM starts at `/`, which a hard-coded fallback would also return.
    const initial = window.location.href;
    window.history.replaceState(null, "", "/projects/pracht?tab=activity");
    try {
      render(<Probe />, scratch);
    } finally {
      window.history.replaceState(null, "", initial);
    }

    expect(seen).toEqual({
      data: undefined,
      params: {},
      pathname: "/projects/pracht",
      search: "?tab=activity",
    });
  });

  it("makes <Link route> throw when no route table is available", () => {
    expect(() =>
      render(<Link route="projects-slug-settings" params={{ slug: "pracht" }} />, scratch),
    ).toThrow("<Link route=...> must render inside a pracht route tree.");
  });

  it("keeps its props assignable to a plain record", () => {
    // Typechecked: callers forward these props through Record<string, unknown> helpers.
    const props: ComponentProps<typeof PrachtRuntimeProvider> = {
      children: null,
      data: undefined,
      routeId: "projects-slug",
      url: "/projects/pracht",
    };
    const bag: Record<string, unknown> = props;
    expect(bag.routeId).toBe("projects-slug");
  });
});
