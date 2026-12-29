import { nls } from '@theia/core/lib/common/nls';
import { RowStatus } from './run-row-status';
import { STAGE_INCOMPLETE_LABEL } from './run-stage-badge';
import { FlowStatus, SimInput, SimRun, TierCheck, TierResult } from '../../common/sim-run-protocol';

export const TIER_NAMES: Record<number, string> = { 1: 'Cost', 2: 'Function', 3: 'Dataflow', 4: 'HW', 5: 'RTL' };

export function tierLabel(t: number): string {
    return nls.localize('lightningflow/simulation/tierN', 'Tier {0}', t) + ` · ${TIER_NAMES[t]}`;
}

export function flowStatusLabel(s: FlowStatus): string {
    switch (s) {
        case 'running': return nls.localize('lightningflow/simulation/stRunning', 'running');
        case 'pending': return nls.localize('lightningflow/simulation/stPending', 'pending (compute host)');
        case 'done': return nls.localize('lightningflow/simulation/stDone', 'done');
        case 'failed': return nls.localize('lightningflow/simulation/stFailed', 'failed');
        default: return nls.localize('lightningflow/simulation/stStopped', 'stopped');
    }
}

/** Runs 行 / Run 标签页头部的状态文字：配额超限的 failed 写“未完成（超出磁盘配额）” */
export function rowStatusLabel(shown: RowStatus): string {
    return shown.incomplete ? STAGE_INCOMPLETE_LABEL : flowStatusLabel(shown.status);
}

export const FLOW_STATUS_ICON: Record<FlowStatus, string> = {
    running: 'codicon-loading codicon-modifier-spin', pending: 'codicon-watch', done: 'codicon-pass', failed: 'codicon-error', stopped: 'codicon-debug-stop',
};

/** 整次运行的一句判定：全部一致，或第一处不一致；SPICE 运行是出错信息或测量了几项 */
export function runVerdict(run: SimRun): { ok: boolean | undefined; text: string } {
    if (run.kind === 'spice') {
        const st = run.stages.spice;
        if (run.status === 'failed') {
            return { ok: false, text: st?.error ?? nls.localize('lightningflow/simulation/spiceFailed', 'ngspice failed') };
        }
        const failed = run.spice?.measures.filter(m => m.value === null) ?? [];
        return run.status !== 'done' ? { ok: undefined, text: '' }
            : failed.length ? { ok: false, text: nls.localize('lightningflow/simulation/measFailed', 'Measurement failed: {0}', failed.map(m => m.name).join(', ')) }
                : { ok: true, text: nls.localize('lightningflow/simulation/measDone', '{0} measurements', run.spice?.measures.length ?? 0) };
    }
    const bad = run.tiers.find(t => t.state === 'mismatch' || t.state === 'failed');
    if (bad) {
        const c = bad.checks.find(x => x.ok === false);
        return { ok: false, text: c ? nls.localize('lightningflow/simulation/verdictMismatch', 'Tier {0} differs from tier {1} ({2})', bad.tier, c.against, checkLabel(c))
            : nls.localize('lightningflow/simulation/verdictFailed', 'Tier {0} failed', bad.tier) };
    }
    const done = run.tiers.filter(t => t.state === 'ok');
    if (!done.length) {
        return { ok: undefined, text: '' };
    }
    const waiting = run.tiers.some(t => t.state === 'pending' || t.state === 'running');
    return waiting ? { ok: undefined, text: nls.localize('lightningflow/simulation/verdictSoFar', 'Consistent so far (tiers {0})', done.map(t => t.tier).join(', ')) }
        : { ok: true, text: nls.localize('lightningflow/simulation/verdictOk', 'All tiers consistent (tiers {0})', done.map(t => t.tier).join(', ')) };
}

export function checkLabel(c: TierCheck): string {
    switch (c.kind) {
        case 'bits': return nls.localize('lightningflow/simulation/checkBits', 'bit-exact vs T{0}', c.against);
        case 'cycles': return nls.localize('lightningflow/simulation/checkCycles', 'cycles = T{0}', c.against);
        default: return nls.localize('lightningflow/simulation/checkDelta', '{0} vs T{1}', formatDelta(c.value), c.against);
    }
}

export function formatDelta(v: number | undefined): string {
    if (v === undefined) {
        return '—';
    }
    const pct = v * 100;
    return `${pct >= 0 ? '+' : ''}${Math.abs(pct) < 0.01 ? pct.toFixed(4) : pct.toFixed(2)}%`;
}

export function tierStateLabel(t: TierResult): string {
    switch (t.state) {
        case 'skipped': return nls.localize('lightningflow/simulation/tierSkipped', 'skipped');
        case 'pending': return nls.localize('lightningflow/simulation/tierPending', 'pending');
        case 'running': return nls.localize('lightningflow/simulation/tierRunning', 'running');
        case 'failed': return nls.localize('lightningflow/simulation/tierFailed', 'failed');
        case 'absent': return nls.localize('lightningflow/simulation/tierAbsent', 'not run');
        case 'mismatch': return nls.localize('lightningflow/simulation/tierMismatch', 'mismatch');
        default: return nls.localize('lightningflow/simulation/tierOk', 'ok');
    }
}

export const TIER_ICON: Record<TierResult['state'], string> = {
    ok: 'codicon-pass-filled', mismatch: 'codicon-error', skipped: 'codicon-circle-slash', pending: 'codicon-watch',
    running: 'codicon-loading codicon-modifier-spin', failed: 'codicon-error', absent: 'codicon-circle-large-outline',
};

export function inputLabel(i: SimInput): string {
    const base = i.kind === 'synthetic' ? (i.seed !== undefined ? nls.localize('lightningflow/simulation/inputSynthSeed', 'synthetic (seed {0})', i.seed)
        : nls.localize('lightningflow/simulation/inputSynth', 'synthetic'))
        : i.kind === 'real' ? nls.localize('lightningflow/simulation/inputReal', 'real weights') : nls.localize('lightningflow/simulation/inputUnknown', 'input unknown');
    return base;
}

export function inputTitle(i: SimInput): string {
    return [i.detail, i.recorded ? nls.localize('lightningflow/simulation/inputRecorded', 'Recorded by DSE in stage.json.')
        : nls.localize('lightningflow/simulation/inputInferred', 'Inferred from the workload (DSE does not record the input yet).')].filter(Boolean).join('\n');
}

export function fmtCycles(v: number | undefined): string {
    return v === undefined ? '—' : v.toLocaleString('en-US');
}

export function fmtSeconds(v: number | undefined): string {
    return v === undefined ? '—' : `${v < 10 ? v.toFixed(1) : Math.round(v)} s`;
}

/** 运行的显示名：设计点文件名；设计点放在运行目录里（DSE 的 selected.json、运行自带的 design.json）时名字没有区分度，用运行 id */
export function runTitle(run: SimRun): string {
    if (run.kind === 'spice') {
        return run.name ?? run.id;
    }
    const d = run.design;
    if (!d || /(^|\/)out\/runs\//.test(d)) {
        return run.id;
    }
    return d.split('/').pop()!.replace(/\.json$/, '');
}

/** .meas 的值：工程记数（k / m / µ / n / p / f） */
export function fmtMeasure(v: number | null): string {
    if (v === null) {
        return nls.localize('lightningflow/simulation/measValueFailed', 'failed');
    }
    if (v === 0 || !Number.isFinite(v)) {
        return String(v);
    }
    const prefixes: Array<[number, string]> = [[1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p'], [1e-15, 'f']];
    const a = Math.abs(v);
    const [scale, p] = prefixes.find(([s]) => a >= s) ?? prefixes[prefixes.length - 1];
    return `${Number((v / scale).toPrecision(4))}${p ? ` ${p}` : ''}`;
}
