import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The pracht agent skills, bundled into this package at build time by
 * `scripts/sync-skills.js`, so `pracht dev-mcp` serves the skills that match
 * the installed CLI — offline, with no `pracht skills add` step.
 */

export interface BundledSkill {
  name: string;
  /** The `SKILL.md` YAML frontmatter as JSON, every authored field included. */
  frontmatter: Record<string, unknown> & { name: string; description: string };
  /** The full `SKILL.md`, frontmatter included. */
  text: string;
  /** `sha256:<hex>` over the file's bytes. */
  digest: string;
  /** Length of the file in bytes. */
  size: number;
}

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** `<package>/skills/`, from both `src/` and the flat `dist/` chunks. */
export function defaultSkillsDir(): string {
  return fileURLToPath(new URL("../skills/", import.meta.url));
}

/**
 * Reads the bundled skills. A directory without an index yields none, so a
 * source checkout that has not been built still starts the server; it just
 * advertises no skills.
 */
export function loadBundledSkills(dir: string = defaultSkillsDir()): BundledSkill[] {
  const indexFile = join(dir, "index.json");
  if (!existsSync(indexFile)) return [];
  let entries: unknown;
  try {
    entries = (JSON.parse(readFileSync(indexFile, "utf-8")) as { skills?: unknown }).skills;
  } catch (error) {
    throw new Error(
      `The bundled pracht skills index is unreadable (${indexFile}): ${error instanceof Error ? error.message : String(error)}. Reinstall @pracht/cli.`,
    );
  }
  if (!Array.isArray(entries)) return [];

  const skills: BundledSkill[] = [];
  for (const entry of entries as { name?: unknown; frontmatter?: unknown }[]) {
    const { name, frontmatter } = entry ?? {};
    // The skill name becomes a URI segment and a path segment, so anything
    // outside the naming rule is dropped rather than trusted.
    if (typeof name !== "string" || !SKILL_NAME.test(name)) continue;
    if (!frontmatter || typeof frontmatter !== "object") continue;
    const fields = frontmatter as BundledSkill["frontmatter"];
    if (fields.name !== name || typeof fields.description !== "string") continue;
    const file = join(dir, name, "SKILL.md");
    if (!existsSync(file)) continue;
    const bytes = readFileSync(file);
    skills.push({
      name,
      frontmatter: fields,
      text: bytes.toString("utf-8"),
      digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      size: bytes.byteLength,
    });
  }
  return skills;
}
