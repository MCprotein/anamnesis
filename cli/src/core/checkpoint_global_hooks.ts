export const GLOBAL_CHECKPOINT_SCRIPT = "anamnesis-checkpoint.mjs";

export const GlobalCheckpointEvent = {
	PostToolBatch: "PostToolBatch",
	Stop: "Stop",
} as const;
export type GlobalCheckpointEvent =
	(typeof GlobalCheckpointEvent)[keyof typeof GlobalCheckpointEvent];

export const GLOBAL_CHECKPOINT_EVENT_ARGS: Readonly<
	Record<GlobalCheckpointEvent, string>
> = {
	[GlobalCheckpointEvent.PostToolBatch]: "post-tool-batch",
	[GlobalCheckpointEvent.Stop]: "stop",
};

const MANAGED_COMMAND = new RegExp(
	`[\\\\/]hooks[\\\\/]${GLOBAL_CHECKPOINT_SCRIPT.replace(".", "\\.")}['"]?(\\s|$)`,
	"u",
);

interface HookCommand {
	type?: unknown;
	command?: unknown;
	[key: string]: unknown;
}

interface MatcherGroup {
	matcher?: unknown;
	hooks?: unknown;
	[key: string]: unknown;
}

export function globalCheckpointCommand(
	scriptPath: string,
	event: GlobalCheckpointEvent,
): string {
	return `${shellQuote(scriptPath)} ${GLOBAL_CHECKPOINT_EVENT_ARGS[event]}`;
}

export function isManagedCheckpointCommand(command: unknown): boolean {
	return typeof command === "string" && MANAGED_COMMAND.test(command);
}

function hooksObject(
	settings: Record<string, unknown>,
): Record<string, unknown> | null {
	const hooks = settings.hooks;
	return hooks && typeof hooks === "object" && !Array.isArray(hooks)
		? (hooks as Record<string, unknown>)
		: null;
}

function groupHooks(group: unknown): HookCommand[] | null {
	if (!group || typeof group !== "object") return null;
	const hooks = (group as MatcherGroup).hooks;
	return Array.isArray(hooks) ? (hooks as HookCommand[]) : null;
}

export function managedCheckpointCommands(
	settings: Record<string, unknown>,
): Array<{ event: string; command: string }> {
	const hooks = hooksObject(settings);
	if (!hooks) return [];
	return Object.entries(hooks).flatMap(([event, groups]) =>
		Array.isArray(groups)
			? groups.flatMap((group) =>
					(groupHooks(group) ?? [])
						.filter((hook) => isManagedCheckpointCommand(hook.command))
						.map((hook) => ({ event, command: String(hook.command) })),
				)
			: [],
	);
}

export function removeCheckpointHooks(
	settings: Record<string, unknown>,
): Record<string, unknown> {
	const hooks = hooksObject(settings);
	if (!hooks || managedCheckpointCommands(settings).length === 0) {
		return settings;
	}
	const nextHooks: Record<string, unknown> = {};
	for (const [event, groups] of Object.entries(hooks)) {
		if (!Array.isArray(groups)) {
			nextHooks[event] = groups;
			continue;
		}
		const nextGroups = groups.flatMap((group): unknown[] => {
			const list = groupHooks(group);
			if (
				!list ||
				!list.some((hook) => isManagedCheckpointCommand(hook.command))
			)
				return [group];
			const kept = list.filter(
				(hook) => !isManagedCheckpointCommand(hook.command),
			);
			return kept.length > 0
				? [{ ...(group as MatcherGroup), hooks: kept }]
				: [];
		});
		if (nextGroups.length > 0 || groups.length === 0) {
			nextHooks[event] = nextGroups;
		}
	}
	const next: Record<string, unknown> = { ...settings };
	if (Object.keys(nextHooks).length > 0 || Object.keys(hooks).length === 0) {
		next.hooks = nextHooks;
	} else {
		delete next.hooks;
	}
	return next;
}

export function checkpointHooksShapeError(
	settings: Record<string, unknown>,
): string | null {
	if (settings.hooks === undefined) return null;
	const hooks = hooksObject(settings);
	if (!hooks) return "the hooks key is not a JSON object";
	const bad = Object.values(GlobalCheckpointEvent).find(
		(event) => hooks[event] !== undefined && !Array.isArray(hooks[event]),
	);
	return bad ? `hooks.${bad} is not a JSON array` : null;
}

export function installCheckpointHooks(
	settings: Record<string, unknown>,
	scriptPath: string,
): Record<string, unknown> {
	const desired = Object.values(GlobalCheckpointEvent).map((event) => ({
		event,
		command: globalCheckpointCommand(scriptPath, event),
	}));
	const present = managedCheckpointCommands(settings);
	const exact =
		present.length === desired.length &&
		desired.every((want) =>
			present.some(
				(have) => have.event === want.event && have.command === want.command,
			),
		);
	if (exact) return settings;
	const base = removeCheckpointHooks(settings);
	const hooks: Record<string, unknown> = { ...(hooksObject(base) ?? {}) };
	for (const want of desired) {
		const groups = Array.isArray(hooks[want.event])
			? [...(hooks[want.event] as unknown[])]
			: [];
		groups.push({ hooks: [{ type: "command", command: want.command }] });
		hooks[want.event] = groups;
	}
	return { ...base, hooks };
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'"'"'`)}'`;
}
