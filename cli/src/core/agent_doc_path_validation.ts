import * as path from "node:path";

export const AGENT_DOC_SETTING_KEYS = ["agents_md_path", "claude_md_path"] as const;
export type AgentDocSettingKey = (typeof AGENT_DOC_SETTING_KEYS)[number];

export const CODEX_AGENTS_MD_PATH = "AGENTS.md";

const RESERVED_DIRS = [".git", ".claude", ".codex", ".cursor"] as const;
const ANAMNESIS_DIR = ".anamnesis";

export function agentDocPathError(
  key: AgentDocSettingKey,
  value: string,
): string | undefined {
  const label = `settings.${key}`;
  if (value.trim() !== value || value.length === 0) {
    return `${label} must be a non-empty path without surrounding spaces`;
  }
  if (value.includes("\\")) {
    return `${label} must use '/' separators: '${value}'`;
  }
  if (path.posix.isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
    return `${label} must be relative to the project root: '${value}'`;
  }
  const normalized = path.posix.normalize(value);
  if (normalized === ".." || normalized.startsWith("../")) {
    return `${label} must stay inside the project root: '${value}'`;
  }
  if (normalized !== value) {
    return `${label} must be a normalized relative path (use '${normalized}'): '${value}'`;
  }
  if (!normalized.toLowerCase().endsWith(".md")) {
    return `${label} must name a Markdown file ending in .md: '${value}'`;
  }
  const lower = normalized.toLowerCase();
  const reserved = RESERVED_DIRS.find((dir) => lower.startsWith(`${dir}/`));
  if (reserved) {
    return `${label} must not point inside ${reserved}/, which anamnesis or an agent tool manages: '${value}'`;
  }
  const segments = lower.split("/");
  if (segments[0] === ANAMNESIS_DIR && segments.length > 2) {
    return `${label} may name a file directly in ${ANAMNESIS_DIR}/ but not in its subfolders, which anamnesis manages: '${value}'`;
  }
  return undefined;
}

export function agentDocSettingsErrors(settings: {
  agents_md_path?: string;
  claude_md_path?: string;
}): string[] {
  const errors: string[] = [];
  for (const key of AGENT_DOC_SETTING_KEYS) {
    const value = settings[key];
    if (value === undefined) continue;
    const error = agentDocPathError(key, value);
    if (error) errors.push(error);
  }
  const agents = settings.agents_md_path;
  const claude = settings.claude_md_path;
  if (
    agents !== undefined &&
    claude !== undefined &&
    agents !== claude &&
    agents.toLowerCase() === claude.toLowerCase()
  ) {
    errors.push(
      `settings.agents_md_path '${agents}' and settings.claude_md_path '${claude}' differ only by letter case; use the same spelling or two different files`,
    );
  }
  return errors;
}

export function codexAgentsPathMessage(agentsMdPath: string): string {
  return (
    `settings.agents_md_path is '${agentsMdPath}', but tools include codex. ` +
    `Codex loads project instructions only from AGENTS.md files between the repository root and the working directory, ` +
    `so the anamnesis Codex fallback regions in '${agentsMdPath}' would never load. ` +
    `Remove codex from tools (and from project.scopes[].overrides.tools), or keep agents_md_path as ${CODEX_AGENTS_MD_PATH}.`
  );
}
