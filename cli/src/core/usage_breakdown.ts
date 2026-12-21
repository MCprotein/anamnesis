import type { Cursor } from "./codex_usage.js";

export type Detail = {
	at: number;
	input: number;
	cached: number;
	output: number;
	compact?: boolean;
};
type Counters = {
	input_tokens?: number;
	cached_input_tokens?: number;
	output_tokens?: number;
	total_tokens?: number;
};
function valid(n: unknown): n is number {
	return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

// Keep offsets.json compatible with readers of the original [time, delta] pairs.
export function recordDetail(
	c: Cursor,
	at: number,
	delta: number,
	last?: Counters,
) {
	const compact = c.compactedAt;
	delete c.compactedAt;
	const {
		input_tokens: input,
		cached_input_tokens: cached,
		output_tokens: output,
	} = last ?? {};
	if (
		!valid(input) ||
		!valid(cached) ||
		!valid(output) ||
		cached > input ||
		input + output !== delta ||
		last?.total_tokens !== delta
	)
		return;
	(c.details ??= []).push({
		at,
		input,
		cached,
		output,
		compact:
			(compact !== undefined && at >= compact && at - compact <= 120000) ||
			undefined,
	});
}

function warm(d?: Detail) {
	return d && d.input > 0 && d.cached >= 0.8 * d.input;
}
function dip(rows: Detail[], i: number, now: number) {
	const prev = rows[i - 1],
		d = rows[i],
		next = rows[i + 1];
	return (
		d.input - d.cached >= 50000 &&
		d.cached <= d.input * 0.25 &&
		warm(prev) &&
		warm(next) &&
		next.at <= now &&
		prev.at <= d.at &&
		d.at <= next.at &&
		next.at - prev.at <= 90000 &&
		!next.compact &&
		[prev, next].every((x) => Math.abs(x.input - d.input) <= d.input * 0.2)
	);
}

export function breakdown(
	cursors: Iterable<Cursor>,
	now: number,
	minutes: number,
) {
	const span = minutes * 60000;
	let total = 0,
		prior = 0,
		known = 0,
		priorKnown = 0,
		cached = 0,
		priorCached = 0,
		output = 0,
		postCompact = 0,
		cacheDip = 0,
		unknownRole = false,
		subagent = 0;
	for (const c of cursors) {
		for (const [t, n] of c.events) {
			if (t > now || t <= now - 2 * span) continue;
			if (t > now - span) total += n;
			else prior += n;
		}
		const rows = c.details ?? [];
		for (const [i, d] of rows.entries()) {
			if (d.at > now || d.at <= now - 2 * span) continue;
			if (d.at <= now - span) {
				priorKnown += d.input + d.output;
				priorCached += d.cached;
				continue;
			}
			known += d.input + d.output;
			cached += d.cached;
			output += d.output;
			if (c.subagent === undefined) unknownRole = true;
			if (c.subagent) subagent += d.input - d.cached + d.output;
			if (d.compact) postCompact += d.input - d.cached;
			else if (dip(rows, i, now)) cacheDip += d.input - d.cached;
		}
	}
	if (known !== total) return;
	return {
		net: total - cached,
		output,
		subagent: unknownRole ? undefined : subagent,
		postCompact,
		cacheDip,
		previous: priorKnown === prior ? prior - priorCached : undefined,
	};
}
export type Breakdown = ReturnType<typeof breakdown>;
