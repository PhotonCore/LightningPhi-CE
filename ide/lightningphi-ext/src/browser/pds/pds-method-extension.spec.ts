import { strict as assert } from 'assert';
import { test } from 'node:test';
import { Emitter } from '@theia/core/lib/common/event';
import { PdsSolver, PdsTask } from '../../common/pds-protocol';
import { PdsMethodExtension, PdsMethodExtensions } from './pds-method-extension';

// LightningPDS 前端扩展点的汇总：一个扩展都没有（公开版）时界面取到的都是“没有”，有扩展时按“第一个认识的”取值。本文件不 import 商业侧文件。

const aggregate = (...exts: PdsMethodExtension[]) => {
    const a = new PdsMethodExtensions();
    (a as unknown as { provider: unknown }).provider = { getContributions: () => exts };
    return a;
};
const task = { schema: 1, device: 'd', method: 'parametric', solver: 'gdsfactory', objectives: [] } as PdsTask;
const solver = { id: 'x', label: 'x', kind: 'k', methods: [], state: 'ready' } as PdsSolver;

test('没有扩展（公开版）：什么都不认识，没有额外的运行与提示', () => {
    const a = aggregate();
    assert.equal(a.any, false);
    assert.equal(a.methodLabel('adjoint'), undefined);
    assert.equal(a.methodOfSolver('adjoint-fdfd'), undefined);
    assert.equal(a.solverBlockedReason(task, solver), undefined);
    assert.deepEqual(a.solverNote(task), []);
    assert.equal(a.renderDesign(task), undefined);
    assert.deepEqual(a.renderRuns(), []);
    assert.equal(a.hasRuns(), false);
    assert.equal(a.noLayoutHint(task), undefined);
    assert.equal(a.deviceDetail(task), undefined);
    assert.deepEqual(a.specStages(), []);
});

test('有扩展：取第一个认识的；成员可缺省；specStages 与说明节点是并集', () => {
    const a = aggregate(
        { methodLabel: m => m === 'adjoint' ? 'A' : undefined, specStages: () => ['s1'], renderRuns: () => 'r1' },
        { methodLabel: () => 'B', methodOfSolver: k => k === 'k' ? 'adjoint' : undefined, specStages: () => ['s2'], renderRuns: () => 'r2', hasRuns: () => true },
    );
    assert.equal(a.any, true);
    assert.equal(a.methodLabel('adjoint'), 'A');
    assert.equal(a.methodLabel('other'), 'B');
    assert.equal(a.methodOfSolver('k'), 'adjoint');
    assert.deepEqual(a.specStages(), ['s1', 's2']);
    assert.deepEqual(a.renderRuns(), ['r1', 'r2']);
    assert.equal(a.hasRuns(), true);
});

test('扩展的变化通知汇总到 onDidChange（connect 之后）', () => {
    const e = new Emitter<void>();
    const a = aggregate({ onDidChange: e.event });
    let n = 0;
    a.onDidChange(() => n++);
    a.connect();
    e.fire();
    assert.equal(n, 1);
});
