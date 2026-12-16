import * as fs from "node:fs";
import * as path from "node:path";
import {
  isPersonalPathMode,
  projectRenderSettings,
} from "./agent_doc_paths.js";

export const SYSTEM_GRAPH_PATH = {
  root: "system_graph.yaml",
  personal: ".anamnesis/system_graph.yaml",
} as const;

export const SYSTEM_GRAPH_PATHS: readonly string[] = [
  SYSTEM_GRAPH_PATH.personal,
  SYSTEM_GRAPH_PATH.root,
];

export function isSystemGraphPath(relPath: string): boolean {
  return SYSTEM_GRAPH_PATHS.includes(relPath);
}

export function systemGraphPathFor(ontologyFile: string | undefined): string {
  return ontologyFile === SYSTEM_GRAPH_PATH.personal
    ? SYSTEM_GRAPH_PATH.personal
    : SYSTEM_GRAPH_PATH.root;
}

export function systemGraphPath(projectRoot: string): string {
  return systemGraphPathFor(projectRenderSettings(projectRoot).ontology_file);
}

export function systemGraphReadOrder(preferred: string): string[] {
  return [preferred, ...SYSTEM_GRAPH_PATHS.filter((p) => p !== preferred)];
}

export function existingSystemGraphPath(
  projectRoot: string,
  preferred: string = systemGraphPath(projectRoot),
): string | undefined {
  return systemGraphReadOrder(preferred).find((relPath) =>
    isFile(path.join(projectRoot, relPath)),
  );
}

export function existingSystemGraphPaths(projectRoot: string): string[] {
  return SYSTEM_GRAPH_PATHS.filter((relPath) =>
    isFile(path.join(projectRoot, relPath)),
  );
}

export interface SystemGraphLocationProblem {
  target: string;
  message: string;
  repair: string;
}

export function systemGraphLocationProblems(
  projectRoot: string,
  settings: {
    ontology_file?: string;
    agents_md_path?: string;
    claude_md_path?: string;
  },
): SystemGraphLocationProblem[] {
  const problems: SystemGraphLocationProblem[] = [];
  const configured = settings.ontology_file ?? SYSTEM_GRAPH_PATH.root;
  const preferred = systemGraphPathFor(configured);
  if (!isSystemGraphPath(configured)) {
    problems.push({
      target: "Agentfile settings",
      message: `settings.ontology_file '${configured}' is not a supported location; anamnesis uses ${SYSTEM_GRAPH_PATH.root}`,
      repair: `Set settings.ontology_file to ${SYSTEM_GRAPH_PATH.root} or ${SYSTEM_GRAPH_PATH.personal}.`,
    });
  }
  if (
    isPersonalPathMode(settings) &&
    preferred === SYSTEM_GRAPH_PATH.root
  ) {
    problems.push({
      target: "Agentfile settings",
      message: `personal path mode is on, but settings.ontology_file keeps the system graph at the shared root (${SYSTEM_GRAPH_PATH.root})`,
      repair: `Set settings.ontology_file to ${SYSTEM_GRAPH_PATH.personal} and move ${SYSTEM_GRAPH_PATH.root} there if it exists.`,
    });
  }
  const existing = existingSystemGraphPaths(projectRoot);
  if (existing.length > 1) {
    problems.push({
      target: preferred,
      message: `both ${SYSTEM_GRAPH_PATH.personal} and ${SYSTEM_GRAPH_PATH.root} exist; anamnesis reads ${preferred}, and the session hooks read ${SYSTEM_GRAPH_PATH.personal}`,
      repair: `Merge the two files into ${preferred} and delete the other one.`,
    });
  } else if (existing.length === 1 && existing[0] !== preferred) {
    problems.push({
      target: existing[0]!,
      message: `the system graph is at ${existing[0]}, but settings.ontology_file points to ${preferred}`,
      repair: `Move ${existing[0]} to ${preferred}, or set settings.ontology_file to ${existing[0]}.`,
    });
  }
  return problems;
}

function isFile(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isFile();
  } catch {
    return false;
  }
}
