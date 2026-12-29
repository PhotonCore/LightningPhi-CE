import { strict as assert } from 'assert';
import { test } from 'node:test';
import * as protocol from './pds-protocol';
import { CELL_TEMPLATES, PdsSolver, taskFromSpec } from './pds-protocol';

// LightningPDS 公开版协议（只含参数化部分）；本文件不 import 任何商业侧文件，导出树里可以直接带上

const spec = { schema: 2 as const, name: 's', cells: [], platform: { min_feature_nm: 120, band_nm: [1500, 1600] as [number, number] } };

test('taskFromSpec：一律是参数化 / gdsfactory 任务，不带任何其它方法的配置段', () => {
    for (const type of ['y_splitter', 'mmi1x2', 'ring', 'grating', 'my_custom_block']) {
        const t = taskFromSpec({ type }, spec, 'pic/spec/s.pic.json');
        assert.deepEqual([t.method, t.solver, t.device, t.cell, t.spec], ['parametric', 'gdsfactory', type, type, 'pic/spec/s.pic.json'], type);
        assert.deepEqual(t.params, {}, type);
        assert.ok(!('adjoint' in t), type);
    }
});

test('taskFromSpec：模板取 CELL_TEMPLATES，没有模板的类型 template 留空；约束取平台', () => {
    assert.equal(taskFromSpec({ type: 'mmi1x2' }, spec, 'x').template, CELL_TEMPLATES.mmi1x2);
    assert.equal(taskFromSpec({ type: 'y_splitter' }, spec, 'x').template, undefined);
    assert.deepEqual(taskFromSpec({ type: 'mmi1x2' }, spec, 'x').constraints, { min_feature_nm: 120, band_nm: [1500, 1600] });
});

test('taskFromSpec：FOM 变成目标，*_paper_ref / *_impl 这类记录值不算', () => {
    const t = taskFromSpec({ type: 'ring', fom: { q_loaded: 4000, il_db_max: 0.5, q_loaded_paper_ref: 1, il_impl: 2 } }, spec, 'x');
    assert.deepEqual(t.objectives.map(o => [o.id, o.op, o.value, o.source]), [['q_loaded', '>=', 4000, 'spec'], ['il_db_max', '<=', 0.5, 'spec']]);
});

test('公开版协议里没有逆向设计的东西：不导出判定函数、运行记录与运行接口', () => {
    const names = Object.keys(protocol);
    for (const gone of ['adjointSupport', 'defaultAdjoint', 'runMismatch', 'isPdsRunRecord', 'PDS_RUN_FILE']) {
        assert.ok(!names.includes(gone), gone);
    }
});

test('PdsSolver：kind 是开放的字符串（扩展登记自己的求解器），gdsfactory 求解器是 parametric', () => {
    const own: PdsSolver = { id: 'gdsfactory', label: 'gdsfactory parametric', kind: 'parametric', methods: ['parametric', 'circuit'], state: 'ready' };
    const other: PdsSolver = { id: 'x', label: 'x', kind: 'whatever', methods: ['whatever'], state: 'planned' };
    assert.equal(own.kind, 'parametric');
    assert.equal(other.methods[0], 'whatever');
});
