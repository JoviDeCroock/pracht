// @vitest-environment jsdom
// The "Test components that use pracht hooks" example on the public testing
// recipe (examples/docs/src/routes/docs/recipes-testing.md): a component that
// reads route state, rendered with nothing but `PrachtRuntimeProvider` — no
// router, no server, no hydration state. Keep the two in step.
import { render } from "preact";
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
  { id: "project", path: "/projects/:slug" },
  { id: "project-settings", path: "/projects/:slug/settings" },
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
      <Link route="project-settings" params={{ slug }}>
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
        routeId="project"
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

  it("falls back to empty route state when rendered without it", () => {
    let seen: { data: unknown; params: unknown; pathname: string } | undefined;

    function Probe() {
      seen = { data: useRouteData(), params: useParams(), pathname: useLocation().pathname };
      return null;
    }

    render(<Probe />, scratch);

    expect(seen).toEqual({ data: undefined, params: {}, pathname: window.location.pathname });
  });

  it("makes <Link route> throw when rendered without it", () => {
    expect(() =>
      render(<Link route="project-settings" params={{ slug: "pracht" }} />, scratch),
    ).toThrow("<Link route=...> must render inside a pracht route tree.");
  });
});
