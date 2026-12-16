import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { agentDocReadPaths } from "../core/agent_doc_paths.js";
import {
  existingSystemGraphPaths,
  isSystemGraphPath,
} from "../core/system_graph_path.js";
import YAML from "yaml";
import {
  activeHandoffOpenTaskLines,
  extractArchiveRefs,
} from "../core/handoff_active_text.js";
import { contextDocs } from "./context_docs.js";

export const CONTEXT_INDEX_SCHEMA_VERSION = "anamnesis.context_index.v1";
export const CONTEXT_INDEX_PATH = ".anamnesis/context/index.jsonl";

export type ContextIndexKind =
  | "agent-rule"
  | "ontology-entity"
  | "ontology-relationship"
  | "ontology-rule"
  | "handoff-task"
  | "evidence-summary"
  | "manifest-entry"
  | "doc-section"
  | "doc-page"
  | "doc-heading"
  | "doc-ontology-ref"
  | "task-harness";

export type ContextIndexFreshness = "current" | "stale" | "unknown";
export type ContextQueryIndexStatus =
  | "current"
  | "rebuilt-missing"
  | "rebuilt-stale"
  | "custom"
  | "custom-stale";

export interface ContextIndexEntry {
  schema_version: typeof CONTEXT_INDEX_SCHEMA_VERSION;
  id: string;
  kind: ContextIndexKind;
  source_path: string;
  source_mtime: string;
  source_hash: string;
  scope_path: string;
  stable_ref: string;
  title: string;
  snippet: string;
  tags: string[];
  freshness: ContextIndexFreshness;
}

export interface ContextIndexSummary {
  entries: number;
  sources: number;
  byKind: Record<ContextIndexKind, number>;
  warnings: number;
}

export interface ContextIndexResult {
  schema_version: typeof CONTEXT_INDEX_SCHEMA_VERSION;
  projectRoot: string;
  generatedAt: string;
  indexPath: string;
  entries: ContextIndexEntry[];
  summary: ContextIndexSummary;
  warnings: string[];
  writtenPath?: string;
}

export interface ContextIndexOptions {
  projectRoot: string;
  write?: boolean;
  outputPath?: string;
  now?: () => Date;
}

export interface ContextQueryMatch {
  entry: ContextIndexEntry;
  score: number;
}

export interface ContextQueryResult {
  schema_version: typeof CONTEXT_INDEX_SCHEMA_VERSION;
  projectRoot: string;
  indexPath: string;
  query: string;
  kind?: ContextIndexKind;
  matches: ContextQueryMatch[];
  warnings: string[];
  summary: {
    entriesSearched: number;
    matches: number;
    indexStatus: ContextQueryIndexStatus;
    changedSources: number;
    missingSources: number;
    newSources: number;
    missingGeneratedKinds: number;
  };
}

export interface ContextQueryOptions {
  projectRoot: string;
  query: string;
  kind?: string;
  limit?: number;
  indexPath?: string;
}

export interface ContextIndexFreshnessReport {
  changedSources: string[];
  missingSources: string[];
  newSources: string[];
  missingGeneratedKinds: ContextIndexKind[];
}

interface QueryEntries {
  entries: ContextIndexEntry[];
  warnings: string[];
  indexStatus: ContextQueryIndexStatus;
  freshness: ContextIndexFreshnessReport;
}

interface CurrentContextSourceState {
  sourcePaths: Set<string>;
  expectedGeneratedKinds: Set<ContextIndexKind>;
}

export class ContextIndexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContextIndexError";
  }
}

interface ContextSource {
  absPath: string;
  relPath: string;
  kind: "markdown" | "yaml" | "json" | "jsonl";
  agentRule?: boolean;
}

interface SourceContext {
  projectRoot: string;
  source: ContextSource;
  content: string;
  sourceMtime: string;
}

const DEFAULT_DOCS = [
  "README.md",
  "CHANGELOG.md",
  "docs/ROADMAP.md",
  "docs/DESIGN.md",
  "docs/ADAPTER-PARITY.md",
  "docs/AGENT-TASK-BENCHMARKS.md",
  "docs/BENCHMARKS.md",
  "docs/BENCHMARK-GALLERY.md",
  "docs/CONTEXT-INDEX-DESIGN.md",
] as const;

const DEFAULT_DOC_DIRS = ["docs/roadmap", "docs/dogfood", "docs/changelog"] as const;
const DEFAULT_DOC_DIR_FILE_LIMIT = 200;

const CONTEXT_KINDS = new Set<ContextIndexKind>([
  "agent-rule",
  "ontology-entity",
  "ontology-relationship",
  "ontology-rule",
  "handoff-task",
  "evidence-summary",
  "manifest-entry",
  "doc-section",
  "doc-page",
  "doc-heading",
  "doc-ontology-ref",
  "task-harness",
]);

const CONTEXT_FRESHNESS = new Set<ContextIndexFreshness>([
  "current",
  "stale",
  "unknown",
]);

export function contextIndex(opts: ContextIndexOptions): ContextIndexResult {
  const projectRoot = path.resolve(opts.projectRoot);
  const generatedAt = (opts.now ?? (() => new Date()))().toISOString();
  const indexPath = opts.outputPath ?? CONTEXT_INDEX_PATH;
  const warnings: string[] = [];
  const sources = discoverContextSources(projectRoot, warnings);
  const entries = sources.flatMap((source) => {
    try {
      return entriesForSource(projectRoot, source);
    } catch (e) {
      warnings.push(`${source.relPath}: ${(e as Error).message}`);
      return [];
    }
  });
  try {
    entries.push(...documentGraphEntries(projectRoot, warnings));
  } catch (e) {
    warnings.push(`context docs: ${(e as Error).message}`);
  }
  const sortedEntries = dedupeEntries(entries).sort(compareEntries);
  const indexedSourceCount = uniqueStrings(
    sortedEntries.map((entry) => entry.source_path),
  ).length;
  const result: ContextIndexResult = {
    schema_version: CONTEXT_INDEX_SCHEMA_VERSION,
    projectRoot: ".",
    generatedAt,
    indexPath,
    entries: sortedEntries,
    warnings,
    summary: {
      entries: sortedEntries.length,
      sources: indexedSourceCount,
      byKind: countByKind(sortedEntries),
      warnings: warnings.length,
    },
  };

  if (opts.write === true) {
    const absPath = path.resolve(projectRoot, indexPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, renderJsonl(sortedEntries), "utf8");
    return {
      ...result,
      writtenPath: displayPathFromProject(projectRoot, absPath),
    };
  }

  return result;
}

export function contextQuery(opts: ContextQueryOptions): ContextQueryResult {
  const projectRoot = path.resolve(opts.projectRoot);
  const query = opts.query.trim();
  if (query.length === 0) {
    throw new ContextIndexError("context query requires a non-empty query string");
  }
  const kind = normalizeKind(opts.kind);
  const indexPath = opts.indexPath ?? CONTEXT_INDEX_PATH;
  const queryEntries = loadQueryEntries(
    projectRoot,
    indexPath,
    opts.indexPath !== undefined,
  );
  const terms = tokenize(query);
  const normalizedQuery = searchable(query).trim();
  const historicalIntent = isHistoricalQuery(terms);
  const diagnosticIntent = isDiagnosticQuery(terms);
  const documentPageIntent = isDocumentPageQuery(terms);
  const entries = queryEntries.entries.filter((entry) => {
    if (kind && entry.kind !== kind) return false;
    if (
      !historicalIntent &&
      entry.kind === "handoff-task" &&
      entry.freshness === "stale"
    ) {
      return false;
    }
    return true;
  });
  const matches = entries
    .map((entry) => ({
      entry,
      score: scoreEntry(
        entry,
        terms,
        normalizedQuery,
        historicalIntent,
        diagnosticIntent,
        documentPageIntent,
      ),
    }))
    .filter((match) => match.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return compareEntries(a.entry, b.entry);
    })
    .slice(0, opts.limit ?? 8);

  return {
    schema_version: CONTEXT_INDEX_SCHEMA_VERSION,
    projectRoot: ".",
    indexPath,
    query,
    ...(kind ? { kind } : {}),
    matches,
    warnings: queryEntries.warnings,
    summary: {
      entriesSearched: entries.length,
      matches: matches.length,
      indexStatus: queryEntries.indexStatus,
      changedSources: queryEntries.freshness.changedSources.length,
      missingSources: queryEntries.freshness.missingSources.length,
      newSources: queryEntries.freshness.newSources.length,
      missingGeneratedKinds: queryEntries.freshness.missingGeneratedKinds.length,
    },
  };
}

export function readContextIndex(
  projectRoot: string,
  indexPath = CONTEXT_INDEX_PATH,
): ContextIndexEntry[] {
  const absPath = path.resolve(projectRoot, indexPath);
  if (!fs.existsSync(absPath)) {
    throw new ContextIndexError(
      `context index not found at ${displayPathFromProject(projectRoot, absPath)} - run 'anamnesis context index --write' first`,
    );
  }
  const entries: ContextIndexEntry[] = [];
  for (const line of fs.readFileSync(absPath, "utf8").split(/\r?\n/)) {
    if (line.trim() === "") continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (isContextIndexEntry(parsed)) {
        entries.push(parsed);
      }
    } catch {
      // Ignore malformed lines in the prototype; a diagnostic command can
      // report them later without blocking all local retrieval.
    }
  }
  return entries;
}

function loadQueryEntries(
  projectRoot: string,
  indexPath: string,
  customIndex: boolean,
): QueryEntries {
  const emptyFreshness = emptyFreshnessReport();
  let entries: ContextIndexEntry[];
  try {
    entries = readContextIndex(projectRoot, indexPath);
  } catch (e) {
    if (customIndex) throw e;
    const rebuilt = contextIndex({ projectRoot, outputPath: indexPath });
    return {
      entries: rebuilt.entries,
      warnings: [
        `${indexPath} was not found; rebuilt context index in memory without writing`,
        ...rebuilt.warnings,
      ],
      indexStatus: "rebuilt-missing",
      freshness: emptyFreshness,
    };
  }

  const freshness = contextIndexFreshness(projectRoot, entries);
  if (!isFreshnessReportStale(freshness)) {
    return {
      entries,
      warnings: [],
      indexStatus: customIndex ? "custom" : "current",
      freshness,
    };
  }

  const warnings = [formatFreshnessWarning(indexPath, freshness)];
  if (customIndex) {
    return {
      entries,
      warnings,
      indexStatus: "custom-stale",
      freshness,
    };
  }

  const rebuilt = contextIndex({ projectRoot, outputPath: indexPath });
  return {
    entries: rebuilt.entries,
    warnings: [
      ...warnings,
      "rebuilt default context index in memory without writing",
      ...rebuilt.warnings,
    ],
    indexStatus: "rebuilt-stale",
    freshness,
  };
}

export function contextIndexFreshness(
  projectRoot: string,
  entries: readonly ContextIndexEntry[],
): ContextIndexFreshnessReport {
  const changedSources = new Set<string>();
  const missingSources: string[] = [];
  const indexedSources = uniqueStrings(entries.map((entry) => entry.source_path));
  const indexedSourceSet = new Set(indexedSources);
  const sourceMtimes = new Map<string, Set<string>>();
  for (const entry of entries) {
    let mtimes = sourceMtimes.get(entry.source_path);
    if (!mtimes) {
      mtimes = new Set<string>();
      sourceMtimes.set(entry.source_path, mtimes);
    }
    mtimes.add(entry.source_mtime);
  }
  const currentEntries = contextIndex({ projectRoot }).entries;
  const indexedSignatures = entrySignaturesBySource(entries);
  const currentSignatures = entrySignaturesBySource(currentEntries);

  for (const sourcePath of indexedSources) {
    const absPath = path.join(projectRoot, sourcePath);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      missingSources.push(sourcePath);
      continue;
    }
    const currentMtime = fs.statSync(absPath).mtime.toISOString();
    if (!sourceMtimes.get(sourcePath)?.has(currentMtime)) {
      changedSources.add(sourcePath);
      continue;
    }
    if (indexedSignatures.get(sourcePath) !== currentSignatures.get(sourcePath)) {
      changedSources.add(sourcePath);
    }
  }

  const currentState = currentContextSourceState(projectRoot);
  const newSources = [...currentState.sourcePaths].filter(
    (sourcePath) => !indexedSourceSet.has(sourcePath),
  );
  const indexedKinds = new Set(entries.map((entry) => entry.kind));
  const missingGeneratedKinds: ContextIndexKind[] = [];
  for (const kind of currentState.expectedGeneratedKinds) {
    if (!indexedKinds.has(kind)) missingGeneratedKinds.push(kind);
  }

  return {
    changedSources: [...changedSources].sort(),
    missingSources: missingSources.sort(),
    newSources: newSources.sort(),
    missingGeneratedKinds,
  };
}

function entrySignaturesBySource(
  entries: readonly ContextIndexEntry[],
): Map<string, string> {
  const bySource = new Map<string, string[]>();
  for (const entry of entries) {
    const signatures = bySource.get(entry.source_path) ?? [];
    signatures.push(`${entry.id}:${entry.source_hash}`);
    bySource.set(entry.source_path, signatures);
  }
  return new Map(
    [...bySource.entries()].map(([sourcePath, signatures]) => [
      sourcePath,
      signatures.sort().join("\n"),
    ]),
  );
}

function currentContextSourceState(projectRoot: string): CurrentContextSourceState {
  const sourcePaths = new Set(
    discoverContextSources(projectRoot).map((source) => source.relPath),
  );
  const expectedGeneratedKinds = new Set<ContextIndexKind>();
  try {
    const docs = contextDocs({ projectRoot });
    for (const page of docs.pages) sourcePaths.add(page.source_path);
    if (docs.summary.pages > 0) expectedGeneratedKinds.add("doc-page");
    if (docs.summary.headings > 0) expectedGeneratedKinds.add("doc-heading");
    if (docs.summary.ontologyRefs > 0) {
      expectedGeneratedKinds.add("doc-ontology-ref");
    }
  } catch {
    // Query freshness should not fail just because optional doc graph scanning
    // cannot complete. The actual query path can still use the stored index.
  }
  return { sourcePaths, expectedGeneratedKinds };
}

function emptyFreshnessReport(): ContextIndexFreshnessReport {
  return {
    changedSources: [],
    missingSources: [],
    newSources: [],
    missingGeneratedKinds: [],
  };
}

function isFreshnessReportStale(report: ContextIndexFreshnessReport): boolean {
  return (
    report.changedSources.length > 0 ||
    report.missingSources.length > 0 ||
    report.newSources.length > 0 ||
    report.missingGeneratedKinds.length > 0
  );
}

function formatFreshnessWarning(
  indexPath: string,
  report: ContextIndexFreshnessReport,
): string {
  const parts = [
    report.changedSources.length > 0
      ? `changed=${report.changedSources.length}`
      : undefined,
    report.missingSources.length > 0
      ? `missing=${report.missingSources.length}`
      : undefined,
    report.newSources.length > 0 ? `new=${report.newSources.length}` : undefined,
    report.missingGeneratedKinds.length > 0
      ? `missing-kinds=${report.missingGeneratedKinds.join(",")}`
      : undefined,
  ].filter((part): part is string => part !== undefined);
  return `${indexPath} is stale (${parts.join(", ")})`;
}

function discoverContextSources(
  projectRoot: string,
  warnings: string[] = [],
): ContextSource[] {
  const sources = new Map<string, ContextSource>();
  const add = (relPath: string, agentRule = false): void => {
    const normalized = normalizeRelPath(relPath);
    if (shouldExcludePath(normalized)) return;
    const absPath = path.join(projectRoot, normalized);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return;
    sources.set(normalized, {
      absPath,
      relPath: normalized,
      kind: sourceKind(normalized),
      ...(agentRule || sources.get(normalized)?.agentRule === true
        ? { agentRule: true }
        : {}),
    });
  };

  for (const docPath of agentDocReadPaths(projectRoot)) add(docPath, true);
  for (const graphPath of existingSystemGraphPaths(projectRoot)) add(graphPath);
  add(".anamnesis/manifest.json");
  add(".anamnesis/evidence/events.jsonl");
  for (const doc of DEFAULT_DOCS) add(doc);
  for (const dir of DEFAULT_DOC_DIRS) {
    const files = topLevelMarkdownFiles(projectRoot, dir);
    if (files.length > DEFAULT_DOC_DIR_FILE_LIMIT) {
      warnings.push(
        `${dir}: ${files.length} Markdown files found; indexed the first ${DEFAULT_DOC_DIR_FILE_LIMIT} by name`,
      );
    }
    for (const relPath of files.slice(0, DEFAULT_DOC_DIR_FILE_LIMIT)) add(relPath);
  }
  for (const relPath of walkFiles(projectRoot, ".anamnesis/ontology")) {
    if (relPath.endsWith(".yaml") || relPath.endsWith(".yml")) add(relPath);
  }
  for (const relPath of walkFiles(projectRoot, ".anamnesis/task-harnesses")) {
    if (relPath.endsWith(".yaml") || relPath.endsWith(".yml")) add(relPath);
  }
  for (const relPath of walkFiles(projectRoot, ".anamnesis/handoff")) {
    if (relPath.endsWith(".md")) add(relPath);
  }

  const activeHandoff = ".anamnesis/handoff/active.md";
  add(activeHandoff);
  const activeAbs = path.join(projectRoot, activeHandoff);
  if (fs.existsSync(activeAbs)) {
    for (const archive of handoffArchiveRefs(
      fs.readFileSync(activeAbs, "utf8"),
    )) {
      add(archive);
    }
  }

  return [...sources.values()].sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function isDirectory(absPath: string): boolean {
  return fs.existsSync(absPath) && fs.statSync(absPath).isDirectory();
}

function topLevelMarkdownFiles(projectRoot: string, relDir: string): string[] {
  const absDir = path.join(projectRoot, relDir);
  if (!isDirectory(absDir)) return [];
  return fs
    .readdirSync(absDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => displayPathFromProject(projectRoot, path.join(absDir, entry.name)))
    .filter((relPath) => !shouldExcludePath(relPath))
    .sort();
}

function walkFiles(projectRoot: string, relDir: string): string[] {
  const absDir = path.join(projectRoot, relDir);
  if (!isDirectory(absDir)) return [];
  const result: string[] = [];
  const stack = [absDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absPath = path.join(dir, entry.name);
      const relPath = displayPathFromProject(projectRoot, absPath);
      if (shouldExcludePath(relPath)) continue;
      if (entry.isDirectory()) {
        stack.push(absPath);
      } else if (entry.isFile()) {
        result.push(relPath);
      }
    }
  }
  return result.sort();
}

function entriesForSource(
  projectRoot: string,
  source: ContextSource,
): ContextIndexEntry[] {
  const content = fs.readFileSync(source.absPath, "utf8");
  const stat = fs.statSync(source.absPath);
  const ctx: SourceContext = {
    projectRoot,
    source,
    content,
    sourceMtime: stat.mtime.toISOString(),
  };
  if (source.kind === "markdown") return markdownEntries(ctx);
  if (source.kind === "yaml") return yamlEntries(ctx);
  if (source.kind === "json") return jsonEntries(ctx);
  return jsonlEntries(ctx);
}

function documentGraphEntries(
  projectRoot: string,
  warnings: string[],
): ContextIndexEntry[] {
  const result = contextDocs({ projectRoot });
  warnings.push(...result.warnings.map((warning) => `context docs: ${warning}`));
  const entries: ContextIndexEntry[] = [];
  const ctxCache = new Map<string, SourceContext>();

  const ctxForPage = (relPath: string): SourceContext | undefined => {
    const cached = ctxCache.get(relPath);
    if (cached) return cached;
    const absPath = path.join(projectRoot, relPath);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return undefined;
    const stat = fs.statSync(absPath);
    const ctx: SourceContext = {
      projectRoot,
      source: {
        absPath,
        relPath,
        kind: "markdown",
      },
      content: fs.readFileSync(absPath, "utf8"),
      sourceMtime: stat.mtime.toISOString(),
    };
    ctxCache.set(relPath, ctx);
    return ctx;
  };

  for (const page of result.pages) {
    const ctx = ctxForPage(page.source_path);
    if (!ctx) continue;
    entries.push(
      makeEntry(ctx, {
        kind: "doc-page",
        stableRef: "file",
        title: page.title,
        snippet: [
          `${page.heading_count} heading(s)`,
          `${page.outbound_links} outbound link(s)`,
          `${page.inbound_links} inbound link(s)`,
          `${page.ontology_refs} ontology ref(s)`,
          page.canonical ? "canonical" : undefined,
        ]
          .filter((part): part is string => part !== undefined)
          .join("; "),
        tags: [
          ...tagsForSource(page.source_path),
          "doc-page",
          ...(page.canonical ? ["canonical"] : []),
        ],
      }),
    );
  }

  for (const heading of result.headings) {
    const ctx = ctxForPage(heading.source_path);
    if (!ctx) continue;
    const lines = ctx.content.split(/\r?\n/);
    entries.push(
      makeEntry(ctx, {
        kind: "doc-heading",
        stableRef: heading.stable_ref,
        title: heading.title,
        snippet: snippetAfterLine(lines, heading.line) || heading.title,
        tags: [
          ...tagsForSource(heading.source_path),
          "doc-heading",
          `h${heading.depth}`,
          heading.slug,
        ],
      }),
    );
  }

  for (const ref of result.ontology_refs) {
    const ctx = ctxForPage(ref.source_path);
    if (!ctx) continue;
    const lines = ctx.content.split(/\r?\n/);
    const lineText = lines[ref.line - 1]?.trim() ?? "";
    entries.push(
      makeEntry(ctx, {
        kind: "doc-ontology-ref",
        stableRef: ref.stable_ref,
        title: `Ontology ref ${ref.target}`,
        snippet: cleanText(
          [
            `line ${ref.line}`,
            `target ${ref.target}`,
            `status ${ref.status}`,
            lineText,
          ].join("; "),
          240,
        ),
        tags: [
          ...tagsForSource(ref.source_path),
          "doc-ontology-ref",
          ref.status,
          ref.target,
        ],
      }),
    );
  }

  return entries;
}

function markdownEntries(ctx: SourceContext): ContextIndexEntry[] {
  const lines = ctx.content.split(/\r?\n/);
  const headings: { level: number; title: string; line: number }[] = [];
  lines.forEach((line, idx) => {
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (match) {
      headings.push({
        level: match[1]!.length,
        title: match[2]!.trim(),
        line: idx,
      });
    }
  });
  if (headings.length === 0) {
    return [
      makeEntry(ctx, {
        kind: markdownKind(ctx.source),
        stableRef: "file",
        title: path.basename(ctx.source.relPath),
        snippet: snippetFromLines(lines),
        tags: tagsForSource(ctx.source.relPath),
      }),
    ];
  }

  const slugCounts = new Map<string, number>();
  return headings.map((heading, index) => {
    const endLine = headings[index + 1]?.line ?? lines.length;
    const body = lines.slice(heading.line + 1, endLine);
    const slug = slugify(heading.title);
    const occurrence = (slugCounts.get(slug) ?? 0) + 1;
    slugCounts.set(slug, occurrence);
    const stableRef =
      occurrence === 1 ? `heading:${slug}` : `heading:${slug}:${occurrence}`;
    return makeEntry(ctx, {
      kind: markdownKind(ctx.source),
      stableRef,
      title: heading.title,
      snippet: snippetFromLines(body) || heading.title,
      tags: [...tagsForSource(ctx.source.relPath), `h${heading.level}`, slug],
    });
  });
}

function yamlEntries(ctx: SourceContext): ContextIndexEntry[] {
  const parsed = YAML.parse(ctx.content) as unknown;
  if (ctx.source.relPath.startsWith(".anamnesis/task-harnesses/")) {
    return taskHarnessEntries(ctx, parsed);
  }
  const entries: ContextIndexEntry[] = [];
  collectStructuredEntries(ctx, parsed, [], entries);
  if (entries.length === 0) {
    entries.push(
      makeEntry(ctx, {
        kind: isSystemGraphPath(ctx.source.relPath)
          ? "ontology-entity"
          : "ontology-rule",
        stableRef: "file",
        title: path.basename(ctx.source.relPath),
        snippet: snippetFromLines(ctx.content.split(/\r?\n/)),
        tags: tagsForSource(ctx.source.relPath),
      }),
    );
  }
  return entries;
}

function taskHarnessEntries(
  ctx: SourceContext,
  parsed: unknown,
): ContextIndexEntry[] {
  if (!isObject(parsed)) {
    return [
      makeEntry(ctx, {
        kind: "task-harness",
        stableRef: "file",
        title: path.basename(ctx.source.relPath),
        snippet: snippetFromLines(ctx.content.split(/\r?\n/)),
        tags: tagsForSource(ctx.source.relPath),
      }),
    ];
  }

  const id =
    stringField(parsed, "id") ??
    path.basename(ctx.source.relPath).replace(/\.(ya?ml)$/i, "");
  const lifecycle = objectField(parsed, "lifecycle");
  const lifecycleKind = lifecycle ? stringField(lifecycle, "kind") : undefined;
  const requiredEvidence = Array.isArray(parsed.required_evidence)
    ? parsed.required_evidence.length
    : 0;
  const testCommands = Array.isArray(parsed.test_commands)
    ? parsed.test_commands.length
    : 0;
  const snippet = [
    stringField(parsed, "goal"),
    stringField(parsed, "stop_condition"),
    requiredEvidence > 0 ? `required_evidence=${requiredEvidence}` : undefined,
    testCommands > 0 ? `test_commands=${testCommands}` : undefined,
  ]
    .filter((part): part is string => part !== undefined)
    .join(" ");

  return [
    makeEntry(ctx, {
      kind: "task-harness",
      stableRef: `harness:${id}`,
      title: stringField(parsed, "title") ?? stringField(parsed, "name") ?? id,
      snippet:
        snippet.length > 0
          ? snippet
          : snippetFromLines(ctx.content.split(/\r?\n/)),
      tags: [
        ...tagsForSource(ctx.source.relPath),
        "task-harness",
        id,
        ...(lifecycleKind ? [lifecycleKind] : []),
      ],
    }),
  ];
}

function jsonEntries(ctx: SourceContext): ContextIndexEntry[] {
  const parsed = JSON.parse(ctx.content) as unknown;
  if (ctx.source.relPath.endsWith(".anamnesis/manifest.json")) {
    return manifestEntries(ctx, parsed);
  }
  return [
    makeEntry(ctx, {
      kind: "doc-section",
      stableRef: "file",
      title: path.basename(ctx.source.relPath),
      snippet: snippetFromLines(ctx.content.split(/\r?\n/)),
      tags: tagsForSource(ctx.source.relPath),
    }),
  ];
}

function jsonlEntries(ctx: SourceContext): ContextIndexEntry[] {
  if (!ctx.source.relPath.endsWith(".anamnesis/evidence/events.jsonl")) {
    return [];
  }
  const valid: unknown[] = [];
  let invalid = 0;
  for (const line of ctx.content.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    try {
      valid.push(JSON.parse(line) as unknown);
    } catch {
      invalid++;
    }
  }
  const byKind = new Map<string, number>();
  let latest = "";
  for (const item of valid) {
    if (!isObject(item)) continue;
    const kind = stringField(item, "kind");
    if (kind) byKind.set(kind, (byKind.get(kind) ?? 0) + 1);
    const generatedAt = stringField(item, "generated_at");
    if (generatedAt && generatedAt >= latest) latest = generatedAt;
  }
  const summary = [
    `${valid.length} valid evidence record(s)`,
    invalid > 0 ? `${invalid} invalid line(s)` : "0 invalid lines",
    latest ? `latest ${latest}` : "no latest record",
    ...[...byKind.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([kind, count]) => `${kind}=${count}`),
  ].join("; ");
  return [
    makeEntry(ctx, {
      kind: "evidence-summary",
      stableRef: "summary",
      title: "Runtime evidence summary",
      snippet: summary,
      tags: ["evidence", "runtime"],
    }),
  ];
}

function manifestEntries(ctx: SourceContext, parsed: unknown): ContextIndexEntry[] {
  if (!isObject(parsed)) return [];
  const entries: ContextIndexEntry[] = [];
  const regions = Array.isArray(parsed.regions) ? parsed.regions : [];
  for (const region of regions) {
    if (!isObject(region)) continue;
    const file = stringField(region, "file");
    const regionId = stringField(region, "region_id");
    if (!file || !regionId) continue;
    entries.push(
      makeEntry(ctx, {
        kind: "manifest-entry",
        stableRef: `regions[${regionId}]`,
        title: `Managed region ${regionId}`,
        snippet: `${file} region ${regionId} from fragment ${stringField(region, "fragment_id") ?? "unknown"}`,
        tags: ["manifest", "region", regionId, file],
      }),
    );
  }
  const files = Array.isArray(parsed.files) ? parsed.files : [];
  for (const fileEntry of files) {
    if (!isObject(fileEntry)) continue;
    const filePath = stringField(fileEntry, "path");
    if (!filePath) continue;
    entries.push(
      makeEntry(ctx, {
        kind: "manifest-entry",
        stableRef: `files[${filePath}]`,
        title: `Managed file ${filePath}`,
        snippet: `${filePath} from fragment ${stringField(fileEntry, "fragment_id") ?? "unknown"}`,
        tags: ["manifest", "file", filePath],
      }),
    );
  }
  return entries;
}

function collectStructuredEntries(
  ctx: SourceContext,
  value: unknown,
  pointer: string[],
  entries: ContextIndexEntry[],
): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      if (isObject(item) && stringField(item, "id")) {
        const id = stringField(item, "id")!;
        const stableRef = `${pointer.join(".") || "items"}[${id}]`;
        const kind = kindForYamlPointer(pointer, item);
        entries.push(
          makeEntry(ctx, {
            kind,
            stableRef,
            title: titleFromObject(item, id),
            snippet: snippetFromValue(item),
            tags: [...tagsForSource(ctx.source.relPath), ...pointer, id],
          }),
        );
      }
      collectStructuredEntries(ctx, item, [...pointer, String(index)], entries);
    });
    return;
  }
  if (!isObject(value)) return;

  for (const [key, child] of Object.entries(value)) {
    if (shouldIndexYamlObject(pointer, key, child)) {
      const childObject = child as Record<string, unknown>;
      const stableRef = [...pointer, key].join(".");
      const kind = kindForYamlPointer([...pointer, key], childObject);
      entries.push(
        makeEntry(ctx, {
          kind,
          stableRef,
          title: titleFromObject(childObject, key),
          snippet: snippetFromValue(childObject),
          tags: [...tagsForSource(ctx.source.relPath), ...pointer, key],
        }),
      );
    }
    collectStructuredEntries(ctx, child, [...pointer, key], entries);
  }
}

function shouldIndexYamlObject(
  pointer: readonly string[],
  key: string,
  value: unknown,
): boolean {
  if (!isObject(value)) return false;
  if (stringField(value, "id") || stringField(value, "name")) return true;
  if (pointer.length === 0) return key !== "schema_version" && key !== "managed_by";
  return false;
}

function kindForYamlPointer(
  pointer: readonly string[],
  value: Record<string, unknown>,
): ContextIndexKind {
  const joined = pointer.join(".").toLowerCase();
  if (
    joined.includes("relationship") ||
    joined.includes("flow") ||
    stringField(value, "from") ||
    stringField(value, "to")
  ) {
    return "ontology-relationship";
  }
  if (
    joined.includes("rule") ||
    joined.includes("invariant") ||
    joined.includes("operational_note") ||
    joined.includes("note") ||
    stringField(value, "rule") ||
    stringField(value, "question")
  ) {
    return "ontology-rule";
  }
  return "ontology-entity";
}

function makeEntry(
  ctx: SourceContext,
  fields: {
    kind: ContextIndexKind;
    stableRef: string;
    title: string;
    snippet: string;
    tags: string[];
  },
): ContextIndexEntry {
  const scopePath = scopePathForSource(ctx.source.relPath);
  const sliceHash = hashString(
    `${ctx.source.relPath}\n${fields.stableRef}\n${fields.title}\n${fields.snippet}`,
  );
  return {
    schema_version: CONTEXT_INDEX_SCHEMA_VERSION,
    id: stableEntryId(fields.kind, ctx.source.relPath, fields.stableRef),
    kind: fields.kind,
    source_path: ctx.source.relPath,
    source_mtime: ctx.sourceMtime,
    source_hash: sliceHash,
    scope_path: scopePath,
    stable_ref: fields.stableRef,
    title: cleanText(fields.title, 96),
    snippet: cleanText(fields.snippet, 240),
    tags: uniqueStrings(
      [...fields.tags, ...handoffLifecycleTags(ctx)].map(slugify).filter(Boolean),
    ).slice(0, 12),
    freshness: freshnessForSource(ctx),
  };
}

function handoffArchiveRefs(content: string): string[] {
  const refs = new Set<string>();
  const archiveRegex = /archive:\s*`?([^`\s)]+\.md)`?/g;
  let match: RegExpExecArray | null;
  while ((match = archiveRegex.exec(content)) !== null) {
    const candidate = normalizeRelPath(match[1]!);
    if (candidate.startsWith(".anamnesis/handoff/")) refs.add(candidate);
  }
  return [...refs].sort();
}

function markdownKind(source: ContextSource): ContextIndexKind {
  const relPath = source.relPath;
  if (source.agentRule === true) return "agent-rule";
  if (relPath.startsWith(".anamnesis/handoff/")) return "handoff-task";
  return "doc-section";
}

function sourceKind(relPath: string): ContextSource["kind"] {
  if (relPath.endsWith(".yaml") || relPath.endsWith(".yml")) return "yaml";
  if (relPath.endsWith(".jsonl")) return "jsonl";
  if (relPath.endsWith(".json")) return "json";
  return "markdown";
}

function shouldExcludePath(relPath: string): boolean {
  const parts = relPath.split("/");
  if (
    parts.includes("node_modules") ||
    parts.includes(".git") ||
    parts.includes("dist") ||
    parts.includes("build") ||
    parts.includes(".next") ||
    parts.includes(".venv") ||
    parts.includes("venv") ||
    parts.includes("__pycache__") ||
    relPath.startsWith(".anamnesis/backups/") ||
    relPath.startsWith(".anamnesis/overrides/") ||
    relPath.startsWith(".anamnesis/work-inputs/") ||
    relPath.startsWith(".anamnesis/work-prompt-stage/") ||
    relPath.startsWith(".anamnesis/handoff/drafts/")
  ) {
    return true;
  }
  const name = parts.at(-1) ?? relPath;
  return (
    name === ".env" ||
    name === "draft.md" ||
    name.startsWith(".env.") ||
    name.endsWith(".pem") ||
    name.endsWith(".key") ||
    name.endsWith(".p12") ||
    name.endsWith(".tfstate") ||
    name.endsWith(".tfstate.backup") ||
    name.endsWith(".log")
  );
}

function isContextIndexEntry(value: unknown): value is ContextIndexEntry {
  if (!isObject(value)) return false;
  return (
    value.schema_version === CONTEXT_INDEX_SCHEMA_VERSION &&
    typeof value.id === "string" &&
    CONTEXT_KINDS.has(value.kind as ContextIndexKind) &&
    typeof value.source_path === "string" &&
    typeof value.source_mtime === "string" &&
    typeof value.source_hash === "string" &&
    typeof value.scope_path === "string" &&
    typeof value.stable_ref === "string" &&
    typeof value.title === "string" &&
    typeof value.snippet === "string" &&
    CONTEXT_FRESHNESS.has(value.freshness as ContextIndexFreshness) &&
    Array.isArray(value.tags) &&
    value.tags.every((tag) => typeof tag === "string")
  );
}

function renderJsonl(entries: readonly ContextIndexEntry[]): string {
  return entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
}

function countByKind(
  entries: readonly ContextIndexEntry[],
): Record<ContextIndexKind, number> {
  const counts = Object.fromEntries(
    [...CONTEXT_KINDS].map((kind) => [kind, 0]),
  ) as Record<ContextIndexKind, number>;
  for (const entry of entries) counts[entry.kind]++;
  return counts;
}

function scoreEntry(
  entry: ContextIndexEntry,
  terms: readonly string[],
  normalizedQuery: string,
  historicalIntent: boolean,
  diagnosticIntent: boolean,
  documentPageIntent: boolean,
): number {
  const title = searchable(entry.title);
  const tags = searchable(entry.tags.join(" "));
  const snippet = searchable(entry.snippet);
  const source = searchable(`${entry.source_path} ${entry.stable_ref}`);
  let lexicalScore = 0;
  if (normalizedQuery.length > 0) {
    if (title === normalizedQuery) lexicalScore += 24;
    else if (title.includes(normalizedQuery)) lexicalScore += 18;
    if (tags.includes(normalizedQuery)) lexicalScore += 12;
    if (snippet.includes(normalizedQuery)) lexicalScore += 8;
    if (source.includes(normalizedQuery)) lexicalScore += 6;
  }
  for (const term of terms) {
    if (title.includes(term)) lexicalScore += 6;
    if (tags.includes(term)) lexicalScore += 4;
    if (snippet.includes(term)) lexicalScore += 3;
    if (source.includes(term)) lexicalScore += 2;
  }
  if (lexicalScore <= 0) return 0;
  return Math.max(
    1,
    lexicalScore +
      kindPriority(entry.kind) +
      sourcePriority(entry.source_path) +
      freshnessPriority(entry, historicalIntent) +
      diagnosticPriority(entry, diagnosticIntent) +
      documentPagePriority(entry, documentPageIntent),
  );
}

function kindPriority(kind: ContextIndexKind): number {
  switch (kind) {
    case "doc-heading":
    case "doc-ontology-ref":
      return 5;
    case "ontology-rule":
    case "ontology-relationship":
    case "ontology-entity":
      return 4;
    case "task-harness":
      return 3;
    case "doc-page":
    case "handoff-task":
      return 2;
    case "agent-rule":
      return 1;
    default:
      return 0;
  }
}

function sourcePriority(sourcePath: string): number {
  if (sourcePath === ".anamnesis/handoff/active.md") return 6;
  if (isSystemGraphPath(sourcePath)) return 5;
  if (sourcePath.startsWith(".anamnesis/ontology/")) return 4;
  if (sourcePath.startsWith(".anamnesis/task-harnesses/")) return 3;
  if (sourcePath.startsWith(".anamnesis/handoff/")) return 2;
  if (sourcePath === "README.md") return 1;
  return 0;
}

function freshnessPriority(
  entry: ContextIndexEntry,
  historicalIntent: boolean,
): number {
  if (entry.freshness === "current") return 2;
  if (entry.freshness === "stale") {
    if (entry.kind === "handoff-task" && historicalIntent) return 2;
    return -12;
  }
  return 0;
}

function isHistoricalQuery(terms: readonly string[]): boolean {
  const signals = new Set([
    "archive",
    "archived",
    "closed",
    "cold",
    "deprecated",
    "historical",
    "history",
    "old",
    "past",
    "previous",
    "superseded",
    "과거",
    "보관",
    "이전",
    "종료",
  ]);
  return terms.some((term) => signals.has(term));
}

function isDiagnosticQuery(terms: readonly string[]): boolean {
  const signals = new Set([
    "broken",
    "invalid",
    "missing",
    "stale",
    "warning",
    "깨진",
    "누락",
    "없음",
    "잘못된",
  ]);
  return terms.some((term) => signals.has(term));
}

function isDocumentPageQuery(terms: readonly string[]): boolean {
  const signals = new Set(["document", "page", "문서", "페이지"]);
  return terms.some((term) => signals.has(term));
}

function diagnosticPriority(
  entry: ContextIndexEntry,
  diagnosticIntent: boolean,
): number {
  if (entry.kind !== "doc-ontology-ref" || !entry.tags.includes("missing")) {
    return 0;
  }
  return diagnosticIntent ? 5 : -15;
}

function documentPagePriority(
  entry: ContextIndexEntry,
  documentPageIntent: boolean,
): number {
  return documentPageIntent && entry.kind === "doc-page" ? 14 : 0;
}

function normalizeKind(kind: string | undefined): ContextIndexKind | undefined {
  if (kind === undefined) return undefined;
  if (CONTEXT_KINDS.has(kind as ContextIndexKind)) return kind as ContextIndexKind;
  throw new ContextIndexError(
    `unknown context kind '${kind}'. Expected one of: ${[...CONTEXT_KINDS].sort().join(", ")}`,
  );
}

function tokenize(input: string): string[] {
  return uniqueStrings(
    searchable(input)
      .split(/\s+/)
      .map((term) => term.trim())
      .filter((term) => term.length > 0),
  );
}

function searchable(input: string): string {
  return input.toLowerCase().replace(/[^a-z0-9가-힣_.:/-]+/g, " ");
}

function snippetFromLines(lines: readonly string[]): string {
  const clean = lines
    .filter((line) => !line.trim().startsWith("```"))
    .map((line) => line.replace(/^[-*]\s+/, "").trim())
    .filter((line) => line.length > 0)
    .slice(0, 4)
    .join(" ");
  return cleanText(clean, 240);
}

function snippetAfterLine(lines: readonly string[], oneBasedLine: number): string {
  return snippetFromLines(lines.slice(oneBasedLine, oneBasedLine + 8));
}

function snippetFromValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (isObject(value)) {
    const candidates = [
      stringField(value, "rule"),
      stringField(value, "reason"),
      stringField(value, "description"),
      stringField(value, "question"),
      stringField(value, "path"),
      stringField(value, "source"),
    ].filter((item): item is string => item !== undefined);
    if (candidates.length > 0) return candidates.join(" ");
  }
  return JSON.stringify(value);
}

function titleFromObject(value: Record<string, unknown>, fallback: string): string {
  return (
    stringField(value, "title") ??
    stringField(value, "name") ??
    stringField(value, "id") ??
    stringField(value, "rule") ??
    fallback
  );
}

function tagsForSource(relPath: string): string[] {
  const tags = relPath
    .split(/[/.]+/)
    .map(slugify)
    .filter((tag) => tag.length > 0);
  if (relPath.startsWith(".anamnesis/ontology/")) tags.push("ontology");
  if (relPath.startsWith(".anamnesis/handoff/")) tags.push("handoff");
  if (relPath.startsWith(".anamnesis/task-harnesses/")) {
    tags.push("task-harness");
  }
  if (relPath.startsWith("docs/")) tags.push("docs");
  return uniqueStrings(tags);
}

function scopePathForSource(relPath: string): string {
  const marker = "/.anamnesis/";
  const idx = relPath.indexOf(marker);
  if (idx < 0) return ".";
  return relPath.slice(0, idx) || ".";
}

function freshnessForSource(ctx: SourceContext): ContextIndexFreshness {
  if (ctx.source.relPath === ".anamnesis/handoff/active.md") {
    const openText = activeHandoffOpenTaskLines(ctx.content).join("\n");
    const missing = extractArchiveRefs(openText).filter(
      (archive) => !fs.existsSync(path.join(ctx.projectRoot, archive)),
    );
    return missing.length > 0 ? "stale" : "current";
  }
  if (ctx.source.relPath.startsWith(".anamnesis/handoff/")) {
    const activeReferenced = activeHandoffArchiveRefs(ctx.projectRoot).has(
      ctx.source.relPath,
    );
    return handoffLifecycleInactive(ctx.content, activeReferenced)
      ? "stale"
      : "current";
  }
  return "current";
}

function handoffLifecycleInactive(
  content: string,
  activeReferenced: boolean,
): boolean {
  const lifecycle = handoffLifecycleMetadata(content);
  const status = lifecycle.handoffStatus?.toLowerCase();
  const tier = lifecycle.retentionTier?.toLowerCase();
  return (
    status === "deprecated" ||
    status === "superseded" ||
    (!activeReferenced && (status === "closed" || tier === "cold")) ||
    tier === "deprecated" ||
    lifecycle.supersededBy !== undefined
  );
}

function activeHandoffArchiveRefs(projectRoot: string): Set<string> {
  const activePath = path.join(projectRoot, ".anamnesis/handoff/active.md");
  if (!fs.existsSync(activePath)) return new Set();
  const openText = activeHandoffOpenTaskLines(
    fs.readFileSync(activePath, "utf8"),
  ).join("\n");
  return new Set(extractArchiveRefs(openText).map(normalizeRelPath));
}

function handoffLifecycleTags(ctx: SourceContext): string[] {
  if (!ctx.source.relPath.startsWith(".anamnesis/handoff/")) return [];
  const lifecycle = handoffLifecycleMetadata(ctx.content);
  return [
    lifecycle.handoffStatus,
    lifecycle.retentionTier,
    lifecycle.supersededBy ? "superseded" : undefined,
  ].filter((value): value is string => value !== undefined);
}

function handoffLifecycleMetadata(content: string): {
  handoffStatus?: string;
  retentionTier?: string;
  supersededBy?: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!match) return {};
  try {
    const parsed = YAML.parse(match[1] ?? "") as unknown;
    if (!isObject(parsed)) return {};
    return {
      ...(typeof parsed.handoff_status === "string"
        ? { handoffStatus: parsed.handoff_status }
        : {}),
      ...(typeof parsed.retention_tier === "string"
        ? { retentionTier: parsed.retention_tier }
        : {}),
      ...(typeof parsed.superseded_by === "string"
        ? { supersededBy: parsed.superseded_by }
        : {}),
    };
  } catch {
    return {};
  }
}

function stableEntryId(
  kind: ContextIndexKind,
  relPath: string,
  stableRef: string,
): string {
  const readable = `${kind}:${slugify(relPath.replace(/\.[^.]+$/, ""))}:${slugify(stableRef)}`;
  if (readable.length <= 120) return readable;
  return `${kind}:${shortHash(`${relPath}:${stableRef}`)}`;
}

function dedupeEntries(entries: readonly ContextIndexEntry[]): ContextIndexEntry[] {
  const byId = new Map<string, ContextIndexEntry>();
  for (const entry of entries) {
    const existing = byId.get(entry.id);
    if (!existing || compareEntries(entry, existing) < 0) {
      byId.set(entry.id, entry);
    }
  }
  return [...byId.values()];
}

function compareEntries(a: ContextIndexEntry, b: ContextIndexEntry): number {
  return (
    a.source_path.localeCompare(b.source_path) ||
    a.kind.localeCompare(b.kind) ||
    a.stable_ref.localeCompare(b.stable_ref) ||
    a.id.localeCompare(b.id)
  );
}

function cleanText(value: string, maxLength: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9가-힣]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function displayPathFromProject(projectRoot: string, absPath: string): string {
  const rel = path.relative(projectRoot, absPath).replace(/\\/g, "/");
  return rel === "" ? "." : rel;
}

function hashString(content: string): string {
  return `sha256:${crypto.createHash("sha256").update(content).digest("hex")}`;
}

function shortHash(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex").slice(0, 16);
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function objectField(
  value: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const field = value[key];
  return isObject(field) ? field : undefined;
}

function stringField(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  const field = value[key];
  return typeof field === "string" && field.length > 0 ? field : undefined;
}
