import { describe, it } from 'node:test';
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SchDesign } from '../../common/schematic-protocol';
import { parseSpiceHierarchy } from '../../node/spice-schematic';
import { buildGraph } from './schematic-graph';

//：非叶子电路里与子电路实例并列的裸器件，在同一层画成符号簇，连线接到簇的端口上。
// 用真实的解析器输出建图，不手写 SchDesign。

async function design(netlist: string): Promise<SchDesign> {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'lf-sch-graph-'));
    try {
        const file = path.join(dir, 't.cir');
        fs.writeFileSync(file, netlist);
        return (await parseSpiceHierarchy(file)).design;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const NETLIST = `.subckt leaf a b vdd vss
R1 a b 1k
.ends leaf
.subckt parent in out vdd vss
Xl in m vdd vss leaf
R2 m out 2k
C1 out vss 1p
Rs vdd m 5k
.ends parent
`;

const state = (top: string, hideClockReset = true) => ({ top, drill: [], expanded: new Set<string>(), hideClockReset });

describe('mixed level (subcircuit instances beside bare devices)', () => {
    it('draws the subcircuit instance and one symbol cluster per bare device in the same level', async () => {
        const g = buildGraph(await design(NETLIST), state('parent'))!;
        const self = g.level.nodes.find(n => n.self)!;
        const names = self.children!.nodes.map(n => `${n.kind}:${n.label}`).sort();
        assert.deepStrictEqual(names, ['cluster:C1', 'cluster:R2', 'cluster:Rs', 'instance:Xl']);
        // 外框 + 4 个子块
        assert.strictEqual(g.visibleBlocks, 5);
    });

    it('wires the instance pin and the resistor pins of the same net together, with no dangling ports', async () => {
        const g = buildGraph(await design(NETLIST), state('parent'))!;
        const self = g.level.nodes.find(n => n.self)!;
        const level = self.children!;
        const edgeBetween = (a: string, b: string) => level.edges.filter(e => [e.source, e.target].every(x => x.includes(a) || x.includes(b)) && e.source !== e.target);
        // 网络 m：Xl.b ↔ R2.p（还有电源电阻 Rs 的另一端）
        const m = level.edges.filter(e => e.net === 'm');
        assert.strictEqual(m.length, 2, 'Xl.b、R2.p、Rs.n 三个端点连成星形，两条线');
        const ends = new Set(m.flatMap(e => [e.sourcePort, e.targetPort]).map(p => p.slice(p.lastIndexOf('/') + 1)));
        assert.deepStrictEqual(ends, new Set(['Xl.b', 'dev:R2.R2.p', 'dev:Rs.Rs.n']));
        assert.ok(edgeBetween('Xl', 'R2').length + edgeBetween('Xl', 'Rs').length >= 1);
        // 每条线两端都是画出来的端口
        const known = new Set<string>();
        for (const n of level.nodes) {
            n.cluster?.ports.forEach(p => known.add(`${n.id}.${p.key}`));
            n.ports.forEach(p => known.add(`${n.id}.${p.name}`));
        }
        const selfPorts = self.ports.map(p => `${self.id}.${p.name}`);
        for (const e of level.edges) {
            assert.ok(known.has(e.sourcePort) || selfPorts.includes(e.sourcePort), e.sourcePort);
            assert.ok(known.has(e.targetPort) || selfPorts.includes(e.targetPort), e.targetPort);
            assert.strictEqual(e.fromWidth, 1);
            assert.strictEqual(e.toWidth, 1);
        }
    });

    it('does not wire device pins on supply nets: they are stubs inside the symbol (the toggle only affects the instance pins)', async () => {
        const g = buildGraph(await design(NETLIST), state('parent', false))!;
        const level = g.level.nodes.find(n => n.self)!.children!;
        const vss = level.edges.filter(e => e.net === 'vss');
        // vss：模块端口、Xl.vss、C1.n；C1 的引脚画成短线，所以只剩端口 ↔ Xl 一条
        assert.strictEqual(vss.length, 1);
        assert.deepStrictEqual([vss[0].sourcePort, vss[0].targetPort].map(p => p.slice(p.lastIndexOf('/') + 1)).sort(), ['Xl.vss', '=parent.vss'].sort());
        assert.ok(level.edges.every(e => !(e.net === 'vdd' && [e.sourcePort, e.targetPort].some(p => p.includes('Rs.')))), 'vdd 上 Rs 的脚不连线');
    });

    it('keeps the old picture for a module without bare devices', async () => {
        const d = await design(`.subckt leaf a b\nR1 a b 1k\n.ends leaf\n.subckt pure a b\nXl1 a m leaf\nXl2 m b leaf\n.ends pure\n`);
        const g = buildGraph(d, state('pure'))!;
        const kids = g.level.nodes.find(n => n.self)!.children!.nodes;
        assert.deepStrictEqual(kids.map(n => n.kind), ['instance', 'instance']);
    });

    it('draws a symbol-less device (undefined subcircuit) as a plain block next to the symbols', async () => {
        const g = buildGraph(await design(`.subckt leaf a b\nR1 a b 1k\n.ends leaf\n.subckt parent a b\nXl a m leaf\nR2 m b 2k\nXext m b extmacro\n.ends parent\n`), state('parent'))!;
        const kids = g.level.nodes.find(n => n.self)!.children!.nodes;
        assert.deepStrictEqual(kids.map(n => `${n.kind}:${n.label}`).sort(), ['cluster:R2', 'instance:Xext', 'instance:Xl']);
        assert.ok(kids.find(n => n.label === 'Xext')!.module!.id.startsWith('(device)'));
    });

    it('expands a mixed subcircuit in place: the nested level has its own symbols', async () => {
        const g = buildGraph(await design(`.subckt leaf a b\nR1 a b 1k\n.ends leaf\n.subckt mid a b\nXl a m leaf\nR2 m b 2k\n.ends mid\n.subckt top a b\nXm a b mid\n.ends top\n`),
            { ...state('top'), expanded: new Set(['/=top/Xm']) })!;
        const xm = g.level.nodes.find(n => n.self)!.children!.nodes.find(n => n.label === 'Xm')!;
        assert.ok(xm.expanded);
        assert.deepStrictEqual(xm.children!.nodes.map(n => `${n.kind}:${n.label}`).sort(), ['cluster:R2', 'instance:Xl']);
    });
});
