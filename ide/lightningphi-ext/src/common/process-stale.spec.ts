import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseChips } from './chips';
import { processDigest } from './process-digest';
import { StageProcessInfo, parseConsumedStages, parseProcessBasis, staleStages } from './process-stale';
import { parseStageJson } from './run-stage';

function block(pdk: string, variant: string | null = null, over: Record<string, unknown> = {}): Record<string, unknown> {
    const b: Record<string, unknown> = { pdk, variant, allow: {}, options: {}, confirmed: { by: 'user', at: '2026-12-29T00:00:00Z', rev: 1 }, pdk_digest: `d-${pdk}`, ...over };
    b.digest = processDigest(b);
    return b;
}
function cfg(chips: unknown[]) {
    const r = parseChips(JSON.stringify({ schema: 2, chips }));
    assert.deepEqual(r.errors, []);
    return r.config!;
}
const chip = (name: string, process: Record<string, unknown>) => ({ name, kind: 'digital', pdk: process.pdk, paths: [`${name}/**`], process });
const basisOf = (b: Record<string, unknown>) => ({ top: { pdk: b.pdk as string, variant: b.variant as string | null, digest: b.digest as string, pdk_digest: b.pdk_digest as string } });

test('同一份工艺：不过期；换 PDK / 变体 / 设置 / 已装 PDK 内容：各给一条变化', () => {
    const was = block('sky130A');
    const stages = new Map<string, StageProcessInfo>([['pnr', { basis: basisOf(was) }]]);
    assert.equal(staleStages(stages, cfg([chip('top', was)])).size, 0);
    const pdk = staleStages(stages, cfg([chip('top', block('gf180mcuD'))])).get('pnr')!;
    assert.deepEqual(pdk.changes, [{ chip: 'top', kind: 'pdk', from: 'sky130A', to: 'gf180mcuD' }]);
    assert.equal(pdk.own, true);
    assert.equal(staleStages(stages, cfg([chip('top', block('sky130A', 'hd'))])).get('pnr')!.changes[0].kind, 'variant');
    assert.equal(staleStages(stages, cfg([chip('top', block('sky130A', null, { options: { corner: 'ss' } }))])).get('pnr')!.changes[0].kind, 'settings');
    // pdk_digest is part of the block digest, so a changed pdk_digest also changes the settings digest; the content kind shows when only pdk_digest differs (digest kept)
    const same = block('sky130A');
    assert.equal(staleStages(stages, cfg([chip('top', { ...same, pdk_digest: 'new' })])).get('pnr')!.changes[0].kind, 'pdk-content');
});

test('芯片被删 = 过期；没有 chips.json（config 空）/ 没记 basis = 不判', () => {
    const was = block('sky130A');
    const stages = new Map<string, StageProcessInfo>([['pnr', { basis: basisOf(was) }], ['sta', {}]]);
    assert.equal(staleStages(stages, cfg([chip('other', was)])).get('pnr')!.changes[0].kind, 'chip-removed');
    assert.equal(staleStages(stages, undefined).size, 0);
    assert.equal(staleStages(stages, cfg([chip('top', block('gf180mcuD'))])).has('sta'), false);
});

test('旧版配置（无 process 块）按 PDK 名比；下游经 inputs_consumed 连带过期，传递', () => {
    const stages = new Map<string, StageProcessInfo>([
        ['pnr', { basis: { top: { pdk: 'sky130hd', variant: null, digest: null, pdk_digest: null } } }],
        ['report', { consumed: ['pnr'] }], ['summary', { consumed: ['report'] }], ['other', { consumed: ['config'] }],
    ]);
    const r = staleStages(stages, cfg([{ name: 'top', kind: 'digital', pdk: 'gf180mcuD', paths: ['top/**'] }]));
    assert.deepEqual([...r.keys()].sort(), ['pnr', 'report', 'summary']);
    assert.deepEqual(r.get('report'), { own: false, changes: [], upstream: ['pnr'] });
    assert.deepEqual(r.get('summary')!.upstream, ['report']);
    assert.equal(staleStages(stages, cfg([{ name: 'top', kind: 'digital', pdk: 'sky130hd', paths: ['top/**'] }])).size, 0);
});

test('stage.json 的 process_basis / inputs_consumed / params 解析；坏形状忽略', () => {
    const f = parseStageJson(JSON.stringify({ status: 'ok', params: { clock_period: 8 }, process_basis: { top: { pdk: 'sky130A', variant: null, digest: 'x', pdk_digest: 'y' }, bad: 3 },
        inputs_consumed: [{ stage: 'rtl' }, { stage: 'rtl' }, { nope: 1 }] }));
    assert.ok(!('unreadable' in f));
    if (!('unreadable' in f)) {
        assert.deepEqual(f.processBasis, { top: { pdk: 'sky130A', variant: null, digest: 'x', pdk_digest: 'y' } });
        assert.deepEqual(f.consumed, ['rtl']);
        assert.deepEqual(f.params, { clock_period: 8 });
    }
    assert.equal(parseProcessBasis('x'), undefined);
    assert.equal(parseConsumedStages([]), undefined);
});
