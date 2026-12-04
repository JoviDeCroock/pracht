#!/usr/bin/env node

/**
 * Package build step: copies the repo's agent skills (skills/<name>/SKILL.md)
 * into `skills/`, so `pracht dev-mcp` serves the skills that match the
 * installed CLI. `skills/index.json` carries each skill's frontmatter as
 * JSON, which the MCP skills extension requires verbatim, so the CLI never
 * parses YAML at runtime. The output directory is gitignored.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const sourceDir = resolve(packageRoot, "../../skills");
const targetDir = join(packageRoot, "skills");

/** The Agent Skills naming rule: lowercase letters, digits, and single hyphens. */
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function fail(message) {
  console.error(`sync-skills: ${message}`);
  process.exit(1);
}

if (!existsSync(sourceDir)) fail(`missing source directory ${sourceDir}`);

rmSync(targetDir, { force: true, recursive: true });

const skills = [];
for (const name of readdirSync(sourceDir).sort()) {
  const skillFile = join(sourceDir, name, "SKILL.md");
  if (!existsSync(skillFile) || !statSync(skillFile).isFile()) continue;

  const source = readFileSync(skillFile, "utf-8");
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) fail(`${skillFile} has no YAML frontmatter`);
  // Hosts verify each read against the digest of the file's bytes, and the
  // server sends the file as text, so it must round-trip through UTF-8.
  if (!Buffer.from(source, "utf-8").equals(readFileSync(skillFile))) {
    fail(`${skillFile} is not valid UTF-8`);
  }
  let frontmatter;
  try {
    frontmatter = parse(match[1]);
  } catch (error) {
    fail(`${skillFile} frontmatter is not valid YAML: ${error.message}`);
  }
  if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) {
    fail(`${skillFile} frontmatter is not a mapping`);
  }
  if (frontmatter.name !== name || !SKILL_NAME.test(name) || name.length > 64) {
    fail(`${skillFile} frontmatter name must equal its directory name "${name}"`);
  }
  if (typeof frontmatter.description !== "string" || frontmatter.description.trim() === "") {
    fail(`${skillFile} frontmatter needs a description`);
  }

  mkdirSync(join(targetDir, name), { recursive: true });
  copyFileSync(skillFile, join(targetDir, name, "SKILL.md"));
  skills.push({ name, frontmatter });
}

if (skills.length === 0) fail(`no SKILL.md files found in ${sourceDir}`);

writeFileSync(join(targetDir, "index.json"), `${JSON.stringify({ skills }, null, 2)}\n`);
console.log(`sync-skills: copied ${skills.length} skills into packages/cli/skills`);
