import { strict as assert } from 'assert';
import { test } from 'node:test';
import { FlowStatus } from '../../common/sim-run-protocol';
import { STAGE_STALE_MS, RunStages, parseStageJson, runView, stageView } from '../../common/run-stage';
import { rowStatus } from './run-row-status';

//（ CTO decision）：Runs 行图标 = 后端 FlowStatus，唯一叠加是后端 running 且 runView 判 failed → failed

const NOW = Date.parse('2026-05-01T12:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const file = (status: string, extra: Record<string, unknown> = {}) => parseStageJson(JSON.stringify({ schema: 1, status, started: ago(600_000), ...extra }));
const summary = (stages: RunStages, now = NOW) => runView(Object.values(stages).map(r => stageView(r, now)));
const ALL: FlowStatus[] = ['running', 'pending', 'done', 'failed', 'stopped'];

test('后端 running + 环节心跳过期 → failed，带 stale 原因', () => {
    const r = rowStatus('running', summary({ sim: file('running', { updated: ago(STAGE_STALE_MS + 1_000) }) }));
    assert.equal(r.status, 'failed');
    assert.equal(r.overlay?.reason, 'stale');
});

test('后端 running + 心跳在期内 → 仍 running，不叠加', () => {
    const r = rowStatus('running', summary({ sim: file('running', { updated: ago(STAGE_STALE_MS - 1_000) }) }));
    assert.deepEqual(r, { status: 'running' });
});

test('心跳随时间推移过期：同一份 stage.json，到点后行图标由 running 变 failed（无需重读文件）', () => {
    const stages: RunStages = { sim: file('running', { updated: ago(10_000) }) };
    assert.equal(rowStatus('running', summary(stages, NOW)).status, 'running');
    assert.equal(rowStatus('running', summary(stages, NOW + STAGE_STALE_MS)).status, 'failed');
});

test('后端 running + stage.json 读不出来 → failed（unreadable），与 Stages 区同口径', () => {
    const r = rowStatus('running', summary({ sim: parseStageJson('{not json') }));
    assert.equal(r.status, 'failed');
    assert.equal(r.overlay?.reason, 'unreadable');
});

test('后端 failed / done / stopped / pending 不被覆盖，即便环节判 failed', () => {
    const stale = summary({ sim: file('running', { updated: ago(STAGE_STALE_MS + 1_000) }) });
    for (const s of ALL.filter(x => x !== 'running')) {
        assert.deepEqual(rowStatus(s, stale), { status: s }, s);
    }
});

test('skipped 环节不改变行图标：running + {sim: running 在期内, rtl: skipped} 仍是 running，不会变 stopped', () => {
    const r = rowStatus('running', summary({ sim: file('running', { updated: ago(1_000) }), rtl: file('skipped') }));
    assert.deepEqual(r, { status: 'running' });
});

test('skipped 环节不改变行图标：全部环节 skipped 时汇总是 planned，任何后端状态原样保留', () => {
    const s = summary({ sim: file('skipped'), rtl: file('skipped') });
    assert.equal(s.state, 'planned');
    for (const b of ALL) {
        assert.deepEqual(rowStatus(b, s), { status: b }, b);
    }
});

test('skipped 与过期的 running 并存：叠加结果是 failed，不是 stopped', () => {
    const r = rowStatus('running', summary({ sim: file('running', { updated: ago(STAGE_STALE_MS + 1_000) }), rtl: file('skipped') }));
    assert.equal(r.status, 'failed');
    assert.equal(r.overlay?.reason, 'stale');
});

test('运行目录里没读到任何环节（不在最近 20 个之内）→ 汇总 planned，不叠加', () => {
    for (const b of ALL) {
        assert.deepEqual(rowStatus(b, summary({})), { status: b }, b);
    }
});

//：配额超限（stage.json incomplete）的运行在 Runs 行 / Run 标签页头部写“未完成”，状态仍是 failed

const quota = (extra: Record<string, unknown> = {}) => file('failed', { incomplete: true, error: 'disk quota exceeded', ...extra });

test('后端 failed + 环节 incomplete → 仍是 failed，附 overlay 与 incomplete 标记', () => {
    const r = rowStatus('failed', summary({ drv: quota() }));
    assert.equal(r.status, 'failed');
    assert.equal(r.incomplete, true);
    assert.equal(r.overlay?.message, 'disk quota exceeded');
});

test('后端 running + 环节 incomplete → failed 且带 incomplete 标记', () => {
    const r = rowStatus('running', summary({ drv: quota() }));
    assert.equal(r.status, 'failed');
    assert.equal(r.incomplete, true);
});

test('后端 failed 但环节只是普通失败 → 不叠加、没有 incomplete 标记', () => {
    assert.deepEqual(rowStatus('failed', summary({ drv: file('failed', { error: 'boom' }) })), { status: 'failed' });
});

test('后端 done / pending / stopped 不被 incomplete 覆盖', () => {
    for (const b of ['done', 'pending', 'stopped'] as FlowStatus[]) {
        assert.deepEqual(rowStatus(b, summary({ drv: quota() })), { status: b }, b);
    }
});
