import { defineConfig } from "vite";
import { prachtImage } from "@pracht/image/vite";
import { prachtOpenApi } from "@pracht/openapi/vite";
import { pracht } from "@pracht/vite-plugin";

type DeployTarget = "cloudflare" | "netlify" | "node" | "vercel";

async function resolveAdapter(target: DeployTarget, imageBackend: string) {
  if (target === "vercel") {
    const { vercelAdapter } = await import("@pracht/adapter-vercel");
    return vercelAdapter({ images: imageBackend === "vercel" });
  }

  if (target === "cloudflare") {
    const { cloudflareAdapter } = await import("@pracht/adapter-cloudflare");
    return cloudflareAdapter();
  }

  if (target === "netlify") {
    const { netlifyAdapter } = await import("@pracht/adapter-netlify");
    return netlifyAdapter();
  }

  const { nodeAdapter } = await import("@pracht/adapter-node");
  return nodeAdapter({ canonicalOrigin: process.env.PRACHT_ORIGIN });
}

export default defineConfig(async () => {
  const target = (process.env.PRACHT_ADAPTER ?? "node") as DeployTarget;
  const imageBackend =
    process.env.PRACHT_IMAGE_BACKEND ?? (target === "node" ? "node" : "passthrough");

  return {
    define: {
      __PRACHT_IMAGE_BACKEND__: JSON.stringify(imageBackend),
    },
    plugins: [
      pracht({
        adapter: await resolveAdapter(target, imageBackend),
        // API module paths stay identical across deployment targets so
        // `pracht typegen` produces one stable committed contract. The image
        // route selects its Node or portable implementation behind the
        // compile-time backend flag, allowing edge builds to drop Sharp.
        apiDir: "/src/api",
        llmsTxt: {
          title: "Pracht Example",
          description: "Example app for the pracht framework.",
          // llms.txt is a list of URLs an agent is invited to fetch, so it must
          // not advertise pages an anonymous agent cannot use. Both of these
          // sit behind the `auth` middleware and answer 302 to `/login`.
          // Framework-reserved paths (`/api/_pracht/image`) are dropped
          // automatically and need no entry here.
          // `/welcome` is the locale detector — it always answers 302 to the
          // locale-prefixed URL, so it is excluded like the auth redirects.
          exclude: ["/dashboard", "/settings", "/welcome"],
        },
      }),
      // Build-time `?pracht` image imports (metadata + blur placeholders).
      // Opt-in: the main pracht() plugin does not include it automatically.
      prachtImage(),
      prachtOpenApi({
        info: {
          title: "Pracht Example API",
          version: "1.0.0",
          description: "HTTP endpoints exposed by the basic Pracht example.",
        },
        ui: "scalar",
      }),
    ],
  };
});
