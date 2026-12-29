import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { readRingFlowCheck } from './pic-layout-check';

//：Layout 只读展示 pic 模板 GDS 的 result/<dev>.json layout_redraw.drc_violations（ring_flow 内置检查）。

function workspace(files: Record<string, unknown>): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ringflow-'));
    for (const [rel, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), typeof content === 'string' ? content : JSON.stringify(content));
    }
    return root;
}

const TASK = { template: 'ring_modulator' };
const gds = (root: string, dev = 'ring_modulator') => path.join(root, `pic/devices/${dev}/result/${dev}.gds`);

test('有 layout_redraw：违例数与重画时间；0 个违例是 checked / total 0', async () => {
    const root = workspace({
        'pic/devices/ring_modulator/task.json': TASK, 'pic/devices/ring_modulator/result/ring_modulator.gds': 'x',
        'pic/devices/ring_modulator/result/ring_modulator.json': { layout_redraw: { stage: 'gds', built: '2026-12-10T01:02:03Z', drc_violations: 3 } },
        'pic/devices/ring_filter/task.json': { template: 'ring_filter' }, 'pic/devices/ring_filter/result/ring_filter.gds': 'x',
        'pic/devices/ring_filter/result/ring_filter.json': { layout_redraw: { drc_violations: 0 } },
    });
    assert.deepEqual(await readRingFlowCheck(gds(root)), { state: 'checked', json: gds(root).replace(/\.gds$/, '.json'), total: 3, at: '2026-12-10T01:02:03Z' });
    assert.deepEqual(await readRingFlowCheck(gds(root, 'ring_filter')), { state: 'checked', json: gds(root, 'ring_filter').replace(/\.gds$/, '.json'), total: 0 });
});

test('明细：layout_redraw.violations 有就带上（字段名转驼峰），没有就不带', async () => {
    const root = workspace({
        'pic/devices/ring_modulator/task.json': TASK, 'pic/devices/ring_modulator/result/ring_modulator.gds': 'x',
        'pic/devices/ring_modulator/result/ring_modulator.json': { layout_redraw: { drc_violations: 4, violations: [{ layer: 'M2', rule: 'width', min_nm: 600, count: 3 }, { layer: 'WG', rule: 'space', count: 1 }, 'bad'] } },
    });
    const c = await readRingFlowCheck(gds(root));
    assert.deepEqual(c?.violations, [{ layer: 'M2', rule: 'width', minNm: 600, count: 3 }, { layer: 'WG', rule: 'space', minNm: undefined, count: 1 }]);
});

test('没有 result json / 没有 layout_redraw / 违例数不是非负整数：未检查，不是 0', async () => {
    const root = workspace({
        'pic/devices/ring_modulator/task.json': TASK, 'pic/devices/ring_modulator/result/ring_modulator.gds': 'x',
        'pic/devices/ring_filter/task.json': { template: 'ring_filter' }, 'pic/devices/ring_filter/result/ring_filter.gds': 'x',
        'pic/devices/ring_filter/result/ring_filter.json': { geometry: {} },
    });
    assert.deepEqual(await readRingFlowCheck(gds(root)), { state: 'unchecked', json: gds(root).replace(/\.gds$/, '.json') });
    assert.equal((await readRingFlowCheck(gds(root, 'ring_filter')))?.state, 'unchecked');
    for (const bad of [null, '3', -1, 1.5]) {
        fs.writeFileSync(gds(root, 'ring_filter').replace(/\.gds$/, '.json'), JSON.stringify({ layout_redraw: { drc_violations: bad } }));
        assert.equal((await readRingFlowCheck(gds(root, 'ring_filter')))?.state, 'unchecked', String(bad));
    }
    fs.writeFileSync(gds(root, 'ring_filter').replace(/\.gds$/, '.json'), '{broken');
    assert.equal((await readRingFlowCheck(gds(root, 'ring_filter')))?.state, 'unchecked');
});

test('不是 pic 模板 GDS 的返回 undefined：别的目录、template 不是 ring_*、没有 task.json', async () => {
    const root = workspace({
        'pic/devices/y_splitter/task.json': { template: 'y_splitter' }, 'pic/devices/y_splitter/result/y_splitter.gds': 'x',
        'pic/devices/notask/result/notask.gds': 'x',
        'analog/afe/result/a.gds': 'x', 'free.gds': 'x',
        'pic/devices/ring_modulator/task.json': TASK, 'pic/devices/ring_modulator/other/ring_modulator.gds': 'x',
    });
    for (const rel of ['pic/devices/y_splitter/result/y_splitter.gds', 'pic/devices/notask/result/notask.gds', 'analog/afe/result/a.gds', 'free.gds', 'pic/devices/ring_modulator/other/ring_modulator.gds']) {
        assert.equal(await readRingFlowCheck(path.join(root, rel)), undefined, rel);
    }
});
