import * as fs from "node:fs";
import * as path from "node:path";
import { type Manifest, removeRegion } from "./manifest.js";
import { findRegion, makeCloseAnchor } from "./regions.js";
import type { RenderAction } from "./render.js";

export const RelocatedRegionState = {
  StillPresent: "still-present",
  AlreadyRemoved: "already-removed",
} as const;
export type RelocatedRegionState =
  (typeof RelocatedRegionState)[keyof typeof RelocatedRegionState];

export interface RelocatedRegion {
  regionId: string;
  fragmentId: string;
  oldFile: string;
  newFiles: string[];
  state: RelocatedRegionState;
}

export function findRelocatedRegions(opts: {
  projectRoot: string;
  manifest: Manifest;
  actions: readonly RenderAction[];
  scopePaths?: readonly string[];
}): RelocatedRegion[] {
  const scopePaths = (opts.scopePaths ?? ["."]).map(normalizeScopePath);
  const planned = new Set<string>();
  const plannedFilesById = new Map<string, Set<string>>();
  for (const action of opts.actions) {
    if (action.kind !== "region") continue;
    planned.add(regionKey(action.file, action.regionId));
    const files = plannedFilesById.get(action.regionId) ?? new Set<string>();
    files.add(action.file);
    plannedFilesById.set(action.regionId, files);
  }

  const relocated: RelocatedRegion[] = [];
  for (const entry of opts.manifest.regions) {
    if (planned.has(regionKey(entry.file, entry.region_id))) continue;
    const oldScope = scopeOf(entry.file, scopePaths);
    if (!plausibleDocPath(entry.file, oldScope)) continue;
    const newFiles = [...(plannedFilesById.get(entry.region_id) ?? [])]
      .filter((file) => scopeOf(file, scopePaths) === oldScope)
      .sort();
    if (newFiles.length === 0) continue;
    relocated.push({
      regionId: entry.region_id,
      fragmentId: entry.fragment_id,
      oldFile: entry.file,
      newFiles,
      state: regionStillPresent(opts.projectRoot, entry.file, entry.region_id)
        ? RelocatedRegionState.StillPresent
        : RelocatedRegionState.AlreadyRemoved,
    });
  }
  return relocated.sort(
    (a, b) =>
      a.oldFile.localeCompare(b.oldFile) || a.regionId.localeCompare(b.regionId),
  );
}

export function forgetRemovedRelocatedRegions(
  manifest: Manifest,
  relocated: readonly RelocatedRegion[],
): Manifest {
  let next = manifest;
  for (const region of relocated) {
    if (region.state !== RelocatedRegionState.AlreadyRemoved) continue;
    next = removeRegion(next, region.oldFile, region.regionId);
  }
  return next;
}

export function relocatedRegionGuidance(region: RelocatedRegion): string {
  const target = region.newFiles.join(", ");
  const head = `${region.oldFile} [region:${region.regionId}] is no longer planned there; the same region is now planned in ${target}`;
  if (region.state === RelocatedRegionState.AlreadyRemoved) {
    return `${head}. The old block is gone, so apply drops its manifest entry`;
  }
  return (
    `${head}. anamnesis left the old block in place and did not change ${region.oldFile}. ` +
    `If no one else relies on it, delete the lines from '<!-- anamnesis:region id=${region.regionId} ' through the next '${makeCloseAnchor()}' in ${region.oldFile}, ` +
    `then run anamnesis apply again to drop the old manifest entry`
  );
}

function regionStillPresent(
  projectRoot: string,
  file: string,
  regionId: string,
): boolean {
  const absPath = path.join(projectRoot, file);
  let text: string;
  try {
    text = fs.readFileSync(absPath, "utf8");
  } catch {
    return false;
  }
  try {
    return findRegion(text, regionId) !== undefined;
  } catch {
    return text.includes(`anamnesis:region id=${regionId} `);
  }
}

function normalizeScopePath(scope: string): string {
  const normalized = path.posix.normalize(scope).replace(/\/+$/, "");
  return normalized === "" ? "." : normalized;
}

function plausibleDocPath(file: string, scope: string): boolean {
  const rest = scope === "." ? file : file.slice(scope.length + 1);
  const parts = rest.split("/");
  if (parts.length === 1) return true;
  // comment: a deeper old path may belong to a scope that was removed from the Agentfile, so it is not reported as moved.
  return parts.length === 2 && parts[0] === ".anamnesis";
}

function scopeOf(file: string, scopePaths: readonly string[]): string {
  let best = ".";
  for (const scope of scopePaths) {
    if (scope === "." || scope === "") continue;
    if (file.startsWith(`${scope}/`) && scope.length > best.length) best = scope;
  }
  return best;
}

function regionKey(file: string, regionId: string): string {
  return `${file}\u0000${regionId}`;
}
