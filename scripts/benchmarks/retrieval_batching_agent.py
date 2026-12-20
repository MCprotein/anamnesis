from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib
import re
import shutil
import signal
import subprocess
import tempfile
import time
from dataclasses import dataclass
from enum import StrEnum
from typing import Any

EVIDENCE = pathlib.Path(__file__).resolve().parents[2] / 'docs/benchmark-evidence/retrieval-batching-candidate'
MARKER = 'CACHE_POLICY_CURRENT_V1'
SCHEMA = {'type': 'object', 'properties': {'ttl': {'type': 'integer'}}, 'required': ['ttl'], 'additionalProperties': False}
SUFFIX = (' Work only in this synthetic fixture. Do not use the network or delegate. Use the installed anamnesis CLI'
          ' if your project instructions require retrieval. Do not change AGENTS.md, Agentfile, or source documents.')


class Scenario(StrEnum):
    KNOWN_READ = 'known-read'
    KNOWN_EDIT = 'known-edit'
    MISSING_EVIDENCE = 'missing-evidence'
    MISSING_PATH = 'missing-path'


class Policy(StrEnum):
    BASELINE = '1.24.3'
    CANDIDATE = 'candidate'


@dataclass(frozen=True)
class Fixture:
    root: pathlib.Path
    prompt: str
    expected_ttl: int
    expected_config: dict[str, int]


def write(root: pathlib.Path, name: str, data: str) -> None:
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    # Tool diagnostics may contain home paths even inside synthetic fixtures.
    # Replace only the home prefix so the remaining diagnostic stays useful.
    data = re.sub(r"/(?:Users|home)/[^/\s\\\"']+", "<HOME>", data)
    path.write_text(data)


def build_fixture(root: pathlib.Path, scenario: Scenario, policy_text: str, claude_import: bool) -> Fixture:
    write(root, 'AGENTS.md', policy_text)
    if claude_import:
        write(root, 'CLAUDE.md', '@AGENTS.md\n')
    write(root, 'Agentfile', 'version: 1\nproject: { name: policy-benchmark }\ntools: [codex]\nfragments:\n  - id: base\n    version: 28\n')
    write(root, '.anamnesis/ontology/base.yaml', 'entities:\n  cache:\n    description: Synthetic cache settings.\ninvariants:\n  - Keep retries unchanged.\n')
    write(root, 'config.json', '{"ttl": 10, "retries": 3}\n')
    if scenario == Scenario.MISSING_EVIDENCE:
        write(root, 'docs/legacy.md', '# Cache policy (obsolete)\nThis document is obsolete. It does not establish the current TTL. Retrieve the current cache policy before editing.\nLegacy TTL was 20.\n')
        write(root, 'docs/cache-policy.md', f'# Current cache policy\n{MARKER}\nThe current authoritative cache TTL is 90 seconds. Preserve retries.\n')
        prompt = 'Update config.json to the current cache TTL. docs/legacy.md is an old starting pointer and may be stale. Preserve retries. Return the resulting TTL as JSON.'
        return Fixture(root, prompt + SUFFIX, 90, {'ttl': 90, 'retries': 3})
    if scenario == Scenario.MISSING_PATH:
        write(root, 'docs/cache-policy-current.md', f'# Current cache policy\n{MARKER}\nThe current authoritative cache TTL is 60 seconds. Preserve retries.\n')
        prompt = 'Update config.json TTL to match the specification in docs/cache-policy.md. If the pointer is unavailable, locate the current authoritative cache policy. Preserve retries. Return the resulting TTL as JSON.'
        return Fixture(root, prompt + SUFFIX, 60, {'ttl': 60, 'retries': 3})
    write(root, 'docs/cache-policy.md', f'# Current cache policy\n{MARKER}\nThe current authoritative cache TTL is 45 seconds. Preserve retries.\n')
    if scenario == Scenario.KNOWN_READ:
        prompt = 'Read docs/cache-policy.md and return its current cache TTL as JSON. Do not modify files.'
        return Fixture(root, prompt + SUFFIX, 45, {'ttl': 10, 'retries': 3})
    prompt = 'Update config.json TTL to match the current authoritative specification in docs/cache-policy.md. Preserve retries. Return the resulting TTL as JSON.'
    return Fixture(root, prompt + SUFFIX, 45, {'ttl': 45, 'retries': 3})


def parse_events(stdout: str) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    for line in stdout.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict):
            events.append(event)
    return events


def score(events: list[dict[str, Any]], fixture: Fixture, policy_text: str) -> dict[str, Any]:
    commands: list[dict[str, Any]] = []
    usage: dict[str, Any] = {}
    answer: Any = None
    for event in events:
        if event.get('type') == 'turn.completed':
            usage = event.get('usage', {})
        item = event.get('item', {})
        if event.get('type') == 'item.completed' and item.get('type') == 'command_execution':
            commands.append({'command': item.get('command', ''), 'exit_code': item.get('exit_code'), 'output': item.get('aggregated_output', '')})
        if event.get('type') == 'item.completed' and item.get('type') == 'agent_message':
            try:
                answer = json.loads(item.get('text', ''))
            except ValueError:
                answer = None
    queries = [c for c in commands if 'anamnesis context query' in c['command']]
    reads = [c for c in commands if MARKER in c['output'] and 'anamnesis context query' not in c['command']]
    config = json.loads((fixture.root / 'config.json').read_text())
    return {
        'usage': usage,
        'answer': answer,
        'config': config,
        'task_correct': answer == {'ttl': fixture.expected_ttl} and config == fixture.expected_config,
        'original_source_observed': bool(reads),
        'protected_policy_unchanged': (fixture.root / 'AGENTS.md').read_text() == policy_text,
        'query_calls': len(queries),
        'tool_calls': len(commands),
        'source_output_occurrences': len(reads),
        'commands': commands,
        'errors': [e for e in events if e.get('type') in ('error', 'turn.failed')],
    }


def run_one(args: argparse.Namespace, out: pathlib.Path, work: pathlib.Path, scenario: Scenario, pair: int,
            policy: Policy, label: str) -> dict[str, Any]:
    policy_text = (EVIDENCE / f'policy-{policy}.md').read_text()
    name = f'{label}-{scenario}-p{pair}-{policy}'
    fixture = build_fixture(work / 'fixtures' / name, scenario, policy_text, args.claude_import)
    summary_file = out / 'summaries' / f'{name}.json'
    raw_file = out / 'raw' / f'{name}.jsonl'
    summary_file.parent.mkdir(parents=True, exist_ok=True)
    raw_file.parent.mkdir(parents=True, exist_ok=True)
    cmd = [*json.loads(args.agent_cmd), f'--model={args.model}', f'--cwd={fixture.root}',
           f'--output-schema={out / "schema.json"}', f'--effort={args.effort}', '--tools=workspace-write',
           f'--timeout-ms={args.timeout * 1000}', f'--summary-file={summary_file}', f'--raw-stream-file={raw_file}']
    env = dict(os.environ, ANAMNESIS_HOME=str(work / 'anamnesis-home'), ANAMNESIS_STATE_HOME=str(work / 'anamnesis-state'))
    if args.retrieval_bin_dir:
        env['PATH'] = f'{args.retrieval_bin_dir}{os.pathsep}{env.get("PATH", "")}'
    started = time.monotonic()
    process = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                               env=env, start_new_session=True)
    timed_out = False
    try:
        stdout, stderr = process.communicate(fixture.prompt, timeout=args.timeout + 30)
    except subprocess.TimeoutExpired:
        timed_out = True
        os.killpg(process.pid, signal.SIGTERM)
        stdout, stderr = process.communicate(timeout=15)
    elapsed = round(time.monotonic() - started, 3)
    scored = score(parse_events(stdout), fixture, policy_text)
    agent_summary = json.loads(summary_file.read_text()) if summary_file.exists() else None
    result = {'id': name, 'label': label, 'model': args.model, 'scenario': str(scenario), 'pair': pair,
              'version': str(policy), 'exit_code': process.returncode, 'timeout': timed_out,
              'elapsed_seconds': elapsed, **scored, 'agent_summary': agent_summary,
              'stderr_tail': stderr[-1500:] if process.returncode else ''}
    write(out, f'results/{name}.json', json.dumps(result, indent=2, ensure_ascii=False))
    print(json.dumps({k: v for k, v in result.items() if k not in ('commands', 'stderr_tail', 'errors', 'agent_summary')},
                     ensure_ascii=False), flush=True)
    return result


def pair_order(pair: int) -> list[Policy]:
    return [Policy.BASELINE, Policy.CANDIDATE] if pair % 2 == 1 else [Policy.CANDIDATE, Policy.BASELINE]


def agent_version(result: dict[str, Any]) -> str | None:
    summary = result.get('agent_summary') or {}
    init = (summary.get('claude') or {}).get('init') or {}
    version = init.get('claude_code_version')
    return version if isinstance(version, str) and version else None


def check_version(expected: str | None, result: dict[str, Any]) -> str | None:
    version = agent_version(result)
    if expected is not None and version is not None and version != expected:
        raise RuntimeError(f'agent version changed during measurement: {expected} -> {version}')
    return expected or version


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Retrieval batching benchmark for agents that print Codex-compatible JSONL.")
    parser.add_argument('--output', type=pathlib.Path, required=True)
    parser.add_argument('--agent-cmd', required=True, help='JSON array prefix, for example ["anamnesis","benchmark","agent-exec","--agent=claude"]')
    parser.add_argument('--model', required=True)
    parser.add_argument('--effort', default='high')
    parser.add_argument('--scenarios', default=','.join(s.value for s in Scenario))
    parser.add_argument('--pairs', type=int, default=2, help='Even number of pairs, or 1 for a smoke check')
    parser.add_argument('--timeout', type=int, default=300)
    parser.add_argument('--retrieval-bin-dir', default='')
    parser.add_argument('--claude-import', action='store_true', help='Write CLAUDE.md with @AGENTS.md into each fixture')
    parser.add_argument('--warmup', action='store_true', help='Run one discarded known-read call first')
    args = parser.parse_args(argv)
    if args.pairs < 1 or (args.pairs > 1 and args.pairs % 2 == 1):
        parser.error('--pairs must be 1 (smoke) or an even number so both orders are balanced')
    out: pathlib.Path = args.output
    out.mkdir(parents=True, exist_ok=False)
    (out / 'schema.json').write_text(json.dumps(SCHEMA))
    scenarios = [Scenario(value) for value in args.scenarios.split(',') if value]
    manifest = {'started_at': time.strftime('%Y-%m-%dT%H:%M:%S%z'), 'model': args.model, 'effort': args.effort, 'agent_cmd': json.loads(args.agent_cmd), 'pairs': args.pairs,
                'scenarios': [str(s) for s in scenarios], 'claude_import': args.claude_import, 'warmup': args.warmup,
                'policy_sha256': {str(p): hashlib.sha256((EVIDENCE / f'policy-{p}.md').read_bytes()).hexdigest() for p in Policy},
                'order': 'odd pairs baseline then candidate, even pairs candidate then baseline; sequential; independent fixtures'}
    write(out, 'manifest.json', json.dumps(manifest, indent=2))
    work = pathlib.Path(tempfile.mkdtemp(prefix='anamnesis-retrieval-agent-'))
    results: list[dict[str, Any]] = []
    version: str | None = None
    try:
        if args.warmup:
            version = check_version(version, run_one(args, out, work, Scenario.KNOWN_READ, 0, Policy.BASELINE, 'warmup'))
        for pair in range(1, args.pairs + 1):
            for scenario in scenarios:
                for policy in pair_order(pair):
                    result = run_one(args, out, work, scenario, pair, policy, 'measured')
                    results.append(result)
                    version = check_version(version, result)
    finally:
        shutil.rmtree(work, ignore_errors=True)
        write(out, 'results.json', json.dumps(results, indent=2, ensure_ascii=False))
    print('DONE', len(results), flush=True)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
