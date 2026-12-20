import type { RenderAction } from "../../core/render.js";

/** Keep concise commands inline; disclose longer procedures on demand. */
export function compactInstructionDelivery(
	actions: RenderAction[],
): RenderAction[] {
	return actions.flatMap((action): RenderAction[] => {
		if (
			action.kind !== "region" ||
			!/^codex-(hook|skill|cmd)-/.test(action.regionId)
		)
			return [action];
		// A small command costs less inline than another file read on invocation.
		if (
			action.regionId.startsWith("codex-cmd-") &&
			Buffer.byteLength(action.content, "utf8") <= 2048
		)
			return [action];
		const source = `.anamnesis/codex-instructions/file-${encodeURIComponent(action.file)}/${encodeURIComponent(action.regionId)}.md`;
		const lines = action.content.split("\n");
		const routing = lines
			.filter(
				(line) =>
					line.startsWith("When the user ") ||
					line.startsWith("**When:**") ||
					line.startsWith("**Codex") ||
					line.startsWith("**Declared side effects:**") ||
					(line.startsWith("**Intent:**") &&
						line !==
							"**Intent:** the script below documents what should happen at this trigger point. Codex agents should manually invoke or replicate the behavior when the corresponding situation arises (e.g., after editing a file matching the event)."),
			)
			.map((line) =>
				line
					.replace(
						" (Claude Code event; Codex uses native support where available, otherwise fallback instructions).",
						"",
					)
					.replace(
						"when executable adapter writes are allowed, anamnesis installs a JSON wrapper under `.anamnesis/codex-native-hooks/` and registers ",
						"if enabled, ",
					)
					.replace(
						"when executable adapter writes are allowed, anamnesis installs `.anamnesis/codex-native-hooks/session-start.mjs` and registers it",
						"if enabled, `.anamnesis/codex-native-hooks/session-start.mjs`",
					)
					.replace(" This region remains the manual fallback.", "")
					.replace(
						"follow the steps below. (CC users get this as a native slash command; Codex agents follow it from this region.)",
						"read the procedure.",
					)
					.replace(
						"follow the steps below. Codex should load the native project skill from ",
						"prefer ",
					)
					.replace(
						" when available; this region is the compatibility fallback.",
						" if available.",
					)
					.replace("follow the steps below", "read the procedure")
					.replace("the script below", "the referenced procedure"),
			);
		return [
			{
				...action,
				content: [
					lines[0],
					"",
					...routing,
					"",
					`Project-root manual: \`${source}\`.`,
					action.regionId.startsWith("codex-hook-")
						? "Inspect on request. Otherwise read only at its declared trigger if this handler lacks native support. Check per handler, not per event. Silent native success is possible. Never replay or preload."
						: action.regionId.startsWith("codex-skill-")
							? "Read on match or missing relevant context, not routine startup. Follow continuation rules."
							: "Read only on invocation. Follow standalone or auxiliary continuation rules.",
				].join("\n"),
			},
			{
				kind: "file",
				path: source,
				fragmentId: action.fragmentId,
				fragmentVersion: action.fragmentVersion,
				sideEffects: action.sideEffects,
				content: action.content,
			},
		];
	});
}
