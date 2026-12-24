<!-- anamnesis:region id=anamnesis-claude-code-entrypoint fragment=anamnesis-claude-code@3 -->
## Claude Code entrypoint

@AGENTS.md

This project is managed by anamnesis. The import above loads `AGENTS.md`,
the canonical cross-agent project memory; this region adds the Claude
Code specifics.

### Claude Code context

- Work prompt capture is on in this project. When the UserPromptSubmit
  hook stages a prompt, the project records one Work outcome for it
  (same Work, new Work, retained boundary, or discard) before
  repository writes. The hook context lists the commands.

### Generation boundary

- CLI-generated: `AGENTS.md`, static ontology slices, and `.bootstrap.yaml` facts.
- Agent-required: `/ontology-enrich` for semantic `.enriched.yaml`
  notes and `/handoff-prepare` for task handoff state.
<!-- /anamnesis:region -->
