// Agentfile parser / validator / serializer.
// Schema source of truth: specs/agentfile.md (v1/v2).

import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { agentDocSettingsErrors } from "./agent_doc_path_validation.js";
import { rewriteAgentfileText } from "./agentfile_preserve.js";
import { checkpointConfigSchema } from "./checkpoint_config.js";
import {
  type WorkPolicyConfig,
  workPolicyConfigSchema,
} from "./work_policy.js";
import {
  type WorkPromptCaptureConfig,
  workPromptCaptureConfigSchema,
} from "./work_prompt_policy.js";

// ---------------------------------------------------------------------------
// Schema (specs/agentfile.md §4)
// ---------------------------------------------------------------------------

const toolNameSchema = z.enum(["claude-code", "codex", "cursor"]);

const adapterOverrideSchema = z
  .object({
    "claude-code": z.boolean().optional(),
    codex: z.boolean().optional(),
    cursor: z.boolean().optional(),
  })
  .strict();

const fragmentEntrySchema = z
  .object({
    id: z.string().min(1),
    version: z.number().int().positive(),
    params: z.record(z.string(), z.unknown()).optional(),
    adapters: adapterOverrideSchema.optional(),
    pinned: z.boolean().optional(),
  })
  .strict();

const scopeOverrideSchema = z
  .object({
    tools: z.array(toolNameSchema).optional(),
    // Add these fragment entries to the inherited list.
    fragments_add: z.array(fragmentEntrySchema).optional(),
    // Drop these fragment ids from the inherited list (for trimming
    // a child scope down from its parent).
    fragments_remove: z.array(z.string()).optional(),
  })
  .strict();

const scopeSchema = z
  .object({
    path: z.string(),
    extends: z.string().optional(),
    overrides: scopeOverrideSchema.optional(),
  })
  .strict();

const fragmentSchema = z
  .object({
    id: z.string().min(1),
    version: z.number().int().positive(),
    params: z.record(z.string(), z.unknown()).optional(),
    adapters: adapterOverrideSchema.optional(),
    pinned: z.boolean().optional(),
  })
  .strict();

const declinedSchema = z
  .object({
    id: z.string().min(1),
    reason: z.string().optional(),
    declined_at: z.string().optional(),
  })
  .strict();

export const AGENTFILE_SETTING_DEFAULTS = {
  ontology_file: "system_graph.yaml",
  agents_md_path: "AGENTS.md",
  claude_md_path: "CLAUDE.md",
  commit_on_apply: false,
  backup_retention: 10,
  max_warm_handoff_archives: 5,
  max_cold_handoff_age_days: 90,
  max_handoff_bytes: 512 * 1024,
} as const;

const settingsShape = {
  ontology_file: z.string().default(AGENTFILE_SETTING_DEFAULTS.ontology_file),
  agents_md_path: z.string().default(AGENTFILE_SETTING_DEFAULTS.agents_md_path),
  claude_md_path: z.string().default(AGENTFILE_SETTING_DEFAULTS.claude_md_path),
  commit_on_apply: z.boolean().default(AGENTFILE_SETTING_DEFAULTS.commit_on_apply),
  backup_retention: z.number().int().nonnegative().default(
    AGENTFILE_SETTING_DEFAULTS.backup_retention,
  ),
  max_warm_handoff_archives: z.number().int().nonnegative().default(
    AGENTFILE_SETTING_DEFAULTS.max_warm_handoff_archives,
  ),
  max_cold_handoff_age_days: z.number().int().nonnegative().default(
    AGENTFILE_SETTING_DEFAULTS.max_cold_handoff_age_days,
  ),
  max_handoff_bytes: z.number().int().positive().default(
    AGENTFILE_SETTING_DEFAULTS.max_handoff_bytes,
  ),
} as const;

const settingsV1Schema = z
  .object({
    ...settingsShape,
  })
  .strict();

const settingsV2Schema = z
  .object({
    ...settingsShape,
    work_policy: workPolicyConfigSchema.optional(),
    checkpoint: checkpointConfigSchema.optional(),
    work_prompt_capture: workPromptCaptureConfigSchema.optional(),
  })
  .strict();

const regionOverrideSchema = z
  .object({
    file: z.string(),
    region_id: z.string(),
    locked: z.boolean().optional(),
    reason: z.string().optional(),
  })
  .strict();

const fileOverrideSchema = z
  .object({
    path: z.string(),
    locked: z.boolean().optional(),
  })
  .strict();

const overridesSchema = z
  .object({
    regions: z.array(regionOverrideSchema).optional(),
    files: z.array(fileOverrideSchema).optional(),
  })
  .strict()
  .optional();

const projectSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    scopes: z.array(scopeSchema).optional(),
  })
  .strict();

const agentfileShape = {
  project: projectSchema,
  tools: z.array(toolNameSchema).min(1),
  fragments: z.array(fragmentSchema),
  declined: z.array(declinedSchema).optional(),
  overrides: overridesSchema,
} as const;

export const agentfileV1Schema = z
  .object({
    version: z.literal(1),
    ...agentfileShape,
    settings: settingsV1Schema.optional(),
  })
  .strict();

export const agentfileV2Schema = z
  .object({
    version: z.literal(2),
    ...agentfileShape,
    settings: settingsV2Schema.optional(),
  })
  .strict();

export const agentfileSchema = z.discriminatedUnion("version", [
  agentfileV1Schema,
  agentfileV2Schema,
]);

export type AgentfileV1 = z.infer<typeof agentfileV1Schema>;
export type AgentfileV2 = z.infer<typeof agentfileV2Schema>;
export type Agentfile = z.infer<typeof agentfileSchema>;
export type { WorkPolicyConfig, WorkPromptCaptureConfig };
export type ToolName = z.infer<typeof toolNameSchema>;
export type Fragment = z.infer<typeof fragmentSchema>;

export function fragmentAdapterEnabled(
  fragment: Pick<Fragment, "adapters">,
  tool: ToolName,
): boolean {
  return fragment.adapters?.[tool] !== false;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class AgentfileParseError extends Error {
  constructor(
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "AgentfileParseError";
  }
}

// ---------------------------------------------------------------------------
// Semantic checks (specs/agentfile.md §5)
// ---------------------------------------------------------------------------

function semanticErrors(af: Agentfile): string[] {
  const errors: string[] = [];

  const fragIds = new Set<string>();
  for (const f of af.fragments) {
    if (fragIds.has(f.id)) errors.push(`duplicate fragments[].id: ${f.id}`);
    fragIds.add(f.id);
  }

  const declinedIds = new Set<string>();
  for (const d of af.declined ?? []) {
    if (declinedIds.has(d.id)) errors.push(`duplicate declined[].id: ${d.id}`);
    declinedIds.add(d.id);
  }

  // Scope validation (v0.2+): multi-scope monorepo layout is allowed.
  const scopes = af.project.scopes;
  if (scopes && scopes.length > 0) {
    const seenPaths = new Set<string>();
    const knownPaths = new Set(scopes.map((s) => s.path));
    for (const s of scopes) {
      if (seenPaths.has(s.path)) {
        errors.push(`project.scopes: duplicate path '${s.path}'`);
      }
      seenPaths.add(s.path);
      if (s.extends !== undefined && !knownPaths.has(s.extends)) {
        errors.push(
          `project.scopes: scope '${s.path}' extends unknown scope '${s.extends}'`,
        );
      }
      if (s.extends === s.path) {
        errors.push(`project.scopes: scope '${s.path}' cannot extend itself`);
      }
    }
  }

  errors.push(...agentDocSettingsErrors(af.settings ?? {}));

  return errors;
}

// ---------------------------------------------------------------------------
// Parse / Stringify
// ---------------------------------------------------------------------------

function parseAgentfileWithSchema<T extends Agentfile>(
  input: string,
  schema: z.ZodType<T>,
): T {
  let raw: unknown;
  try {
    raw = parseYaml(input);
  } catch (e) {
    throw new AgentfileParseError(
      `YAML parse error: ${(e as Error).message}`,
    );
  }

  const result = schema.safeParse(raw);
  if (!result.success) {
    const lines = result.error.issues.map(
      (i) => `  ${i.path.join(".") || "<root>"}: ${i.message}`,
    );
    throw new AgentfileParseError(
      `Agentfile validation failed:\n${lines.join("\n")}`,
      result.error.issues,
    );
  }

  const sem = semanticErrors(result.data);
  if (sem.length > 0) {
    throw new AgentfileParseError(
      `Agentfile semantic errors:\n${sem.map((e) => `  ${e}`).join("\n")}`,
    );
  }

  return result.data;
}

export function parseAgentfile(input: string): Agentfile {
  return parseAgentfileWithSchema(input, agentfileSchema);
}

export function parseAgentfileV1(input: string): AgentfileV1 {
  return parseAgentfileWithSchema(input, agentfileV1Schema);
}

export function parseAgentfileV2(input: string): AgentfileV2 {
  return parseAgentfileWithSchema(input, agentfileV2Schema);
}

export function stringifyAgentfile(af: Agentfile): string {
  return stringifyYaml(af, { indent: 2, lineWidth: 100 });
}

// ---------------------------------------------------------------------------
// Discovery (specs/agentfile.md §1)
// ---------------------------------------------------------------------------

export const DISCOVERY_ORDER = [
  "Agentfile",
  "agentfile.yaml",
  "agentfile.yml",
  ".anamnesis/agentfile.yaml",
] as const;

export function findAgentfile(projectRoot: string): string | null {
  const found = DISCOVERY_ORDER.map((name) => path.join(projectRoot, name))
    .filter((p) => fs.existsSync(p));

  if (found.length === 0) return null;
  if (found.length > 1) {
    throw new AgentfileParseError(
      `Multiple Agentfile variants found. Only one is allowed:\n${found.map((p) => `  - ${p}`).join("\n")}`,
    );
  }
  return found[0] ?? null;
}

export function readAgentfile(projectRoot: string): Agentfile {
  const filepath = findAgentfile(projectRoot);
  if (!filepath) {
    throw new AgentfileParseError(
      `No Agentfile found in ${projectRoot}. Expected one of: ${DISCOVERY_ORDER.join(", ")}`,
    );
  }
  const content = fs.readFileSync(filepath, "utf8");
  return parseAgentfile(content);
}

function preservedAgentfileText(
  filepath: string,
  af: Agentfile,
): { text: string | undefined; unchanged: boolean } {
  if (!fs.existsSync(filepath)) return { text: undefined, unchanged: false };
  const existing = fs.readFileSync(filepath, "utf8");
  let previous: Agentfile;
  let expected: Agentfile;
  try {
    previous = parseAgentfile(existing);
    expected = parseAgentfile(stringifyAgentfile(af));
  } catch {
    return { text: undefined, unchanged: false };
  }
  if (isDeepStrictEqual(previous, expected)) {
    return { text: existing, unchanged: true };
  }
  const text = rewriteAgentfileText({
    text: existing,
    previous,
    next: expected,
    parse: parseAgentfile,
  });
  return { text, unchanged: text === existing };
}

export function writeAgentfile(
  projectRoot: string,
  af: Agentfile,
  filename?: string,
): string {
  const filepath =
    filename === undefined
      ? (findAgentfile(projectRoot) ?? path.join(projectRoot, "Agentfile"))
      : path.join(projectRoot, filename);
  const preserved = preservedAgentfileText(filepath, af);
  if (preserved.unchanged) return filepath;
  fs.mkdirSync(path.dirname(filepath), { recursive: true });
  fs.writeFileSync(
    filepath,
    preserved.text ?? stringifyAgentfile(af),
    "utf8",
  );
  return filepath;
}
