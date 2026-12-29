import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { MAX_DEVICE_BLOCKS, SchModule, supplyKind } from '../common/schematic-protocol';
import { deviceSymbol, parseSpiceHierarchy } from './spice-schematic';

//：叶子电路里的器件按类型映射到电路符号；识别差分对 / 电流镜；映射不到、太多时回落。
// 期望值都是按网表手工数出来的，不是从被测代码里推的。

const tmp = () => fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'lf-spice-sch-'));

async function parse(netlist: string): Promise<{ [id: string]: SchModule }> {
    const dir = tmp();
    try {
        const file = path.join(dir, 't.cir');
        fs.writeFileSync(file, netlist);
        return (await parseSpiceHierarchy(file)).design.modules;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/** Cherry-Hooper 差分级（analog/afe/drv/drv_ch.lib.cir 的 ch_n，sg13g2 的 MOS 是 PDK 子电路） */
const CH_N = `.subckt ch_n inp inn outp outn vdd vss vb
+ wi=8u ngi=8 w2=8u ng2=8 wt=16u ngt=16 r1=200 rf=300 rl=150 lp=80p rser=2
XM1p xn inp tail1 vss sg13_lv_nmos w=wi l=0.13u ng=ngi
XM1n xp inn tail1 vss sg13_lv_nmos w=wi l=0.13u ng=ngi
XMt1 tail1 vb vss vss sg13_lv_nmos w=wt l=0.26u ng=ngt
R1p vdd xn r1
R1n vdd xp r1
XM3p outp xn tail2 vss sg13_lv_nmos w=w2 l=0.13u ng=ng2
XM3n outn xp tail2 vss sg13_lv_nmos w=w2 l=0.13u ng=ng2
XMt2 tail2 vb vss vss sg13_lv_nmos w=wt l=0.26u ng=ngt
Rfp outp xn rf
Rfn outn xp rf
RLp vdd la rl
Lp1 la lb lp
Rsp lb outp rser
.ends ch_n
`;

test('#467 符号映射：PDK 的 X 实例、M / Q 的 .model 类型、无源器件和源', () => {
    const cases: Array<[string, string | undefined, number, string | undefined]> = [
        ['x', 'sg13_lv_nmos', 4, 'nmos'],
        ['x', 'sg13_hv_pmos', 4, 'pmos'],
        ['x', 'sky130_fd_pr__nfet_01v8', 4, 'nmos'],
        ['x', 'sky130_fd_pr__pfet_01v8', 4, 'pmos'],
        ['x', 'sg13g2_npn13g2', 4, 'npn'],
        ['x', 'sg13_lv_pmos', 3, undefined], // 节点数不对
        ['x', 'sg13_xyz', 2, undefined],
        ['x', 'rsil', 3, 'res'],
        ['x', 'cap_cmim', 2, 'cap'],
        ['x', 'sky130_fd_pr__diode_pw2nd_05v5', 2, 'diode'],
        ['m', 'cmosn', 4, 'nmos'],
        ['m', 'cmosp', 4, 'pmos'],
        ['m', 'mystery', 4, undefined],
        ['q', 'qn', 3, undefined],
        ['d', 'x', 2, 'diode'],
        ['r', undefined, 2, 'res'],
        ['c', undefined, 2, 'cap'],
        ['l', undefined, 2, 'ind'],
        ['v', undefined, 2, 'vsource'],
        ['i', undefined, 2, 'isource'],
        ['e', undefined, 4, undefined],
        ['b', undefined, 2, undefined],
    ];
    for (const [kind, model, count, want] of cases) {
        assert.equal(deviceSymbol(kind, model, count), want, `${kind} ${model} ${count}`);
    }
    // .model 声明的类型优先于名字
    const types = new Map([['m1', 'pmos'], ['qa', 'pnp'], ['qb', 'npn'], ['mn', 'nmos']]);
    assert.equal(deviceSymbol('m', 'm1', 4, types), 'pmos');
    assert.equal(deviceSymbol('m', 'mn', 4, types), 'nmos');
    assert.equal(deviceSymbol('q', 'qa', 3, types), 'pnp');
    assert.equal(deviceSymbol('q', 'qb', 3, types), 'npn');
});

test('#467 电源在上、地在下：supplyKind', () => {
    for (const n of ['vdd', 'VDD', 'vdda', 'vcc', 'vpwr', 'vpb']) {
        assert.equal(supplyKind(n), 'power', n);
    }
    for (const n of ['0', 'gnd', 'GND!', 'vss', 'avss', 'vnb', 'sub']) {
        assert.equal(supplyKind(n), 'ground', n);
    }
    for (const n of ['vb', 'tail1', 'out', 'vref']) {
        assert.equal(supplyKind(n), undefined, n);
    }
});

test('#467 ch_n：两对差分对各带尾电流管，叶子电路按模拟方式排版', async () => {
    const mods = await parse(CH_N);
    const m = mods['ch_n'];
    assert.deepEqual(m.deviceLayout, { mode: 'analog' });
    const sym = Object.fromEntries(m.instances.map(i => [i.name, mods[i.module].symbol]));
    assert.deepEqual(sym, {
        XM1p: 'nmos', XM1n: 'nmos', XMt1: 'nmos', R1p: 'res', R1n: 'res', XM3p: 'nmos', XM3n: 'nmos', XMt2: 'nmos',
        Rfp: 'res', Rfn: 'res', RLp: 'res', Lp1: 'ind', Rsp: 'res',
    });
    assert.deepEqual(m.analog!.groups, [
        { kind: 'diffpair', members: ['XM1p', 'XM1n'], tail: 'XMt1' },
        { kind: 'diffpair', members: ['XM3p', 'XM3n'], tail: 'XMt2' },
    ]);
    const xm1p = m.analog!.devices.find(d => d.inst === 'XM1p')!;
    assert.deepEqual(xm1p.pins, { d: 'xn', g: 'inp', s: 'tail1', b: 'vss' });
    assert.equal(xm1p.detail, 'sg13_lv_nmos');
    assert.equal(m.analog!.devices.find(d => d.inst === 'R1p')!.detail, 'r1');
});

test('#467 电流镜：参考管（栅漏相连）在前，镜像管在后；尾电流管是镜像管时归电流镜，差分对没有尾', async () => {
    const mods = await parse(`.subckt ota inp inn out ib vdd vss
XMref ib ib vss vss sg13_lv_nmos w=4u l=1u
XMtail tail ib vss vss sg13_lv_nmos w=8u l=1u
XM1 d1 inp tail vss sg13_lv_nmos w=4u l=1u
XM2 out inn tail vss sg13_lv_nmos w=4u l=1u
XM3 d1 d1 vdd vdd sg13_lv_pmos w=4u l=1u
XM4 out d1 vdd vdd sg13_lv_pmos w=4u l=1u
.ends ota
`);
    const m = mods['ota'];
    assert.deepEqual(m.analog!.groups, [
        { kind: 'mirror', members: ['XMref', 'XMtail'] },
        { kind: 'mirror', members: ['XM3', 'XM4'] },
        { kind: 'diffpair', members: ['XM1', 'XM2'] },
    ]);
});

test('#467 不是差分对 / 电流镜的不认：源接电源、栅相同、参数不同、三个共源、没有参考管', async () => {
    const mods = await parse(`.subckt neg a b c d e f vdd vss
* 源在地上的两个管子不是差分对（也不是镜：没有二极管接法的参考管）
XA da ga vss vss sg13_lv_nmos w=1u l=1u
XB db gb vss vss sg13_lv_nmos w=1u l=1u
* 共栅不是差分对
XC dc gc tc vss sg13_lv_nmos w=1u l=1u
XD dd gc tc vss sg13_lv_nmos w=1u l=1u
* 参数不同
XE de ge te vss sg13_lv_nmos w=1u l=1u
XF df gf te vss sg13_lv_nmos w=2u l=1u
* 三个管子共源
XG dg1 gg1 tg vss sg13_lv_nmos w=1u l=1u
XH dh1 gh1 tg vss sg13_lv_nmos w=1u l=1u
XI di1 gi1 tg vss sg13_lv_nmos w=1u l=1u
.ends neg
`);
    assert.deepEqual(mods['neg'].analog!.groups, []);
});

test('#467 BJT 的差分对和镜；M 的类型取 .model', async () => {
    const mods = await parse(`.model qn npn
.model mp pmos
.model mn nmos
.subckt bjt inp inn o1 o2 vdd vss
Q1 o1 inp e vss qn
Q2 o2 inn e vss qn
M1 x x vdd vdd mp
M2 y x vdd vdd mp
M3 z w vss vss mn
.ends bjt
`);
    const m = mods['bjt'];
    const sym = Object.fromEntries(m.instances.map(i => [i.name, mods[i.module].symbol]));
    assert.deepEqual(sym, { Q1: 'npn', Q2: 'npn', M1: 'pmos', M2: 'pmos', M3: 'nmos' });
    assert.deepEqual(m.analog!.groups, [
        { kind: 'mirror', members: ['M1', 'M2'] },
        { kind: 'diffpair', members: ['Q1', 'Q2'] },
    ]);
});

test('#467 有器件映射不到符号：整个电路回落成通用方块并给出原因', async () => {
    const mods = await parse(`.subckt amp in out vdd vss
M1 out in vss vss mystery
R1 vdd out 1k
E1 a b out vss 2
.ends amp
`);
    const m = mods['amp'];
    assert.deepEqual(m.deviceLayout, { mode: 'blocks', reason: 'unmapped', detail: 'M1 (mystery)' });
    assert.equal(m.analog, undefined);
    assert.equal(m.instances.length, 3, '通用方块仍然画出每个器件');
});

test('#467 器件数超过 MAX_DEVICE_BLOCKS：一个都不画，只给数量', async () => {
    const lines = Array.from({ length: MAX_DEVICE_BLOCKS + 1 }, (_, i) => `R${i} n${i} n${i + 1} 1k`);
    const mods = await parse(`.subckt big a b\n${lines.join('\n')}\n.ends big\n`);
    const m = mods['big'];
    assert.deepEqual(m.deviceLayout, { mode: 'blocks', reason: 'too-many', count: MAX_DEVICE_BLOCKS + 1 });
    assert.equal(m.instances.length, 0);
    assert.equal(m.logicCells, MAX_DEVICE_BLOCKS + 1);
    assert.equal(m.analog, undefined);

    const exact = await parse(`.subckt ok a b\n${lines.slice(0, MAX_DEVICE_BLOCKS).join('\n')}\n.ends ok\n`);
    assert.deepEqual(exact['ok'].deviceLayout, { mode: 'analog' });
    assert.equal(exact['ok'].instances.length, MAX_DEVICE_BLOCKS);
});

//：非叶子电路里与子电路实例并列的裸器件也画成符号，和子电路块同一层、同一张图。
const MIXED = `.subckt leaf a b
R1 a b 1k
.ends leaf
.subckt parent a b vss
Xl a m leaf
R2 m b 2k
C1 b vss 1p
.ends parent
`;

test('#468 非叶子电路：裸器件和子电路实例并列，器件有符号、连在同一个网络上，deviceLayout 是 mixed', async () => {
    const mods = await parse(MIXED);
    const p = mods['parent'];
    assert.deepEqual(p.deviceLayout, { mode: 'mixed' });
    assert.equal(p.logicCells, 2);
    assert.deepEqual(p.instances.map(i => i.name), ['Xl', 'R2', 'C1']);
    assert.equal(mods[p.instances[0].module].id, 'leaf');
    assert.deepEqual(p.instances.slice(1).map(i => mods[i.module].symbol), ['res', 'cap']);
    assert.deepEqual(p.analog!.devices.map(d => [d.inst, d.symbol, d.pins, d.detail]), [
        ['R2', 'res', { p: 'm', n: 'b' }, '2k'],
        ['C1', 'cap', { p: 'b', n: 'vss' }, '1p'],
    ]);
    assert.deepEqual(p.analog!.groups, []);
    // 网络 m：子电路实例 Xl 的引脚 b 和电阻 R2 的 p 脚；网络 b：本模块端口 b、R2 的 n 脚、电容 C1 的 p 脚
    const ends = (net: string) => new Set(p.edges.filter(e => e.net === net).flatMap(e => [e.from, e.to]).map(x => `${x.inst ?? ''}.${x.port}`));
    assert.deepEqual(ends('m'), new Set(['Xl.b', 'R2.p']));
    assert.deepEqual(ends('b'), new Set(['.b', 'R2.n', 'C1.p']));
    assert.deepEqual(mods['leaf'].deviceLayout, { mode: 'analog' });
});

test('#468 纯层级（没有裸器件）的电路和只有器件的叶子电路不变', async () => {
    const mods = await parse(`.subckt leaf a b
R1 a b 1k
.ends leaf
.subckt pure a b
Xl1 a m leaf
Xl2 m b leaf
.ends pure
`);
    assert.equal(mods['pure'].deviceLayout, undefined);
    assert.equal(mods['pure'].analog, undefined);
    assert.equal(mods['pure'].logicCells, 0);
    assert.deepEqual(mods['leaf'].deviceLayout, { mode: 'analog' });
});

test('#468 非叶子电路的裸器件数超过 MAX_DEVICE_BLOCKS：器件只计数不画，子电路块照旧；恰好等于上限时仍然画', async () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `R${i} n${i} n${i + 1} 1k`).join('\n');
    const over = (await parse(`.subckt leaf a b\nR1 a b 1k\n.ends leaf\n.subckt big a b\nXl a b leaf\n${lines(MAX_DEVICE_BLOCKS + 1)}\n.ends big\n`))['big'];
    assert.deepEqual(over.deviceLayout, { mode: 'mixed', reason: 'too-many', count: MAX_DEVICE_BLOCKS + 1 });
    assert.equal(over.analog, undefined);
    assert.deepEqual(over.instances.map(i => i.name), ['Xl']);
    assert.equal(over.logicCells, MAX_DEVICE_BLOCKS + 1);
    assert.deepEqual(over.edges.map(e => e.net).sort(), ['a', 'b']);
    assert.ok(over.edges.every(e => [e.from, e.to].every(x => !x.inst || x.inst === 'Xl')), '没画的器件不进连线');

    const exact = (await parse(`.subckt leaf a b\nR1 a b 1k\n.ends leaf\n.subckt ok a b\nXl a b leaf\n${lines(MAX_DEVICE_BLOCKS)}\n.ends ok\n`))['ok'];
    assert.deepEqual(exact.deviceLayout, { mode: 'mixed' });
    assert.equal(exact.analog!.devices.length, MAX_DEVICE_BLOCKS);
    assert.equal(exact.instances.length, MAX_DEVICE_BLOCKS + 1);
});

test('#468 非叶子电路里映射不到符号的器件（受控源、没定义的子电路）单独画成通用方块，不拖累别的器件', async () => {
    const mods = await parse(`.subckt leaf a b
R1 a b 1k
.ends leaf
.subckt parent a b
Xl a m leaf
R2 m b 2k
E1 b 0 m 0 2
Xext a b extmacro
.ends parent
`);
    const p = mods['parent'];
    assert.deepEqual(p.deviceLayout, { mode: 'mixed', unmapped: 'E1 (VCVS)' });
    assert.deepEqual(p.analog!.devices.map(d => d.inst), ['R2']);
    assert.deepEqual(p.instances.map(i => i.name), ['Xl', 'R2', 'E1', 'Xext']);
    assert.equal(mods[p.instances[2].module].symbol, undefined);
    assert.equal(mods[p.instances[3].module].symbol, undefined);
    assert.ok(p.edges.some(e => [e.from, e.to].some(x => x.inst === 'E1')), '通用方块也连线');
    // 叶子电路里有映射不到的器件，仍然整体回落成方块
    const leaf = (await parse(`.subckt l a b\nR1 a b 1k\nE1 b 0 a 0 2\n.ends l\n`))['l'];
    assert.deepEqual(leaf.deviceLayout, { mode: 'blocks', reason: 'unmapped', detail: 'E1 (VCVS)' });
    assert.equal(leaf.analog, undefined);
});

test('#468 testbench 顶层：被测子电路和电源、负载并列，电源画成符号', async () => {
    const mods = await parse(`tb
.subckt dut in out vdd vss
M1 out in vss vss nm
RL vdd out 1k
.ends dut
.model nm nmos
Xd in out vdd 0 dut
VDD vdd 0 1.2
VIN in 0 dc 0.6 ac 1
CL out 0 1p
.end
`);
    const top = Object.values(mods).find(m => m.id.startsWith('(top)'))!;
    assert.deepEqual(top.deviceLayout, { mode: 'mixed' });
    assert.deepEqual(top.instances.map(i => i.name), ['Xd', 'VDD', 'VIN', 'CL']);
    assert.deepEqual(top.analog!.devices.map(d => d.symbol), ['vsource', 'vsource', 'cap']);
    assert.equal(top.logicCells, 3);
    assert.deepEqual(mods['dut'].deviceLayout, { mode: 'analog' });
});

test('#467 平铺的晶体管级 testbench：电源、负载、被测管都在一个模块里，源有符号', async () => {
    const mods = await parse(`cs amp
.model nm nmos
VDD vdd 0 1.2
VIN in 0 dc 0.6 ac 1
M1 out in 0 0 nm w=1u l=0.18u
RL vdd out 10k
CL out 0 1p
.end
`);
    const top = Object.values(mods).find(m => m.id.startsWith('(top)'))!;
    assert.deepEqual(top.deviceLayout, { mode: 'analog' });
    const sym = Object.fromEntries(top.instances.map(i => [i.name, mods[i.module].symbol]));
    assert.deepEqual(sym, { VDD: 'vsource', VIN: 'vsource', M1: 'nmos', RL: 'res', CL: 'cap' });
    const vin = top.analog!.devices.find(d => d.inst === 'VIN')!;
    assert.deepEqual(vin.pins, { p: 'in', n: '0' });
    assert.equal(vin.detail, 'dc 0.6 ac 1');
});
