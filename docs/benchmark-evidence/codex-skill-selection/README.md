# Codex skill selection without descriptions

**Result: `gpt-6.3-astra` picked the right procedure in 15 of 15 runs with and
without a description of when to use each skill.** The longer instruction was
not shipped, because it adds text to every session and showed no benefit.

- Date: 2026-12-22 KST
- Model: `gpt-6.3-astra`, reasoning effort `low`, Codex CLI 0.179.0
- Source: 1.39.0 (`979d79b`), base fragment 38

## Question

Codex 0.179.0 puts only the name and path of a project skill in the first
context. `codex debug prompt-input` showed no description for the four anamnesis
skills. Does the model need a line that says when each skill fits?

## Method

1. Copy `AGENTS.md`, `.codex/skills` and the Codex manuals to a temporary folder.
2. Make a second copy with the [added line](#added-line) that lists a use case for
   each skill. The second copy also had small edits in two skill files
   (`load-context`, `ontology-enrich`), but the prompt did not allow file reads.
3. Describe a situation without the skill name and ask for one procedure name.
   Do not allow commands or file reads.
4. Run five situations three times for each copy, 30 calls in total.

| Expected answer | Before | After |
| --- | ---: | ---: |
| `ontology-enrich` | 3/3 | 3/3 |
| `doc-freshness-review` | 3/3 | 3/3 |
| `anamnesis-init` | 3/3 | 3/3 |
| `load-context` | 3/3 | 3/3 |
| none (simple rename) | 3/3 | 3/3 |

[Answers](results.json) · [Script](run.py)

### Added line

It followed the `Skills:` rule in `base/content/agents.snippet.md`:

```text
Matches: load-context = orientation request or lost project context; ontology-enrich = after a fresh ontology bootstrap or a change in project intent; anamnesis-init = installing or initializing anamnesis; doc-freshness-review = semantic doc review after moves, deletes, architecture changes, or `anamnesis context diagnose` warnings.
```

## Limits

- The prompt asks for a procedure name. It does not show whether the model starts
  a skill by itself during a longer task.
- Three runs per cell can miss a small difference.
- Tokens and time were not recorded.
- The run does not cover other models or reasoning efforts.

## Next decision

Keep the current text. Measure again if a real task shows that Codex misses a
skill.
