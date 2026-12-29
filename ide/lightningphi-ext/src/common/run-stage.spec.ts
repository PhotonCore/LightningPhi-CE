import { strict as assert } from 'assert';
import { test } from 'node:test';
import {
    STAGE_STALE_MS, StageRead, StageView, nextStaleAt, parseStageJson, parseStageQuota, parseStageRaw, parseUtc, runView, stageRawUsable, stageUsable, stageView, stepStatusOf,
} from './run-stage';

// 手写 fixture，格式按 docs/mlir/03-layout.md §11.4；写入方（mlir-accel-dse-v2 ）合并前用它们验证读取方

const NOW = Date.parse('2026-05-01T12:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const stage = (status: string, extra: Record<string, unknown> = {}) => JSON.stringify({ schema: 1, status, started: ago(600_000), ...extra });
const read = (status: string, extra: Record<string, unknown> = {}): StageRead => parseStageJson(stage(status, extra));

test('映射表：running / pending → probing，ok → ready，failed → failed，skipped → planned', () => {
    assert.equal(stageView(read('running', { updated: ago(10_000) }), NOW).state, 'probing');
    assert.equal(stageView(read('pending'), NOW).state, 'probing');
    assert.equal(stageView(read('ok'), NOW).state, 'ready');
    assert.deepEqual(stageView(read('failed', { error: 'boom' }), NOW), { state: 'failed', reason: 'error', message: 'boom', progress: undefined });
    assert.equal(stageView(read('skipped'), NOW).state, 'planned');
});

test('映射表：无 stage.json → planned', () => {
    assert.deepEqual(stageView(undefined, NOW), { state: 'planned' });
});

test('steps：进度 = (ok + skipped) / 总数，由读取方算', () => {
    const steps = [
        { id: 'spectrum', status: 'ok' }, { id: 'eye', status: 'skipped' }, { id: 'ber', status: 'running' }, { id: 'crosstalk', status: 'pending' },
    ];
    const v = stageView(read('running', { updated: ago(1000), steps }), NOW);
    assert.equal(v.state, 'probing');
    assert.deepEqual(v.progress, { done: 2, total: 4 });
    assert.equal(stageView(read('ok'), NOW).progress, undefined);
    const failedStep = [{ id: 'spectrum', status: 'ok' }, { id: 'eye', status: 'failed', error: 'x' }, { id: 'ber', status: 'pending' }];
    assert.deepEqual(stageView(read('failed', { steps: failedStep, error: 'eye failed' }), NOW).progress, { done: 1, total: 3 });
});

test('steps：不认识的步骤状态丢掉，不影响其余', () => {
    const f = parseStageJson(stage('running', { steps: [{ id: 'a', status: 'ok' }, { id: 'b', status: 'weird' }, 7] }));
    assert.ok(!('unreadable' in f));
    assert.deepEqual((f as { steps: unknown[] }).steps, [{ id: 'a', status: 'ok' }]);
});

test('stale：running 且 updated 距今 > 300 s → failed(stale)；刚好 300 s 不算', () => {
    const v = stageView(read('running', { updated: ago(STAGE_STALE_MS + 1) }), NOW);
    assert.equal(v.state, 'failed');
    assert.equal(v.reason, 'stale');
    assert.equal(stageView(read('running', { updated: ago(STAGE_STALE_MS) }), NOW).state, 'probing');
});

test('stale：没有 updated 时用 started 判断；两者都没有无法判断，不算过期', () => {
    assert.equal(stageView(read('running'), NOW).reason, 'stale');
    assert.equal(stageView(parseStageJson(JSON.stringify({ status: 'running' })), NOW).state, 'probing');
});

test('stale：pending 不适用，等算力机再久也是 probing；ok / failed 不看 updated', () => {
    assert.equal(stageView(read('pending', { updated: ago(24 * 3600_000) }), NOW).state, 'probing');
    assert.equal(stageView(read('ok', { updated: ago(24 * 3600_000) }), NOW).state, 'ready');
    assert.equal(stageView(read('failed', { updated: ago(24 * 3600_000) }), NOW).reason, 'error');
});

test('stale：保留分步进度，界面可以显示卡在哪一步', () => {
    const v = stageView(read('running', { updated: ago(400_000), steps: [{ id: 'spectrum', status: 'ok' }, { id: 'eye', status: 'running' }] }), NOW);
    assert.deepEqual([v.state, v.reason, v.progress], ['failed', 'stale', { done: 1, total: 2 }]);
});

test('时间戳没有时区标记时按 UTC 解析', () => {
    assert.equal(parseUtc('2026-05-01T12:00:00'), NOW);
    assert.equal(parseUtc('2026-05-01T12:00:00.250'), NOW + 250);
    assert.equal(parseUtc('2026-05-01T20:00:00+08:00'), NOW);
    assert.equal(parseUtc('not a date'), undefined);
    assert.equal(parseUtc(undefined), undefined);
    assert.equal(stageView(read('running', { updated: ago(10_000).replace('Z', '') }), NOW).state, 'probing');
});

test('等待超时：无 stage.json 超时 → failed(missing)，未超时 → probing', () => {
    assert.deepEqual(stageView(undefined, NOW, { since: NOW - 61_000, timeoutMs: 60_000 }), { state: 'failed', reason: 'missing' });
    assert.deepEqual(stageView(undefined, NOW, { since: NOW - 5_000, timeoutMs: 60_000 }), { state: 'probing' });
    // stage.json 一旦出现，等待就不再起作用
    assert.equal(stageView(read('ok'), NOW, { since: NOW - 999_000, timeoutMs: 60_000 }).state, 'ready');
});

test('stage.json 读不出来：坏 JSON / 顶层不是对象 / status 缺失或不认识 → failed(unreadable)', () => {
    for (const text of ['{oops', '[]', '{}', '{"status":"done"}']) {
        const v = stageView(parseStageJson(text), NOW);
        assert.equal(v.state, 'failed', text);
        assert.equal(v.reason, 'unreadable', text);
        assert.ok(v.message, text);
    }
});

test('nextStaleAt：取 running 环节最早的过期点；其他状态不需要', () => {
    const upd = ago(100_000);
    assert.equal(nextStaleAt({ pic: read('running', { updated: upd }) }), Date.parse(upd) + STAGE_STALE_MS + 1);
    assert.equal(nextStaleAt({ pic: read('running', { updated: upd }), siepic_sim: read('running', { updated: ago(200_000) }) }), NOW - 200_000 + STAGE_STALE_MS + 1);
    assert.equal(nextStaleAt({ pic: read('pending'), siepic_sim: read('ok') }), undefined);
    assert.equal(nextStaleAt({}), undefined);
});

const view = (status: string, extra: Record<string, unknown> = {}): StageView => stageView(read(status, extra), NOW);

test('runView：任一环节 failed → failed（原因取第一个失败的环节）；否则任一 probing → probing', () => {
    const ok = view('ok');
    const failed = view('failed', { error: 'check crashed' });
    const running = view('running', { updated: ago(1000) });
    const stale = view('running', { updated: ago(STAGE_STALE_MS + 1_000) });
    assert.equal(runView([ok, failed]).state, 'failed');
    assert.equal(runView([ok, failed]).message, 'check crashed');
    assert.equal(runView([failed, running]).state, 'failed');
    assert.equal(runView([running, failed]).state, 'failed');
    const s = runView([stale, running]);
    assert.deepEqual([s.state, s.reason], ['failed', 'stale']);
    assert.equal(runView([ok, running]).state, 'probing');
    assert.equal(runView([view('pending'), ok]).state, 'probing');
});

test('runView：有环节 ready 且没有 failed / probing 即 ready，skipped 不拖后腿；全是 planned 或没有环节 → planned', () => {
    const ok = view('ok');
    const skipped = view('skipped');
    assert.equal(runView([ok]).state, 'ready');
    assert.equal(runView([ok, skipped]).state, 'ready');
    assert.equal(runView([ok, ok]).state, 'ready');
    assert.equal(runView([skipped]).state, 'planned');
    assert.equal(runView([stageView(undefined, NOW)]).state, 'planned');
    assert.deepEqual(runView([]), { state: 'planned', progress: undefined });
});

test('runView：各环节的分步进度相加；没有任何 steps 时不带进度', () => {
    const a = view('running', { updated: ago(1000), steps: [{ id: 'spectrum', status: 'ok' }, { id: 'eye', status: 'running' }] });
    const b = view('pending', { steps: [{ id: 'x', status: 'pending' }] });
    assert.deepEqual(runView([a, b]).progress, { done: 1, total: 3 });
    assert.equal(runView([view('ok')]).progress, undefined);
});

test('stepStatusOf / parseStageRaw：认识的 status 原样返回；坏 JSON、顶层不是对象返回 undefined，status 不检查', () => {
    assert.deepEqual(['pending', 'running', 'ok', 'failed', 'skipped'].map(stepStatusOf), ['pending', 'running', 'ok', 'failed', 'skipped']);
    assert.equal(stepStatusOf('done'), undefined);
    assert.equal(stepStatusOf(undefined), undefined);
    for (const text of ['{oops', '[]', 'null', '5', '"x"', '']) {
        assert.equal(parseStageRaw(text), undefined, text);
    }
    assert.deepEqual(parseStageRaw('{"status":"weird","params":{"a":1}}'), { status: 'weird', params: { a: 1 } });
    assert.deepEqual(parseStageRaw('{}'), {});
});

test('parseStageJson passes metrics and artifacts through only when the file has them', () => {
    const bare = parseStageJson(stage('ok'));
    assert.ok(!('metrics' in bare) && !('artifacts' in bare));
    const full = parseStageJson(stage('ok', { metrics: { a: 1 }, artifacts: [{ path: 'r.json', kind: 'json', bytes: 3 }, { kind: 'x' }, 5] }));
    assert.deepEqual('unreadable' in full ? undefined : [full.metrics, full.artifacts], [{ a: 1 }, [{ path: 'r.json', kind: 'json' }]]);
    assert.ok(!('metrics' in parseStageJson(stage('ok', { metrics: [1] }))));
});

//：磁盘配额超限的环节写 status=failed + incomplete=true + error；读取方统一判 ok 且无 incomplete（后端 runlog.stage_usable）

const QUOTA_ERROR = 'disk quota exceeded (job): limit 5 GB, used 6.1 GB; top dirs: /w/a 3 GB, /w/b 2 GB, /w/c 1 GB';

test('incomplete：failed + incomplete → 界面 failed 带 incomplete 标记与写入方 error 原文（前三目录）', () => {
    const v = stageView(read('failed', { incomplete: true, error: QUOTA_ERROR }), NOW);
    assert.deepEqual(v, { state: 'failed', reason: 'error', message: QUOTA_ERROR, incomplete: true, progress: undefined });
});

test('incomplete：只认布尔 true；没有、false、字符串 "true" 都按普通环节处理', () => {
    for (const bad of [undefined, false, 'true', 1]) {
        const v = stageView(read('failed', { incomplete: bad, error: 'boom' }), NOW);
        assert.equal(v.incomplete, undefined, String(bad));
    }
});

test('incomplete：自相矛盾的 ok + incomplete 也拒收，界面判 failed，不是 ready', () => {
    const v = stageView(read('ok', { incomplete: true }), NOW);
    assert.equal(v.state, 'failed');
    assert.equal(v.incomplete, true);
});

test('stageUsable / stageRawUsable：ok 且无 incomplete 才算；failed、running、unreadable、undefined、ok + incomplete 都不算', () => {
    assert.equal(stageUsable(read('ok')), true);
    assert.equal(stageUsable(read('ok', { incomplete: true })), false);
    assert.equal(stageUsable(read('failed', { incomplete: true })), false);
    assert.equal(stageUsable(read('failed')), false);
    assert.equal(stageUsable(read('running')), false);
    assert.equal(stageUsable(parseStageJson('{not json')), false);
    assert.equal(stageUsable(undefined), false);
    assert.equal(stageRawUsable({ status: 'ok' }), true);
    assert.equal(stageRawUsable({ status: 'ok', incomplete: true }), false);
    assert.equal(stageRawUsable(undefined), false);
});

test('incomplete：运行汇总取到 incomplete 环节时带着标记；进度照常相加', () => {
    const v = runView([
        stageView(read('ok', { steps: [{ id: 'a', status: 'ok' }] }), NOW),
        stageView(read('failed', { incomplete: true, error: QUOTA_ERROR, steps: [{ id: 'a', status: 'ok' }, { id: 'b', status: 'failed' }] }), NOW),
    ]);
    assert.equal(v.state, 'failed');
    assert.equal(v.incomplete, true);
    assert.equal(v.message, QUOTA_ERROR);
    assert.deepEqual(v.progress, { done: 2, total: 3 });
});

//：配额超限的环节另写结构化 quota（kind / limit_gb / used_bytes / top），界面不再解析 error 文本

const QUOTA = {
    kind: 'job', limit_gb: 5, used_bytes: 6_100_000_000,
    top: [{ path: '/w/a', bytes: 3_000_000_000 }, { path: '/w/b', bytes: 2_000_000_000 }, { path: '/w/c', bytes: 1_000_000_000 }],
};

test('quota：写入方形状原样解析；kind 三种都认', () => {
    assert.deepEqual(parseStageQuota(QUOTA), QUOTA);
    for (const kind of ['job', 'session', 'user']) assert.equal(parseStageQuota({ ...QUOTA, kind })?.kind, kind);
    assert.deepEqual(parseStageQuota({ ...QUOTA, top: [] })?.top, []);
});

test('quota：形状不对整体丢弃（不是对象、未知 kind、limit / used 非有限或为负、top 不是数组）', () => {
    for (const bad of [undefined, null, 'x', 7, [], { ...QUOTA, kind: 'disk' }, { ...QUOTA, kind: undefined },
        { ...QUOTA, limit_gb: -1 }, { ...QUOTA, limit_gb: '5' }, { ...QUOTA, limit_gb: null }, { ...QUOTA, used_bytes: -1 }, { ...QUOTA, used_bytes: 'x' },
        { ...QUOTA, top: undefined }, { ...QUOTA, top: 'a' }]) {
        assert.equal(parseStageQuota(bad), undefined, JSON.stringify(bad));
    }
});

test('quota：top 最多取前 3 条，坏条目（缺 path / bytes 非数 / 负数）跳过', () => {
    const many = [...QUOTA.top, { path: '/w/d', bytes: 1 }];
    assert.deepEqual(parseStageQuota({ ...QUOTA, top: many })?.top, QUOTA.top);
    const mixed = [7, null, { path: '', bytes: 1 }, { path: '/w/x' }, { path: '/w/y', bytes: -5 }, { path: '/w/z', bytes: 'big' }, QUOTA.top[0]];
    assert.deepEqual(parseStageQuota({ ...QUOTA, top: mixed })?.top, [QUOTA.top[0]]);
});

test('quota：incomplete 环节带 quota → stageView / runView 带出，error 原文仍在 message 里', () => {
    const v = stageView(read('failed', { incomplete: true, error: QUOTA_ERROR, quota: QUOTA }), NOW);
    assert.equal(v.incomplete, true);
    assert.equal(v.message, QUOTA_ERROR);
    assert.deepEqual(v.quota, QUOTA);
    const run = runView([stageView(read('ok'), NOW), v]);
    assert.deepEqual(run.quota, QUOTA);
});

test('quota：没有 incomplete 就不认 quota（普通失败、ok 都不带）', () => {
    for (const status of ['failed', 'ok']) {
        const v = stageView(read(status, { error: 'boom', quota: QUOTA }), NOW);
        assert.ok(!('quota' in v), status);
    }
    assert.ok(!('quota' in stageView(read('failed', { incomplete: 'true', error: 'boom', quota: QUOTA }), NOW)));
});

test('quota：旧文件（incomplete 无 quota）或 quota 畸形 → 视图没有 quota 键，界面退回显示 error', () => {
    for (const quota of [undefined, 'oops', { kind: 'job' }]) {
        const v = stageView(read('failed', { incomplete: true, error: QUOTA_ERROR, quota }), NOW);
        assert.ok(!('quota' in v));
        assert.equal(v.message, QUOTA_ERROR);
        assert.equal(v.incomplete, true);
    }
});

test('混合标识：hybrid=true 读出理论器件与来源并带进视图 / 汇总；非 true 或没有键则没有', () => {
    const h = read('ok', { hybrid: true, hybrid_notice: 'n', theory_devices: ['pn_modulator', 7], device_sources: { pn_modulator: 'theory:ring_flow', x: 1 } });
    assert.deepEqual((h as { hybrid?: unknown }).hybrid, { theory: ['pn_modulator'], sources: { pn_modulator: 'theory:ring_flow' }, notice: 'n' });
    const v = stageView(h, NOW);
    assert.equal(v.state, 'ready');
    assert.deepEqual(v.hybrid?.theory, ['pn_modulator']);
    assert.deepEqual(runView([v, stageView(read('ok'), NOW)]).hybrid?.theory, ['pn_modulator']);
    assert.equal(runView([stageView(read('ok'), NOW)]).hybrid, undefined);
    assert.equal(stageView(read('ok', { hybrid: false, theory_devices: ['pn_modulator'] }), NOW).hybrid, undefined);
    assert.equal(stageView(read('failed', { hybrid: true }), NOW).hybrid?.theory.length, 0);
});
