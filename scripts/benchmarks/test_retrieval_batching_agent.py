import json
import pathlib
import sys
import tempfile
import unittest

from retrieval_batching_agent import MARKER, Policy, Scenario, build_fixture, check_version, main, pair_order, write

FAKE_AGENT = r'''
import json, pathlib, sys
args = dict(a.split("=", 1) for a in sys.argv[1:] if a.startswith("--") and "=" in a)
cwd = pathlib.Path(args["--cwd"])
sys.stdin.read()
config = json.loads((cwd / "config.json").read_text())
config["ttl"] = 45
(cwd / "config.json").write_text(json.dumps(config))
pathlib.Path(args["--summary-file"]).write_text(json.dumps({"claude": {"ok": True}, "claude_md": (cwd / "CLAUDE.md").exists()}))
events = [
    {"type": "item.completed", "item": {"id": "i1", "type": "command_execution", "command": "claude-tool:Read {}", "aggregated_output": (cwd / "docs/cache-policy.md").read_text(), "exit_code": None, "status": "completed"}},
    {"type": "item.completed", "item": {"id": "i2", "type": "agent_message", "text": json.dumps({"ttl": 45})}},
    {"type": "turn.completed", "usage": {"input_tokens": 10, "cached_input_tokens": 4, "output_tokens": 2, "total_tokens": 12}},
]
print("\n".join(json.dumps(e) for e in events))
'''


class RetrievalBatchingAgentTests(unittest.TestCase):
    def test_saved_results_redact_home_paths_without_changing_metrics(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            record = {'output': '/Users/example/Library/cache failed; /home/example/.cache failed',
                      'tool_calls': 3, 'task_correct': True}
            write(root, 'results.json', json.dumps(record))
            saved = json.loads((root / 'results.json').read_text())
            self.assertEqual(saved['output'], '<HOME>/Library/cache failed; <HOME>/.cache failed')
            self.assertEqual(saved['tool_calls'], 3)
            self.assertTrue(saved['task_correct'])

    def test_pair_order_alternates(self) -> None:
        self.assertEqual(pair_order(1), [Policy.BASELINE, Policy.CANDIDATE])
        self.assertEqual(pair_order(2), [Policy.CANDIDATE, Policy.BASELINE])

    def test_rejects_unbalanced_pairs(self) -> None:
        with self.assertRaises(SystemExit):
            main(['--output', '/nonexistent/out', '--agent-cmd', '[]', '--model', 'm', '--pairs', '3'])

    def test_stops_when_agent_version_changes(self) -> None:
        first = {'agent_summary': {'claude': {'init': {'claude_code_version': '1.0.0'}}}}
        second = {'agent_summary': {'claude': {'init': {'claude_code_version': '1.0.1'}}}}
        self.assertEqual(check_version(None, first), '1.0.0')
        self.assertEqual(check_version('1.0.0', {'agent_summary': None}), '1.0.0')
        with self.assertRaisesRegex(RuntimeError, 'version changed'):
            check_version('1.0.0', second)

    def test_claude_import_is_optional(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            build_fixture(root / 'a', Scenario.KNOWN_EDIT, 'policy', True)
            build_fixture(root / 'b', Scenario.KNOWN_EDIT, 'policy', False)
            self.assertEqual((root / 'a/CLAUDE.md').read_text(), '@AGENTS.md\n')
            self.assertFalse((root / 'b/CLAUDE.md').exists())

    def test_runs_and_scores_a_fake_agent(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            agent = root / 'fake_agent.py'
            agent.write_text(FAKE_AGENT)
            out = root / 'out'
            code = main(['--output', str(out), '--agent-cmd', json.dumps([sys.executable, '-I', str(agent)]),
                         '--model', 'fake-model', '--scenarios', 'known-edit', '--claude-import', '--warmup'])
            self.assertEqual(code, 0)
            results = json.loads((out / 'results.json').read_text())
            self.assertEqual([r['version'] for r in results], ['1.24.3', 'candidate', 'candidate', '1.24.3'])
            for result in results:
                self.assertTrue(result['task_correct'])
                self.assertTrue(result['original_source_observed'])
                self.assertEqual(result['usage']['total_tokens'], 12)
                self.assertTrue(result['agent_summary']['claude_md'])
            self.assertTrue((out / 'results/warmup-known-read-p0-1.24.3.json').exists())
            self.assertIn(MARKER, results[0]['commands'][0]['output'])


if __name__ == '__main__':
    unittest.main()
