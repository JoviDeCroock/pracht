import { defineCommand } from "citty";

import { handleCliError } from "../utils.js";
import { normalizeAdapterTarget } from "./preview.js";
import { runDoctor } from "../verification.js";

export default defineCommand({
  meta: {
    name: "doctor",
    description: "Validate app wiring",
  },
  args: {
    adapter: {
      type: "string",
      description: "Check a deployment target: node, cloudflare, netlify, vercel or static",
    },
    json: {
      type: "boolean",
      description: "Output as JSON",
    },
  },
  async run({ args }) {
    let report: Awaited<ReturnType<typeof runDoctor>>;
    try {
      const target = normalizeAdapterTarget(args.adapter);
      if (args.adapter !== undefined && !target) {
        throw new Error("Choose --adapter node, cloudflare, netlify, vercel or static.");
      }
      report = await runDoctor(process.cwd(), target ?? undefined);
    } catch (error) {
      handleCliError(error, { json: Boolean(args.json) });
    }

    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Pracht doctor (${report.mode} mode)`);
      for (const check of report.checks) {
        console.log(`${check.status.toUpperCase().padEnd(5)} ${check.message}`);
      }
      console.log(report.ok ? "\nNo blocking issues found." : "\nBlocking issues found.");
    }

    if (!report.ok) {
      process.exitCode = 1;
    }
  },
});
