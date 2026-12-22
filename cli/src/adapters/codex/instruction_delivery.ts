import type { RenderAction } from "../../core/render.js";

function codexOnly(text: string): string {
	return /<!--|-->/.test(text)
		? text
		: `<!-- Active Codex instruction\n${text}\n-->`;
}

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
			return [{ ...action, content: codexOnly(action.content) }];
		const source = `.anamnesis/codex-instructions/file-${encodeURIComponent(action.file)}/${encodeURIComponent(action.regionId)}.md`;
		const lines = action.content.split("\n");
		// Only the generated header carries routing. Procedure bodies may also contain "When" lines.
		const routing = lines
			.slice(1, action.regionId.startsWith("codex-hook-") ? 9 : 5)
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
						".",
					)
					.replace(
						"when executable adapter writes are allowed, anamnesis installs a JSON wrapper under `.anamnesis/codex-native-hooks/` and registers ",
						"if enabled, ",
					)
					.replace(
						"when executable adapter writes are allowed, anamnesis installs `.anamnesis/codex-native-hooks/session-start.mjs` and registers it",
						"if enabled, `.anamnesis/codex-native-hooks/session-start.mjs`",
					)
					.replace("**When:**", "When")
					.replace(
						"**Codex fallback:** eligible for best-effort Git `pre-commit` installation under `.anamnesis/codex-hooks/` when executable adapter writes are allowed and no user-owned hook blocks it.",
						"Git `pre-commit` if installed (best effort), otherwise follow manual.",
					)
					.replace(" This region remains the manual fallback.", "")
					.replace(
						"follow the steps below. (CC users get this as a native slash command; Codex agents follow it from this region.)",
						"follow manual.",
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
				content: codexOnly(
					`${lines[0]}\n${[...routing, `Project-root manual: \`${source}\`.`].join(" ")}`,
				),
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
