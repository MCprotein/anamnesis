/** Keep both limits equal to the Claude Code and Codex SessionStart hooks. */
export const MAX_DIGEST_LINES = 12;
export const MAX_DIGEST_LINE_CHARACTERS = 320;

const INVARIANT_PATTERN =
  /(must|never|always|invariant|rule|severity:\s*"?must|필수|금지|항상|절대)/i;

/** Select the invariant lines that the SessionStart hooks put in the digest. */
export function invariantDigest(
  sources: ReadonlyArray<{ path: string; text: string }>,
): string[] {
  const out: string[] = [];
  for (const source of sources) {
    for (const [index, line] of source.text.split(/\r?\n/).entries()) {
      if (!INVARIANT_PATTERN.test(line)) continue;
      const location = `${source.path}:${index + 1}`;
      out.push(`- ${source.path}: ${clipDigestLine(line.trimStart(), location)}`);
      if (out.length >= MAX_DIGEST_LINES) return out;
    }
  }
  return out;
}

function clipDigestLine(text: string, location: string): string {
  const characters = Array.from(text);
  if (characters.length <= MAX_DIGEST_LINE_CHARACTERS) return text;
  return `${characters.slice(0, MAX_DIGEST_LINE_CHARACTERS).join("")}… [truncated; full text: ${location}]`;
}
