### base hook: `inject-ontology.sh`

**When:** `SessionStart` (Claude Code event; Codex uses native support where available, otherwise fallback instructions).

**Codex native path:** when executable adapter writes are allowed, anamnesis installs `.anamnesis/codex-native-hooks/session-start.mjs` and registers it in `.codex/hooks.json`. This region remains the manual fallback.

**Declared side effects:** `read-only`.

**Intent:** the script below documents what should happen at this trigger point. Codex agents should manually invoke or replicate the behavior when the corresponding situation arises (e.g., after editing a file matching the event).

```bash
#!/bin/bash
# anamnesis SessionStart hook — inject ontology context for the agent.
#
# Compactly points to two sources, in order:
#   1. system_graph.yaml — user-managed top-level ontology, if present.
#   2. **/.anamnesis/ontology/*.yaml — anamnesis-managed slices, walked
#      recursively to support monorepo multi-scope layouts (root + sub-scopes).
#
# Set ANAMNESIS_SESSION_CONTEXT_MODE=full to emit full file bodies for
# compatibility/debugging.
#
# A subagent, and a main session after compaction, get only the source pointers
# and the invariant digest, without the fixed guidance text.
#
# Output goes to stdout; Claude Code captures SessionStart hook stdout and
# injects it into the conversation context.

set -euo pipefail

# comment: read files and paths as bytes. In other locales macOS awk, grep and tr can stop or find nothing at bytes that the locale does not accept, and sort order changes.
export LC_ALL=C

# comment: Claude Code sends one JSON object on stdin. JSON escapes quotes inside strings, so the pattern of a quoted key matches only a real key. Without a payload, or when stdin stays open, the hook prints the full text.
HOOK_INPUT=""
if [[ ! -t 0 ]]; then
  IFS= read -r -d '' -t 2 HOOK_INPUT 2>/dev/null || true
fi
SUBAGENT_PATTERN='"agent_id"[[:space:]]*:[[:space:]]*"[^"]'
COMPACT_PATTERN='"source"[[:space:]]*:[[:space:]]*"compact"'

PROJECT_ROOT="${CLAUDE_PROJECT_DIR:-$(pwd)}"
# comment: read the Agentfile ontology_file location first, like the CLI; personal path mode sets it to .anamnesis/system_graph.yaml.
PERSONAL_ONTOLOGY="$PROJECT_ROOT/.anamnesis/system_graph.yaml"
ROOT_ONTOLOGY="$PROJECT_ROOT/system_graph.yaml"
PREFERRED_ONTOLOGY="$ROOT_ONTOLOGY"
OTHER_ONTOLOGY="$PERSONAL_ONTOLOGY"
for agentfile in Agentfile agentfile.yaml agentfile.yml .anamnesis/agentfile.yaml; do
  [[ -f "$PROJECT_ROOT/$agentfile" ]] || continue
  if grep -Eq "^[[:space:]]*ontology_file[[:space:]]*:[[:space:]]*[\"']?\.anamnesis/system_graph\.yaml[\"']?[[:space:]]*(#.*)?$" "$PROJECT_ROOT/$agentfile" 2>/dev/null; then
    PREFERRED_ONTOLOGY="$PERSONAL_ONTOLOGY"
    OTHER_ONTOLOGY="$ROOT_ONTOLOGY"
  fi
  break
done
USER_ONTOLOGY="$PREFERRED_ONTOLOGY"
[[ -f "$USER_ONTOLOGY" ]] || USER_ONTOLOGY="$OTHER_ONTOLOGY"
SESSION_CONTEXT_MODE="${ANAMNESIS_SESSION_CONTEXT_MODE:-compact}"
GUIDANCE=1
if [[ "$SESSION_CONTEXT_MODE" != "full" ]] &&
  [[ "$HOOK_INPUT" =~ $SUBAGENT_PATTERN || "$HOOK_INPUT" =~ $COMPACT_PATTERN ]]; then
  GUIDANCE=0
fi

# comment: find starts at "." so that the name of the project folder, a symbolic link or a final slash cannot change the result. Each path then gets the PROJECT_ROOT prefix again.
find_in_project() {
  CDPATH='' cd -- "$PROJECT_ROOT/" 2>/dev/null || return 0
  find . "$@" 2>/dev/null
}

# comment: a linked worktree (for example .claude/worktrees/<name>) holds another checkout's ontology copy; a submodule gitdir has no commondir and stays included.
linked_worktree_roots=()
while IFS= read -r marker; do
  marker="$PROJECT_ROOT/${marker#./}"
  gitdir=$(sed -n 's/^gitdir:[[:space:]]*//p' "$marker" 2>/dev/null | head -n 1 | tr -d '\r' || true)
  gitdir="${gitdir%"${gitdir##*[![:space:]]}"}"
  gitdir="${gitdir%/}"
  case "$gitdir" in
    */worktrees/*) ;;
    *) continue ;;
  esac
  [[ "${gitdir##*/worktrees/}" != */* ]] || continue
  case "$gitdir" in
    /*) ;;
    *) gitdir="${marker%/.git}/$gitdir" ;;
  esac
  if [[ -f "$gitdir/commondir" ]]; then
    linked_worktree_roots+=("${marker%/.git}")
  fi
done < <(
  find_in_project -mindepth 2 \
    \( -type d \( -name node_modules -o -name .git -o -name dist -o -name build \
       -o -name .next -o -name .venv -o -name venv -o -name __pycache__ \) \) -prune -o \
    -name .git -type f -size -5k -print
)

in_linked_worktree() {
  local root=""
  (( ${#linked_worktree_roots[@]} > 0 )) || return 1
  for root in "${linked_worktree_roots[@]}"; do
    case "$1" in
      "$root"/*) return 0 ;;
    esac
  done
  return 1
}

# Walk all .anamnesis/ontology/*.yaml at any depth (multi-scope monorepo
# support), skipping common heavy directories. Byte order equals the order in
# session-start.mjs, so both hooks put the same rules in the digest.
ontology_files=()
while IFS= read -r f; do
  f="$PROJECT_ROOT/${f#./}"
  in_linked_worktree "$f" && continue
  ontology_files+=("$f")
done < <(
  find_in_project \
    \( -path '*/node_modules' -o -path '*/.git' -o -path '*/dist' \
       -o -path '*/build' -o -path '*/.next' -o -path '*/.venv' \
       -o -path '*/venv' -o -path '*/__pycache__' \) -prune -o \
    -path '*/.anamnesis/ontology/*.yaml' -type f -print | sort
)

if [[ -f "$USER_ONTOLOGY" || ${#ontology_files[@]} -gt 0 ]]; then
  if (( GUIDANCE )); then
    echo "=== anamnesis: ontology context ==="
    echo
    echo "프로젝트의 불변 관계(네임스페이스, 식별자, 경로 등)를 담는 온톨로지."
    echo "매니페스트나 로그를 뒤지기 전에 필요한 원본 파일을 직접 읽는다."
    echo
  else
    echo "=== anamnesis: ontology context (summary; the source files hold the exact rules) ==="
  fi
fi

file_stats() {
  local file="$1"
  local bytes=""
  local lines=""

  bytes=$(wc -c < "$file" | tr -d ' ')
  lines=$(wc -l < "$file" | tr -d ' ')
  printf '%s bytes, %s lines' "$bytes" "$lines"
}

source_pointer() {
  local file="$1"
  local label="${2:-}"
  local rel="${file#"$PROJECT_ROOT"/}"

  if [[ -n "$label" ]]; then
    printf -- "- %s (%s; %s)\n" "$rel" "$label" "$(file_stats "$file")"
  else
    printf -- "- %s (%s)\n" "$rel" "$(file_stats "$file")"
  fi
}

digest_count=0
emit_invariant_digest() {
  local file="$1"
  local rel="${file#"$PROJECT_ROOT"/}"
  local line=""

  while IFS= read -r line; do
    (( digest_count < 12 )) || return 0
    printf -- "- %s\n" "$line"
    digest_count=$((digest_count + 1))
  done < <(
    # tolower() keeps the match case-insensitive in every awk; IGNORECASE
    # works only in gawk, and macOS ships BSD awk.
    # A digest line keeps 320 characters. A longer line ends with a marker and
    # its file:line. With LC_ALL=C, length() counts bytes in most awks, so the
    # cut skips UTF-8 continuation bytes and never splits a character.
    DIGEST_REL="$rel" awk '
      function clip(text,    i, chars, size) {
        size = length(text)
        if (size <= limit) return text
        if (!byte_mode) return substr(text, 1, limit) marker()
        chars = 0
        for (i = 1; i <= size; i++) {
          if (index(continuation, substr(text, i, 1)) > 0) continue
          if (++chars > limit) return substr(text, 1, i - 1) marker()
        }
        return text
      }
      function marker() {
        return "… [truncated; full text: " rel ":" FNR "]"
      }
      BEGIN {
        rel = ENVIRON["DIGEST_REL"]
        limit = 320
        byte_mode = length("가") > 1
        if (byte_mode) for (b = 128; b < 192; b++) continuation = continuation sprintf("%c", b)
      }
      tolower($0) ~ /(must|never|always|invariant|rule|severity:[[:space:]]*"?must|필수|금지|항상|절대)/ {
        sub(/^[[:space:]]+/, "")
        sub(/\r$/, "")
        print rel ": " clip($0)
      }
    ' "$file"
  )
}

if [[ "$SESSION_CONTEXT_MODE" != "full" ]]; then
  if [[ -f "$USER_ONTOLOGY" || ${#ontology_files[@]} -gt 0 ]]; then
    if (( GUIDANCE )); then
      echo "Mode: compact (set ANAMNESIS_SESSION_CONTEXT_MODE=full for full file injection)"
      echo
    fi
    echo "Source pointers:"
    if [[ -f "$USER_ONTOLOGY" ]]; then
      source_pointer "$USER_ONTOLOGY" "user-managed top-level ontology"
    fi
    if (( ${#ontology_files[@]} > 0 )); then
      for f in ${ontology_files[@]+"${ontology_files[@]}"}; do
        source_pointer "$f" "managed ontology slice"
      done
    fi
    echo
    echo "Invariant digest:"
    if [[ -f "$USER_ONTOLOGY" ]]; then
      emit_invariant_digest "$USER_ONTOLOGY"
    fi
    if (( ${#ontology_files[@]} > 0 )); then
      for f in ${ontology_files[@]+"${ontology_files[@]}"}; do
        emit_invariant_digest "$f"
      done
    fi
    if (( digest_count == 0 )); then
      echo "- (none detected; use source pointers for exact project context)"
    fi
    if (( GUIDANCE )); then
      echo
      echo "The digest is a summary; the source files above hold the exact invariants, relationships, entities, paths, and operational rules."
    fi
  fi
  exit 0
fi

if [[ -f "$USER_ONTOLOGY" ]]; then
  echo "--- ${USER_ONTOLOGY#"$PROJECT_ROOT"/} (user-managed) ---"
  cat "$USER_ONTOLOGY"
  echo
fi

if (( ${#ontology_files[@]} > 0 )); then
  for f in ${ontology_files[@]+"${ontology_files[@]}"}; do
    rel="${f#"$PROJECT_ROOT"/}"
    echo "--- $rel ---"
    cat "$f"
    echo
  done
fi

exit 0
```