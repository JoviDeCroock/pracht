import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { colorEnabled } from "./utils.js";

const SIZE_UNITS: Record<string, number> = {
  b: 1,
  kb: 1024,
  mb: 1024 * 1024,
  gb: 1024 * 1024 * 1024,
};

const SIZE_RE = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/;

/**
 * Parse a size budget value into bytes. Accepts plain numbers (bytes) or
 * size strings like "120kb" / "1mb" (1kb = 1024 bytes).
 */
export function parseSizeToBytes(value: string | number): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(
        `Invalid size ${JSON.stringify(value)}: expected a positive number of bytes.`,
      );
    }
    return Math.floor(value);
  }

  const match = SIZE_RE.exec(value.trim().toLowerCase());
  if (!match) {
    throw new Error(
      `Invalid size ${JSON.stringify(value)}: expected a byte count or a size string like "120kb" or "1mb".`,
    );
  }

  const amount = Number.parseFloat(match[1]);
  const bytes = Math.round(amount * SIZE_UNITS[match[2] ?? "b"]);
  if (bytes <= 0) {
    throw new Error(`Invalid size ${JSON.stringify(value)}: expected a positive size.`);
  }
  return bytes;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}b`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)}kb`;
  return `${(kb / 1024).toFixed(2)}mb`;
}

interface ChunkSource {
  kind: "route" | "shell" | "island" | "bootstrap" | "client";
  file: string;
}

export interface BundleChunk {
  /** Manifest roots whose static import closure includes this chunk. */
  sources: ChunkSource[];
  url: string;
  bytes: number;
  gzipBytes: number;
}

export interface RouteBundle {
  id?: string;
  path: string;
  render: string;
  /** Hydration mode; omitted for the default "full". */
  hydration?: string;
  /** Route-specific chunks (route module + shell, excluding shared entry chunks). */
  chunks: BundleChunk[];
  /** Shared chunks also imported by this page. Sizes live in report.shared. */
  sharedImports?: Pick<BundleChunk, "url" | "sources">[];
  routeBytes: number;
  routeGzipBytes: number;
  /**
   * For full-hydration routes: route-specific + shared entry chunks.
   * For islands routes: islands bootstrap + island chunks only — the full
   * client runtime is never loaded. Island chunks are an upper bound (every
   * island in the app), because which islands a page uses is only known at
   * render time. For hydration "none" routes this is 0.
   */
  totalBytes: number;
  totalGzipBytes: number;
}

export interface BundleReport {
  /** Chunks loaded by the client entry on every route. */
  shared: {
    chunks: BundleChunk[];
    bytes: number;
    gzipBytes: number;
  };
  /** Sorted by total gzip size, descending. */
  routes: RouteBundle[];
}

export interface BundleReportRoute {
  id?: string;
  path: string;
  render?: string;
  hydration?: string;
  file: string;
  shellFile?: string;
}

export interface CollectBundleReportOptions {
  routes: BundleReportRoute[];
  jsManifest: Record<string, string[]>;
  clientEntryJs: string[];
  /** Transitive chunks of the islands bootstrap entry (empty when unused). */
  islandsEntryJs?: string[];
  /** Source files of all island modules, for islands-route attribution. */
  islandFiles?: string[];
  clientDir: string;
  /**
   * The deploy base the manifest URLs carry (`/docs/assets/x.js`). Files sit
   * under `clientDir` without it, so it is stripped before measuring.
   */
  base?: string;
}

/** Strip leading `./` and `/` so module paths share one canonical form. */
function normalizeModulePath(path: string): string {
  return path.replace(/^\.?\//, "");
}

// Mirrors the runtime's suffix matching (@pracht/core runtime-manifest) so the
// report resolves the same chunks the server injects for each route.
function buildSuffixIndex(manifest: Record<string, string[]>): Map<string, string> {
  const index = new Map<string, string>();
  for (const key of Object.keys(manifest)) {
    const normalized = normalizeModulePath(key);
    if (!normalized) continue;
    if (!index.has(normalized)) index.set(normalized, key);
    for (let i = normalized.indexOf("/"); i !== -1; i = normalized.indexOf("/", i + 1)) {
      const suffix = normalized.slice(i + 1);
      if (suffix && !index.has(suffix)) index.set(suffix, key);
    }
  }
  return index;
}

function resolveManifestEntries(
  manifest: Record<string, string[]>,
  suffixIndex: Map<string, string>,
  file: string,
): string[] {
  if (file in manifest) return manifest[file];
  const resolved = suffixIndex.get(normalizeModulePath(file));
  return resolved ? manifest[resolved] : [];
}

export function collectBundleReport({
  routes,
  jsManifest,
  clientEntryJs,
  islandsEntryJs = [],
  islandFiles = [],
  clientDir,
  base = "/",
}: CollectBundleReportOptions): BundleReport {
  const suffixIndex = buildSuffixIndex(jsManifest);
  const chunkCache = new Map<string, Omit<BundleChunk, "sources">>();

  function measureChunk(url: string): Omit<BundleChunk, "sources"> {
    const cached = chunkCache.get(url);
    if (cached) return cached;

    const relative = url.startsWith(base) ? url.slice(base.length) : url;
    const filePath = join(clientDir, relative.replace(/^\//, ""));
    let bytes = 0;
    let gzipBytes = 0;
    if (existsSync(filePath)) {
      const contents = readFileSync(filePath);
      bytes = contents.byteLength;
      gzipBytes = gzipSync(contents).byteLength;
    }

    const chunk = { url, bytes, gzipBytes };
    chunkCache.set(url, chunk);
    return chunk;
  }

  // Measurements are global, but the same URL can have different origins
  // on different pages. Keep the two separate when projecting the manifest.
  function addSource(index: Map<string, ChunkSource[]>, urls: string[], source: ChunkSource) {
    for (const url of new Set(urls)) {
      const sources = index.get(url);
      if (sources) sources.push(source);
      else index.set(url, [source]);
    }
  }

  function chunksFor(index: Map<string, ChunkSource[]>): BundleChunk[] {
    return Array.from(index, ([url, sources]) => ({ ...measureChunk(url), sources })).sort(
      (left, right) => right.gzipBytes - left.gzipBytes,
    );
  }

  const shared = new Map<string, ChunkSource[]>();
  addSource(shared, clientEntryJs, { kind: "client", file: "virtual:pracht/client" });
  const sharedChunks = chunksFor(shared);
  const sharedBytes = sumBytes(sharedChunks);
  const sharedGzipBytes = sumGzipBytes(sharedChunks);

  // The actual islands rendered depend on data, so this is an upper bound.
  const islands = new Map<string, ChunkSource[]>();
  addSource(islands, islandsEntryJs, { kind: "bootstrap", file: "virtual:pracht/islands-client" });
  for (const file of new Set(islandFiles)) {
    addSource(islands, resolveManifestEntries(jsManifest, suffixIndex, file), {
      kind: "island",
      file,
    });
  }
  const islandChunks = chunksFor(islands);

  const reportRoutes: RouteBundle[] = routes.map((route) => {
    const hydration = route.hydration ?? "full";

    if (hydration === "none") {
      return {
        ...(route.id ? { id: route.id } : {}),
        path: route.path,
        render: route.render ?? "ssr",
        hydration,
        chunks: [],
        routeBytes: 0,
        routeGzipBytes: 0,
        totalBytes: 0,
        totalGzipBytes: 0,
      };
    }

    if (hydration === "islands") {
      const chunks = islandChunks;
      const routeBytes = sumBytes(chunks);
      const routeGzipBytes = sumGzipBytes(chunks);

      return {
        ...(route.id ? { id: route.id } : {}),
        path: route.path,
        render: route.render ?? "ssr",
        hydration,
        chunks,
        routeBytes,
        routeGzipBytes,
        // Islands routes never load the shared client entry.
        totalBytes: routeBytes,
        totalGzipBytes: routeGzipBytes,
      };
    }

    const origins = new Map<string, ChunkSource[]>();
    if (route.shellFile) {
      addSource(origins, resolveManifestEntries(jsManifest, suffixIndex, route.shellFile), {
        kind: "shell",
        file: route.shellFile,
      });
    }
    addSource(origins, resolveManifestEntries(jsManifest, suffixIndex, route.file), {
      kind: "route",
      file: route.file,
    });
    const sharedImports: NonNullable<RouteBundle["sharedImports"]> = [];
    for (const [url, sources] of origins) {
      const client = shared.get(url);
      if (!client) continue;
      sharedImports.push({ url, sources: [...client, ...sources] });
      origins.delete(url);
    }
    const chunks = chunksFor(origins);
    const routeBytes = sumBytes(chunks);
    const routeGzipBytes = sumGzipBytes(chunks);

    return {
      ...(route.id ? { id: route.id } : {}),
      path: route.path,
      render: route.render ?? "ssr",
      chunks,
      ...(sharedImports.length ? { sharedImports } : {}),
      routeBytes,
      routeGzipBytes,
      totalBytes: routeBytes + sharedBytes,
      totalGzipBytes: routeGzipBytes + sharedGzipBytes,
    };
  });

  reportRoutes.sort(
    (left, right) =>
      right.totalGzipBytes - left.totalGzipBytes || left.path.localeCompare(right.path),
  );

  return {
    shared: {
      chunks: sharedChunks,
      bytes: sharedBytes,
      gzipBytes: sharedGzipBytes,
    },
    routes: reportRoutes,
  };
}

function sumBytes(chunks: BundleChunk[]): number {
  return chunks.reduce((total, chunk) => total + chunk.bytes, 0);
}

function sumGzipBytes(chunks: BundleChunk[]): number {
  return chunks.reduce((total, chunk) => total + chunk.gzipBytes, 0);
}

export interface BudgetResult {
  path: string;
  render: string;
  /** The budget value as configured ("120kb", 200000, ...). */
  budget: string | number;
  /** Which budget key matched: the route path or "*". */
  source: string;
  limitBytes: number;
  gzipBytes: number;
  ok: boolean;
}

export interface BudgetEvaluation {
  results: BudgetResult[];
  /** Explicit budget keys that did not match any route. */
  unmatched: string[];
  ok: boolean;
}

export function evaluateBudgets(
  report: BundleReport,
  budgets: Record<string, string | number>,
): BudgetEvaluation {
  const defaultBudget = budgets["*"];
  const explicitKeys = Object.keys(budgets).filter((key) => key !== "*");
  const routePaths = new Set(report.routes.map((route) => route.path));
  const unmatched = explicitKeys.filter((key) => !routePaths.has(key));

  const results: BudgetResult[] = [];
  for (const route of report.routes) {
    const source = route.path in budgets ? route.path : defaultBudget != null ? "*" : null;
    if (source == null) continue;

    const budget = budgets[source];
    const limitBytes = parseSizeToBytes(budget);
    results.push({
      path: route.path,
      render: route.render,
      budget,
      source,
      limitBytes,
      gzipBytes: route.totalGzipBytes,
      ok: route.totalGzipBytes <= limitBytes,
    });
  }

  return {
    results,
    unmatched,
    ok: results.every((result) => result.ok),
  };
}

export interface FormatOptions {
  color?: boolean;
}

export function shouldUseColor(): boolean {
  return colorEnabled(process.stdout);
}

function paint(text: string, code: string, color: boolean): string {
  return color ? `\u001b[${code}m${text}\u001b[0m` : text;
}

export function formatBundleReport(report: BundleReport, options: FormatOptions = {}): string {
  const color = options.color ?? false;
  const rows: {
    label: string;
    raw: string;
    gzip: string;
    sources?: ChunkSource[];
    kind: "chunk" | "total" | "header";
  }[] = [];

  function addChunk(chunk: BundleChunk) {
    rows.push({
      label: `  ${chunk.url}`,
      raw: formatBytes(chunk.bytes),
      gzip: formatBytes(chunk.gzipBytes),
      kind: "chunk",
      sources: chunk.sources,
    });
  }

  for (const route of report.routes) {
    const modeSuffix = route.hydration && route.hydration !== "full" ? `, ${route.hydration}` : "";
    rows.push({
      label: `${route.path} (${route.render}${modeSuffix})`,
      raw: "",
      gzip: "",
      kind: "header",
    });
    for (const chunk of route.chunks) addChunk(chunk);
    for (const { url, sources } of route.sharedImports ?? []) {
      rows.push({ label: `  ${url} (shared)`, raw: "", gzip: "", kind: "chunk", sources });
    }
    const totalLabel =
      route.hydration === "islands"
        ? "  total (islands bootstrap + islands, no shared entry)"
        : route.hydration === "none"
          ? "  total (no client js)"
          : "  total (incl. shared)";
    rows.push({
      label: totalLabel,
      raw: formatBytes(route.totalBytes),
      gzip: formatBytes(route.totalGzipBytes),
      kind: "total",
    });
  }

  rows.push({ label: "shared entry (full hydration)", raw: "", gzip: "", kind: "header" });
  for (const chunk of report.shared.chunks) addChunk(chunk);
  rows.push({
    label: "  total",
    raw: formatBytes(report.shared.bytes),
    gzip: formatBytes(report.shared.gzipBytes),
    kind: "total",
  });

  const labelWidth = Math.max("Route / chunk".length, ...rows.map((row) => row.label.length));
  const gzipWidth = Math.max("Gzip".length, ...rows.map((row) => row.gzip.length));
  const rawWidth = Math.max("Raw".length, ...rows.map((row) => row.raw.length));

  const lines: string[] = [];
  lines.push(
    paint(
      `${"Route / chunk".padEnd(labelWidth)}  ${"Gzip".padStart(gzipWidth)}  ${"Raw".padStart(rawWidth)}`,
      "1",
      color,
    ),
  );

  for (const row of rows) {
    const line = `${row.label.padEnd(labelWidth)}  ${row.gzip.padStart(gzipWidth)}  ${row.raw.padStart(rawWidth)}`;
    if (row.kind === "header") {
      lines.push(paint(line.trimEnd(), "1", color));
    } else if (row.kind === "total") {
      lines.push(paint(line, "36", color));
    } else {
      lines.push(paint(line.trimEnd(), "2", color));
      const sources = row.sources ?? [];
      for (const source of sources.slice(0, 3)) {
        lines.push(paint(`    ↳ ${source.kind} ${source.file}`, "2", color));
      }
      if (sources.length > 3)
        lines.push(paint(`    ↳ +${sources.length - 3} more (see --json)`, "2", color));
    }
  }

  return lines.join("\n");
}

export function formatBudgetResults(
  evaluation: BudgetEvaluation,
  options: FormatOptions = {},
): string {
  const color = options.color ?? false;
  const lines: string[] = [paint("Budgets (gzip client JS)", "1", color)];

  const pathWidth = Math.max(...evaluation.results.map((result) => result.path.length), 0);
  for (const result of evaluation.results) {
    const status = result.ok ? paint("PASS", "32", color) : paint("FAIL", "31", color);
    const comparison = result.ok ? "<=" : ">";
    const suffix = result.source === "*" ? " (*)" : "";
    lines.push(
      `${status}  ${result.path.padEnd(pathWidth)}  ${formatBytes(result.gzipBytes)} ${comparison} ${formatBytes(result.limitBytes)}${suffix}`,
    );
  }

  for (const key of evaluation.unmatched) {
    lines.push(
      paint(`WARN  budget for ${JSON.stringify(key)} does not match any route.`, "33", color),
    );
  }

  return lines.join("\n");
}
