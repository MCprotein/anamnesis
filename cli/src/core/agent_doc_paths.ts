import {
  AGENTFILE_SETTING_DEFAULTS,
  type Agentfile,
  readAgentfile,
} from "./agentfile.js";
import {
  agentDocSettingsErrors,
  CODEX_AGENTS_MD_PATH,
  codexAgentsPathMessage,
} from "./agent_doc_path_validation.js";
import type { AgentfileSettings } from "./render.js";

export function agentfileRenderSettings(
  agentfile: Agentfile | undefined,
): AgentfileSettings {
  const settings =
    agentfile && agentfileDocPathProblems(agentfile).length === 0
      ? agentfile.settings
      : undefined;
  return {
    ontology_file:
      agentfile?.settings?.ontology_file ??
      AGENTFILE_SETTING_DEFAULTS.ontology_file,
    agents_md_path:
      settings?.agents_md_path ?? AGENTFILE_SETTING_DEFAULTS.agents_md_path,
    claude_md_path:
      settings?.claude_md_path ?? AGENTFILE_SETTING_DEFAULTS.claude_md_path,
  };
}

export function isPersonalPathMode(
  settings: { agents_md_path?: string; claude_md_path?: string } | undefined,
): boolean {
  return (
    (settings?.agents_md_path ?? AGENTFILE_SETTING_DEFAULTS.agents_md_path) !==
      AGENTFILE_SETTING_DEFAULTS.agents_md_path ||
    (settings?.claude_md_path ?? AGENTFILE_SETTING_DEFAULTS.claude_md_path) !==
      AGENTFILE_SETTING_DEFAULTS.claude_md_path
  );
}

export function projectUsesPersonalPathMode(projectRoot: string): boolean {
  return isPersonalPathMode(projectRenderSettings(projectRoot));
}

export function agentfileDocPathProblems(agentfile: Agentfile): string[] {
  const settings = agentfile.settings;
  const problems = agentDocSettingsErrors(settings ?? {});
  const codex = codexAgentsPathError(
    agentfileTools(agentfile),
    settings?.agents_md_path ?? AGENTFILE_SETTING_DEFAULTS.agents_md_path,
  );
  if (codex) problems.push(codex);
  return problems;
}

export function projectRenderSettings(projectRoot: string): AgentfileSettings {
  try {
    return agentfileRenderSettings(readAgentfile(projectRoot));
  } catch {
    return agentfileRenderSettings(undefined);
  }
}

export function agentDocReadPaths(projectRoot: string): string[] {
  const settings = projectRenderSettings(projectRoot);
  return [
    ...new Set([
      AGENTFILE_SETTING_DEFAULTS.agents_md_path,
      AGENTFILE_SETTING_DEFAULTS.claude_md_path,
      settings.agents_md_path,
      settings.claude_md_path,
    ]),
  ];
}

export function codexAgentsPathError(
  tools: readonly string[],
  agentsMdPath: string,
): string | undefined {
  if (agentsMdPath === CODEX_AGENTS_MD_PATH) return undefined;
  if (!tools.includes("codex")) return undefined;
  return codexAgentsPathMessage(agentsMdPath);
}

export function agentfileTools(agentfile: Agentfile): string[] {
  const tools = new Set<string>(agentfile.tools);
  for (const scope of agentfile.project.scopes ?? []) {
    for (const tool of scope.overrides?.tools ?? []) tools.add(tool);
  }
  return [...tools];
}
