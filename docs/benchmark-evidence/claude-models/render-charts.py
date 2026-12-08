import json
import sys
from pathlib import Path

import matplotlib

matplotlib.use('Agg')
import matplotlib.pyplot as plt
from matplotlib.ticker import FuncFormatter

sys.path.insert(0, str(Path(__file__).resolve().parent))
import analyze

ROOT = Path(__file__).resolve().parent
SUMMARY = json.loads((ROOT / 'summary.json').read_text())
MODELS = analyze.MODELS
LABELS = {
    'claude-haiku-5-5': 'Haiku 5.5', 'claude-sonnet-5-5': 'Sonnet 5.5', 'claude-opus-5-5': 'Opus 5.5',
    'perfect-handoff': 'Perfect handoff', 'bounded-loss': 'Bounded loss', 'stale-conflict': 'Stale conflict',
    'multi-session-handoff': 'Multi-session', 'delegation-review': 'Delegation review',
    'requirement-scale-100': '100 requirements', 'known-read': 'Known-source read', 'known-edit': 'Known-source edit',
    'missing-evidence': 'Missing / stale evidence', 'missing-path': 'Missing-path recovery',
}
GOOD = '#0f766e'
BAD = '#b45309'
INK = '#172033'


def pair_changes(pairs, scenario):
    return [100 * (p['treatment']['total'] / p['control']['total'] - 1)
            for p in pairs if p['scenario'] == scenario and p['control']['total'] > 0]


def result_for(benchmark, model):
    return next(r for r in SUMMARY['results'] if r['benchmark'] == benchmark and r['model'] == model)


def render(benchmark, pairs_for, scenarios, xlim, title, subtitle, notes, filename):
    plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 10, 'svg.fonttype': 'none',
                         'svg.hashsalt': f'anamnesis-claude-{benchmark}'})
    fig, axes = plt.subplots(1, len(MODELS), figsize=(15, 7), sharey=True)
    fig.subplots_adjust(left=.15, right=.94, top=.74, bottom=.24, wspace=.28)
    rows = scenarios + ['pooled']
    for ax, model in zip(axes, MODELS):
        pairs = pairs_for(model)
        result = result_for(benchmark, model)
        for i, scenario in enumerate(scenarios):
            values = pair_changes(pairs, scenario)
            row = result['scenarios'][scenario]
            geo = row['total_geomean_change_pct']
            mid = row['total_median_change_pct']
            ax.barh(i, geo, height=.55, color=GOOD if geo < 0 else BAD)
            ax.plot([mid, mid], [i - .32, i + .32], color=INK, linewidth=1.6, zorder=5)
            offsets = [(k - (len(values) - 1) / 2) * min(.05, .44 / max(len(values), 1)) for k in range(len(values))]
            ax.scatter(sorted(values), [i + o for o in offsets], s=13, facecolors='white', edgecolors=INK,
                       linewidths=.6, zorder=4)
            ax.text(1.02, i, f"{geo:+.1f}%\n{row['lower_pairs']}/{row['pairs']} lower", transform=ax.get_yaxis_transform(),
                    va='center', ha='left', fontsize=8.5, color=INK, weight='bold', linespacing=1.1)
        pooled = result['total']
        y = len(scenarios)
        low, high = pooled['ci95_pct']
        ax.barh(y, pooled['change_pct'], height=.55, color=GOOD if pooled['change_pct'] < 0 else BAD, alpha=.55)
        ax.errorbar(pooled['change_pct'], y, xerr=[[pooled['change_pct'] - low], [high - pooled['change_pct']]],
                    fmt='o', color=INK, capsize=4, markersize=4)
        ax.text(1.02, y, f"{pooled['change_pct']:+.1f}%\ncost {result['cost']['change_pct']:+.1f}%",
                transform=ax.get_yaxis_transform(), va='center', ha='left', fontsize=8.5, color=INK, weight='bold',
                linespacing=1.1)
        ax.axhline(len(scenarios) - .5, color='#cbd5e1', linestyle='--', linewidth=1)
        ax.axvline(0, color='#94a3b8', linewidth=1)
        ax.set_xlim(*xlim)
        ax.set_ylim(len(rows) - .4, -.6)
        ax.xaxis.set_major_formatter(FuncFormatter(lambda v, _: f'{v:+.0f}%' if v else '0%'))
        ax.spines[['top', 'right', 'left']].set_visible(False)
        ax.tick_params(axis='y', length=0)
        checks = result.get('checks')
        if checks:
            ok = f"{checks['candidate']['task_correct']}/{checks['candidate']['runs']} candidate correct"
        else:
            ok = 'strict contract passed' if result.get('strict') and result.get('contract_ok') else 'contract passed'
        ax.set_title(f"{LABELS[model]}  ·  {pooled['pairs']} pairs\n{ok}", loc='left', fontsize=11, weight='bold')
        ax.set_xlabel('Paired change in total tokens')
    axes[0].set_yticks(range(len(rows)), [LABELS[s] for s in scenarios] + ['All pairs\n(mean log ratio, 95% CI)'])
    fig.text(.02, .95, title, fontsize=19, weight='bold', color=INK)
    fig.text(.02, .905, subtitle, fontsize=11, color='#334155')
    for k, note in enumerate(notes):
        fig.text(.02, .14 - .04 * k, note, fontsize=9.5)
    out = ROOT / filename
    fig.savefig(out, metadata={'Date': None}, facecolor='white')
    out.write_text('\n'.join(line.rstrip() for line in out.read_text().splitlines()) + '\n')
    if len(sys.argv) > 1:
        fig.savefig(Path(sys.argv[1]) / filename.replace('.svg', '.png'), dpi=150, facecolor='white')
    plt.close(fig)


render(
    'work-agent-ab', lambda m: analyze.work_pairs(m)[1],
    ['perfect-handoff', 'bounded-loss', 'stale-conflict', 'multi-session-handoff', 'delegation-review', 'requirement-scale-100'],
    (-80, 20), 'Claude Code: Work continuity A/B (Work disabled vs enabled)',
    'Claude Code 2.1.337  |  tools Bash, Read, Glob, Grep  |  default effort  |  sequential, warmup discarded  |  2026-12-08',
    ['Bars: geometric mean of paired ratios per scenario (tick: median). Dots: individual pairs, spread vertically. Corrections count.',
     'Sonnet: 10 pairs per scenario (strict contract). Haiku and Opus: 4 pairs per scenario, directional; per-scenario p >= 0.125.',
     'Same-model comparison only. Not comparable with Codex token counts or across Claude models.'],
    'work-agent-ab-claude.svg')

render(
    'retrieval-batching', analyze.retrieval_pairs,
    ['known-read', 'known-edit', 'missing-evidence', 'missing-path'],
    (-45, 60), 'Claude Code: retrieval batching (1.24.3 policy vs base v29 candidate)',
    'Claude Code 2.1.337  |  tools Bash, Read, Glob, Grep, Edit, Write  |  effort high  |  retrieval engine fixed at 1.24.3  |  2026-12-08',
    ['Bars: geometric mean of paired ratios per scenario (tick: median). Dots: individual pairs, spread vertically.',
     'Haiku and Opus: 6 pairs per scenario (per-scenario p >= 0.031). Sonnet: 10 pairs per scenario. Both orders balanced.',
     'Same-model comparison only. Not comparable with Codex token counts or across Claude models.'],
    'retrieval-batching-claude.svg')
