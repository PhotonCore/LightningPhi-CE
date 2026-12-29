import { strict as assert } from 'assert';
import { test } from 'node:test';
import { BASE_MODULES, FlowModule, buildFlow, flowGraphOf } from './home-flow';
import { selectCards } from './home-card';

const BASE_IDS = BASE_MODULES.map(m => m.id);
const keys = (g: ReturnType<typeof buildFlow>) => g.edges.map(e => e.key).sort();

/** 基础模块全有视图登记（公开版）时的流程图 */
test('基础装配：Agent 分两支（PDS → PIC Downstream、EIC Simulation → EIC Implementation），两支都接到 End', () => {
    const g = buildFlow(BASE_MODULES, id => BASE_IDS.includes(id));
    assert.deepEqual(g.steps, ['agent', 'pds', 'picdown', 'simulation', 'implementation']);
    assert.deepEqual(keys(g), ['agent-pds', 'agent-simulation', 'implementation-chip', 'pds-picdown', 'picdown-chip', 'simulation-implementation']);
    assert.deepEqual(g.column, { agent: 2, pds: 3, picdown: 4, simulation: 3, implementation: 4 });
    assert.equal(g.endColumn, 5);
    assert.deepEqual(g.incoming('picdown'), ['pds-picdown']);
});

test('基础模块只引用基础模块，文字里没有别的 Lightning 产品名', () => {
    for (const m of BASE_MODULES) {
        for (const id of m.after.flat()) {
            assert.ok(BASE_IDS.includes(id), `${m.id} 引用了 ${id}`);
        }
    }
    const text = JSON.stringify(BASE_MODULES) + buildFlow(BASE_MODULES, () => true).subtitle;
    assert.deepEqual(text.match(/Lightning(?!Agent|PDS)\w+/g) ?? [], []);
});

test('没有视图登记的模块不出现：缺 PDS 时 PIC Downstream 接在 Agent 后面', () => {
    const g = buildFlow(BASE_MODULES.map(m => m.id === 'picdown' ? { ...m, after: [['pds', 'agent']] } : m), id => id !== 'pds');
    assert.deepEqual(g.steps, ['agent', 'picdown', 'simulation', 'implementation']);
    assert.ok(keys(g).includes('agent-picdown'));
    assert.ok(!g.byId('pds'));
});

test('只有 Agent 时：一个步骤，直接接到 End', () => {
    const g = buildFlow(BASE_MODULES, id => id === 'agent');
    assert.deepEqual(g.steps, ['agent']);
    assert.deepEqual(keys(g), ['agent-chip']);
    assert.equal(g.endColumn, 3);
});

test('商业模块经贡献点补进：插在 Agent 与两支之间，汇合点接在两支之后；overrides 改文字', () => {
    const extra = (id: string, after: string[][], lane: 0 | 1 | 2): FlowModule => ({ ...BASE_MODULES[0], id, after, lane });
    const defs = [...BASE_MODULES, extra('mid', [['agent']], 1), extra('join', [['picdown'], ['implementation']], 1)]
        .map(m => m.id === 'pds' || m.id === 'simulation' ? { ...m, after: [['mid', 'agent']] } : m);
    const g = buildFlow(defs, () => true, { overrides: { agent: { name: 'A2' } }, subtitle: 'sub' });
    assert.deepEqual(g.steps, ['agent', 'mid', 'pds', 'picdown', 'simulation', 'implementation', 'join']);
    assert.deepEqual(g.incoming('join'), ['picdown-join', 'implementation-join']);
    assert.deepEqual(g.column, { agent: 2, mid: 3, pds: 4, picdown: 5, simulation: 4, implementation: 5, join: 6 });
    assert.equal(g.endColumn, 7);
    assert.equal(g.byId('agent')!.name, 'A2');
    assert.equal(g.subtitle, 'sub');
});

test('卡片与流程图只含有视图登记的模块；卡片按 order 排', () => {
    const registered = new Set(['agent', 'pds', 'extra']);
    const has = (m: string) => registered.has(m);
    assert.deepEqual(flowGraphOf([], has).steps, ['agent', 'pds']);
    const cards = selectCards([{ cards: [
        { id: 'c2', order: 20, module: 'extra', render: () => null },
        { id: 'c1', order: 10, module: 'gone', render: () => null },
        { id: 'c0', order: 5, render: () => null },
    ] }], has);
    assert.deepEqual(cards.map(c => c.id), ['c0', 'c2']);
});

test('基础侧的 PDS 说明是中性的参数化版图，不提逆向设计与代理模型', () => {
    const pds = BASE_MODULES.find(m => m.id === 'pds')!;
    assert.equal(pds.intro, 'Parametric device layout from open gdsfactory templates');
    assert.doesNotMatch(JSON.stringify(pds), /inverse|surrogate/i);
});
