import json
import math
import random
from itertools import product
from pathlib import Path
from statistics import mean, median

ROOT = Path(__file__).resolve().parent
MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']
BOOTSTRAP = 10000
SEED = 20261208
HAIKU_LONG_CONTEXT = 100_000
COLD_FIRST_READ_SHARE = 0.5


def pct(log_ratio):
    return round(100 * (math.exp(log_ratio) - 1), 2)


def exact_sign_flip(values):
    observed = abs(sum(values))
    hits = 0
    total = 0
    for signs in product((1, -1), repeat=len(values)):
        total += 1
        if abs(sum(s * v for s, v in zip(signs, values))) >= observed - 1e-12:
            hits += 1
    return hits / total


def stratified(strata, rng):
    flat = [v for values in strata.values() for v in values]
    observed = mean(flat)
    boots = []
    for _ in range(BOOTSTRAP):
        sample = [rng.choice(values) for values in strata.values() for _ in values]
        boots.append(mean(sample))
    boots.sort()
    flips = 0
    for _ in range(BOOTSTRAP):
        if abs(mean(v * rng.choice((1, -1)) for v in flat)) >= abs(observed) - 1e-12:
            flips += 1
    return {
        'pairs': len(flat),
        'mean_log_ratio': round(observed, 4),
        'change_pct': pct(observed),
        'ci95_pct': [pct(boots[int(0.025 * BOOTSTRAP)]), pct(boots[int(0.975 * BOOTSTRAP) - 1])],
        'sign_flip_p': round((flips + 1) / (BOOTSTRAP + 1), 4),
        'wins': sum(1 for v in flat if v < 0),
    }


def per_stratum(pairs, key):
    strata = {}
    for pair in pairs:
        a, b = pair['control'][key], pair['treatment'][key]
        if a <= 0 or b <= 0:
            raise SystemExit(f"non-positive {key} in {pair['scenario']} pair {pair['pair']}")
        strata.setdefault(pair['scenario'], []).append(math.log(b / a))
    return strata


def stratum_rows(pairs, strata_tokens, strata_cost):
    rows = {}
    for scenario, values in strata_tokens.items():
        subset = [p for p in pairs if p['scenario'] == scenario]
        cost_values = strata_cost.get(scenario, [0.0])
        rows[scenario] = {
            'pairs': len(values),
            'lower_pairs': sum(1 for v in values if v < 0),
            'total_geomean_change_pct': pct(mean(values)),
            'total_median_change_pct': pct(median(values)),
            'total_sign_flip_p': round(exact_sign_flip(values), 4),
            'cost_geomean_change_pct': pct(mean(cost_values)),
            'cost_median_change_pct': pct(median(cost_values)),
            'delta_total_median': median(p['treatment']['total'] - p['control']['total'] for p in subset),
            'num_turns_mean': {
                'control': round(mean(p['control']['turns'] for p in subset), 2),
                'treatment': round(mean(p['treatment']['turns'] for p in subset), 2),
            },
            'tool_calls_mean': {
                'control': round(mean(p['control']['tools'] for p in subset), 2),
                'treatment': round(mean(p['treatment']['tools'] for p in subset), 2),
            },
            'seconds_median_change_pct': pct(median(math.log(p['treatment']['seconds'] / p['control']['seconds'])
                                                    for p in subset if p['control']['seconds'] > 0 and p['treatment']['seconds'] > 0)),
        }
    return rows


def claude_metrics(summary, seconds):
    usage = (summary or {}).get('usage') or {}
    return {
        'total': usage.get('total_tokens', 0),
        'input': usage.get('input_tokens', 0),
        'cost': usage.get('cost_usd', 0.0),
        'cache_write': usage.get('cache_creation_input_tokens', 0),
        'cache_write_1h': usage.get('cache_creation_1h_input_tokens', 0),
        'cache_read': usage.get('cache_read_input_tokens', 0),
        'turns': (summary or {}).get('num_turns', 0),
        'tools': (summary or {}).get('tool_calls', 0),
        'seconds': seconds,
        'version': ((summary or {}).get('init') or {}).get('claude_code_version'),
        'service_tier': (summary or {}).get('service_tier'),
        'ok': bool((summary or {}).get('ok')),
    }


def merge(calls, seconds):
    out = {'total': 0, 'input': 0, 'cost': 0.0, 'cache_write': 0, 'cache_write_1h': 0, 'turns': 0, 'tools': 0,
           'seconds': seconds, 'versions': set(), 'max_call_input': 0, 'calls': len(calls), 'ok': all(c['ok'] for c in calls),
           'first_cache_read': calls[0]['cache_read'] if calls else 0}
    for call in calls:
        for key in ('total', 'input', 'cost', 'cache_write', 'cache_write_1h', 'turns', 'tools'):
            out[key] += call[key]
        out['max_call_input'] = max(out['max_call_input'], call['input'])
        if call['version']:
            out['versions'].add(call['version'])
    return out


def cold_flags(runs):
    reads = [r['first_cache_read'] for r in runs]
    limit = COLD_FIRST_READ_SHARE * median(reads) if reads else 0
    writes = [r['cache_write'] for r in runs]
    planned_limit = 2 * median(writes) if writes else 0
    return {'definition': f'cache read of the first claude -p call (sum over its API requests) below '
                          f'{COLD_FIRST_READ_SHARE} x the model median',
            'first_call_cache_read_min': min(reads), 'first_call_cache_read_limit': limit,
            'count': sum(1 for value in reads if value < limit), 'of': len(runs),
            'planned_rule': {'definition': 'run cache write above 2 x the model median run cache write',
                             'cache_write_limit': planned_limit,
                             'count': sum(1 for value in writes if value > planned_limit)}}


def summarize(pairs, extra):
    rng = random.Random(SEED)
    tokens = per_stratum(pairs, 'total')
    cost = per_stratum(pairs, 'cost')
    for pair in pairs:
        for arm in ('control', 'treatment'):
            pair[arm]['total_without_cache_write'] = pair[arm]['total'] - pair[arm]['cache_write']
    without_write = per_stratum(pairs, 'total_without_cache_write')
    runs = [p[c] for p in pairs for c in ('control', 'treatment')]
    versions = sorted({v for r in runs for v in r['versions']})
    return {
        **extra,
        'total': stratified(tokens, rng),
        'cost': stratified(cost, rng),
        'total_without_cache_write': stratified(without_write, rng),
        'scenarios': stratum_rows(pairs, tokens, cost),
        'mean_total_per_run': {c: round(mean(p[c]['total'] for p in pairs)) for c in ('control', 'treatment')},
        'mean_cost_per_run_usd': {c: round(mean(p[c]['cost'] for p in pairs), 5) for c in ('control', 'treatment')},
        'mean_seconds_per_run': {c: round(mean(p[c]['seconds'] for p in pairs), 2) for c in ('control', 'treatment')},
        'measured_cost_usd': round(sum(r['cost'] for r in runs), 4),
        'measured_tokens': sum(r['total'] for r in runs),
        'cold_runs': cold_flags(runs),
        'mean_arithmetic_total_change_pct': round(100 * (mean(p['treatment']['total'] for p in pairs)
                                                         / mean(p['control']['total'] for p in pairs) - 1), 2),
        'cache_write_all_1h': all(r['cache_write'] == r['cache_write_1h'] for r in runs),
        'claude_code_versions': versions,
        'max_call_input_tokens': max(r['max_call_input'] for r in runs),
        'failed_runs': sum(1 for r in runs if not r['ok']),
    }


def retrieval_pairs(model):
    data = json.loads((ROOT / 'retrieval' / model / 'results.json').read_text())
    by_key = {}
    for row in data:
        summary = (row.get('agent_summary') or {}).get('claude')
        metrics = merge([claude_metrics(summary, row['elapsed_seconds'])], row['elapsed_seconds'])
        metrics.update({'correct': row['task_correct'], 'source': row['original_source_observed'],
                        'query_calls': row['query_calls'], 'protected': row['protected_policy_unchanged']})
        arms = by_key.setdefault((row['scenario'], row['pair']), {})
        if row['version'] in arms:
            raise SystemExit(f"duplicate run {row['id']}")
        arms[row['version']] = metrics
    return [{'scenario': s, 'pair': p, 'control': v['1.24.3'], 'treatment': v['candidate']}
            for (s, p), v in sorted(by_key.items()) if '1.24.3' in v and 'candidate' in v]


def retrieval(model):
    pairs = retrieval_pairs(model)
    checks = {}
    for arm, label in (('control', '1.24.3'), ('treatment', 'candidate')):
        checks[label] = {
            'task_correct': sum(p[arm]['correct'] for p in pairs),
            'original_source_observed': sum(p[arm]['source'] for p in pairs),
            'protected_policy_unchanged': sum(p[arm]['protected'] for p in pairs),
            'query_calls': sum(p[arm]['query_calls'] for p in pairs),
            'runs': len(pairs),
        }
    return summarize(pairs, {'benchmark': 'retrieval-batching', 'model': model, 'control': '1.24.3 policy',
                             'treatment': 'base v29 candidate policy', 'checks': checks})


def work_pairs(model):
    data = json.loads((ROOT / 'work-agent-ab' / model / 'work-agent-ab.json').read_text())
    pairs = []
    for run in data['runs']:
        pair = {'scenario': run['scenario'], 'pair': run['iteration']}
        for condition, arm in (('disabled', 'control'), ('enabled', 'treatment')):
            entry = run[condition]
            calls = [claude_metrics(s, 0) for s in entry.get('agent_runs', [])]
            metrics = merge(calls, entry['elapsed_ms'] / 1000)
            metrics['codex_total'] = entry['tokens']['total_tokens']
            pair[arm] = metrics
        pairs.append(pair)
    return data, pairs


def work(model):
    data, pairs = work_pairs(model)
    mismatched = sum(1 for p in pairs for a in ('control', 'treatment') if p[a]['total'] != p[a]['codex_total'])
    return summarize(pairs, {'benchmark': 'work-agent-ab', 'model': model, 'control': 'Work disabled',
                             'treatment': 'Work enabled', 'strict': data.get('strict'), 'contract_ok': data.get('ok'),
                             'contract': data.get('contract'), 'summary': data.get('summary'),
                             'planned_invocations': data.get('planned_invocations'),
                             'actual_invocations': data.get('actual_invocations'),
                             'token_total_mismatches': mismatched})


def main():
    out = {'generated_from': 'recorded runs only', 'bootstrap': BOOTSTRAP, 'seed': SEED, 'results': []}
    for loader, folder in ((work, 'work-agent-ab'), (retrieval, 'retrieval')):
        for model in MODELS:
            if (ROOT / folder / model).exists():
                out['results'].append(loader(model))
    for row in out['results']:
        if row['model'] == 'claude-haiku-5-5':
            row['haiku_long_context_risk'] = row['max_call_input_tokens'] > HAIKU_LONG_CONTEXT
    (ROOT / 'summary.json').write_text(json.dumps(out, indent=2, ensure_ascii=False) + '\n')
    print(json.dumps([{k: r[k] for k in ('benchmark', 'model', 'total', 'cost', 'failed_runs')} for r in out['results']], indent=1))


if __name__ == '__main__':
    main()
