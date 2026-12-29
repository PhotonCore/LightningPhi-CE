import { describe, it } from 'node:test';
import * as assert from 'assert';
import { SchAnalog, SchAnalogDevice, SchSymbol } from '../../common/schematic-protocol';
import { SchEdge } from '../../common/schematic-protocol';
import { buildAnalog, mixedEdges } from './analog-layout';
import { railPrims, shapeOf, shortDetail, DETAIL_MAX } from './analog-symbols';

const dev = (inst: string, symbol: SchSymbol, pins: Record<string, string>, detail?: string): SchAnalogDevice => ({ inst, symbol, pins, detail });
const mos = (inst: string, symbol: 'nmos' | 'pmos', d: string, g: string, s: string, b: string) => dev(inst, symbol, { d, g, s, b }, 'sg13_lv_nmos');

// 5T OTA：电流镜负载 + 差分对 + 尾管，外加一个独立电阻
const ota: SchAnalog = {
    devices: [
        mos('M1', 'nmos', 'x', 'inp', 'tail', 'vss'),
        mos('M2', 'nmos', 'out', 'inn', 'tail', 'vss'),
        mos('Mt', 'nmos', 'tail', 'vb', 'vss', 'vss'),
        mos('M3', 'pmos', 'x', 'x', 'vdd', 'vdd'),
        mos('M4', 'pmos', 'out', 'x', 'vdd', 'vdd'),
        dev('R1', 'res', { p: 'out', n: 'vss' }, '1k'),
    ],
    groups: [
        { kind: 'mirror', members: ['M3', 'M4'] },
        { kind: 'diffpair', members: ['M1', 'M2'], tail: 'Mt' },
    ],
};

describe('symbol shapes', () => {
    it('puts NMOS drain on top, source at the bottom, gate on the west side', () => {
        const s = shapeOf({ symbol: 'nmos', labelW: 40 });
        assert.strictEqual(s.pins.d.side, 'N');
        assert.strictEqual(s.pins.s.side, 'S');
        assert.strictEqual(s.pins.g.side, 'W');
        assert.ok(s.pins.d.y < s.pins.s.y);
    });

    it('puts PMOS source on top (power side) and drain at the bottom', () => {
        const s = shapeOf({ symbol: 'pmos', labelW: 40 });
        assert.ok(s.pins.s.y < s.pins.d.y);
        assert.strictEqual(s.pins.s.side, 'N');
    });

    it('uses c / b / e pins for BJTs', () => {
        for (const symbol of ['npn', 'pnp'] as const) {
            const s = shapeOf({ symbol, labelW: 40 });
            assert.deepStrictEqual(Object.keys(s.pins).sort(), ['b', 'c', 'e']);
        }
    });

    it('draws two-terminal devices vertically by default and on the signal line when horizontal', () => {
        for (const symbol of ['res', 'cap', 'ind', 'diode', 'vsource', 'isource'] as const) {
            const v = shapeOf({ symbol, labelW: 30 });
            const [a, b] = Object.values(v.pins);
            assert.strictEqual(a.x, b.x, symbol);
            if (symbol === 'vsource' || symbol === 'isource') {
                continue; // 源始终立着画
            }
            const h = shapeOf({ symbol, labelW: 30, horizontal: true });
            const [c, d] = Object.values(h.pins);
            assert.strictEqual(c.y, d.y, symbol);
            assert.notStrictEqual(c.x, d.x, symbol);
        }
    });

    it('flip mirrors the gate to the east side', () => {
        const s = shapeOf({ symbol: 'nmos', labelW: 40, flip: true });
        assert.strictEqual(s.pins.g.side, 'E');
    });

    it('shortens long model names but keeps short ones', () => {
        assert.strictEqual(shortDetail('1k'), '1k');
        assert.strictEqual(shortDetail('x'.repeat(40)).length, DETAIL_MAX);
    });

    it('draws supply stubs outward from the pin: power gets a bar, ground gets three', () => {
        const up = railPrims({ x: 10, y: 10 }, 'N', 'power');
        assert.ok(up.end.y < 10);
        assert.strictEqual(up.prims.length, 2);
        const down = railPrims({ x: 10, y: 10 }, 'S', 'ground');
        assert.ok(down.end.y > 10);
        assert.strictEqual(down.prims.length, 4);
    });
});

describe('analog clusters', () => {
    const model = buildAnalog(ota, ['inp', 'inn', 'out', 'vb', 'vdd', 'vss'], new Map());

    it('groups the mirror and the diff pair (with its tail) and leaves the resistor alone', () => {
        const byKind = (k: string) => model.clusters.filter(c => c.kind === k);
        assert.strictEqual(byKind('mirror').length, 1);
        assert.strictEqual(byKind('diffpair').length, 1);
        assert.strictEqual(byKind('device').length, 1);
        assert.deepStrictEqual(byKind('diffpair')[0].parts.map(p => p.inst).sort(), ['M1', 'M2', 'Mt']);
        assert.deepStrictEqual(byKind('mirror')[0].parts.map(p => p.inst).sort(), ['M3', 'M4']);
    });

    it('draws the two members of a pair mirrored about the vertical axis', () => {
        const c = model.clusters.find(x => x.kind === 'diffpair')!;
        const [a, b] = ['M1', 'M2'].map(i => c.parts.find(p => p.inst === i)!);
        assert.strictEqual(a.y, b.y);
        const mid = c.w / 2;
        assert.ok(Math.abs((a.x + a.w / 2 + b.x + b.w / 2) / 2 - mid) < 1, 'centred');
        assert.strictEqual(a.shape.pins.g.side, 'W');
        assert.strictEqual(b.shape.pins.g.side, 'E');
    });

    it('puts the mirror reference and copy side by side with their gates facing each other', () => {
        const c = model.clusters.find(x => x.kind === 'mirror')!;
        const [r, k] = ['M3', 'M4'].map(i => c.parts.find(p => p.inst === i)!);
        assert.strictEqual(r.y, k.y);
        assert.ok(r.x < k.x);
        assert.strictEqual(r.shape.pins.g.side, 'E');
        assert.strictEqual(k.shape.pins.g.side, 'W');
    });

    it('keeps tail power / ground on the supply side: pmos above, nmos below', () => {
        const nm = model.clusters.find(x => x.kind === 'diffpair')!;
        const mt = nm.parts.find(p => p.inst === 'Mt')!;
        assert.ok(mt.y > nm.parts.find(p => p.inst === 'M1')!.y);
        const pm = model.clusters.find(x => x.kind === 'mirror')!;
        assert.strictEqual(pm.parts[0].pins.s.supply, 'power');
        assert.strictEqual(mt.pins.s.supply, 'ground');
    });

    it('exposes only signal pins as cluster ports and never a supply net', () => {
        for (const c of model.clusters) {
            for (const p of c.ports) {
                assert.ok(!/^(vdd|vss)$/.test(p.net), `${c.id}:${p.key}`);
                assert.ok(p.x >= 0 && p.x <= c.w && p.y >= 0 && p.y <= c.h, `${c.id}:${p.key} inside the cluster box`);
            }
        }
    });

    it('connects every signal net with at least two ends, including the circuit ports', () => {
        const net = (n: string) => model.nets.find(x => x.net === n);
        assert.ok(net('inp')!.ends.some(e => !e.cluster && e.key === 'inp'));
        assert.ok(net('out')!.ends.filter(e => e.cluster).length >= 3, 'M2 drain, M4 drain, R1');
        assert.ok(model.nets.every(n => !/^(vdd|vss)$/.test(n.net)));
    });

    it('does not group a tail whose source node has other connections', () => {
        const extra: SchAnalog = { ...ota, devices: [...ota.devices, dev('R2', 'res', { p: 'tail', n: 'vss' }, '5k')] };
        const m = buildAnalog(extra, ['inp', 'inn', 'out', 'vb'], new Map());
        const pair = m.clusters.find(c => c.kind === 'diffpair')!;
        assert.deepStrictEqual(pair.parts.map(p => p.inst).sort(), ['M1', 'M2']);
        assert.ok(m.clusters.some(c => c.parts.some(p => p.inst === 'Mt')));
    });

    it('draws a group of three or more members as singles', () => {
        const three: SchAnalog = {
            devices: [mos('A', 'nmos', 'a', 'a', 'vss', 'vss'), mos('B', 'nmos', 'b', 'a', 'vss', 'vss'), mos('C', 'nmos', 'c', 'a', 'vss', 'vss')],
            groups: [{ kind: 'mirror', members: ['A', 'B', 'C'] }],
        };
        const m = buildAnalog(three, [], new Map());
        assert.strictEqual(m.clusters.length, 3);
        assert.ok(m.clusters.every(c => c.kind === 'device'));
    });
});

describe('mixed level wiring', () => {
    const edge = (net: string, from: [string | undefined, string], to: [string | undefined, string]): SchEdge =>
        ({ from: { inst: from[0], port: from[1] }, to: { inst: to[0], port: to[1] }, width: 1, viaLogic: false, net });
    const rank = (e: { inst?: string }) => (e.inst ? 2 : 0);
    const small: SchAnalog = {
        devices: [dev('R1', 'res', { p: 'a', n: 'b' }, '1k'), dev('R2', 'res', { p: 'b', n: 'vss' }, '2k')],
        groups: [],
    };
    const clusters = buildAnalog(small, [], new Map()).clusters;

    it('moves device pins onto the cluster ports and keeps subcircuit pins and module ports as they are', () => {
        const out = mixedEdges([
            edge('a', [undefined, 'a'], ['Xs', 'in']),
            edge('a', [undefined, 'a'], ['R1', 'p']),
            edge('b', ['R1', 'n'], ['R2', 'p']),
        ], clusters, rank);
        assert.deepStrictEqual(out.map(e => [e.net, e.from.inst ?? '', e.from.port, e.to.inst ?? '', e.to.port]), [
            ['a', '', 'a', 'Xs', 'in'],
            ['a', '', 'a', 'dev:R1', 'R1.p'],
            ['b', 'dev:R1', 'R1.n', 'dev:R2', 'R2.p'],
        ]);
    });

    it('drops device pins on supply nets (they are drawn as stubs) and leaves nets without devices untouched', () => {
        const untouched = edge('x', ['Xs', 'o'], ['Xt', 'i']);
        const out = mixedEdges([edge('vss', [undefined, 'vss'], ['R2', 'n']), edge('vss', [undefined, 'vss'], ['Xs', 'vss']), untouched], clusters, rank);
        assert.deepStrictEqual(out.map(e => [e.net, e.from.inst ?? '', e.to.inst ?? '']), [['vss', '', 'Xs'], ['x', 'Xs', 'Xt']]);
        assert.strictEqual(out[1], untouched);
    });

    it('chooses the driver by rank, and does not wire two ports of the same cluster to each other', () => {
        const mirror: SchAnalog = {
            devices: [mos('M1', 'nmos', 'ref', 'ref', 'vss', 'vss'), mos('M2', 'nmos', 'o', 'ref', 'vss', 'vss')],
            groups: [{ kind: 'mirror', members: ['M1', 'M2'] }],
        };
        const cl = buildAnalog(mirror, [], new Map()).clusters;
        assert.strictEqual(cl.length, 1);
        // 参考管的栅和漏都落在簇的 ref 端口上：和 Xb 连成一条线，而不是簇连簇
        const out = mixedEdges([edge('ref', ['Xb', 'o'], ['M1', 'd']), edge('ref', ['Xb', 'o'], ['M1', 'g']), edge('ref', ['Xb', 'o'], ['M2', 'g'])], cl, e => (e.inst === 'Xb' ? 1 : 2));
        assert.deepStrictEqual(out.map(e => [e.from.inst, e.from.port, e.to.inst, e.to.port]), [['Xb', 'o', cl[0].id, 'ref']]);
    });

    it('does not fold a tail into the pair when a subcircuit pin is also on its source net', () => {
        const pair: SchAnalog = { ...ota, devices: ota.devices.filter(d => d.inst !== 'R1') };
        const folded = buildAnalog(pair, [], new Map());
        assert.deepStrictEqual(folded.clusters.find(c => c.kind === 'diffpair')!.parts.map(p => p.inst).sort(), ['M1', 'M2', 'Mt']);
        const guarded = buildAnalog(pair, [], new Map(), new Set(['tail']));
        assert.deepStrictEqual(guarded.clusters.find(c => c.kind === 'diffpair')!.parts.map(p => p.inst).sort(), ['M1', 'M2']);
        assert.ok(guarded.clusters.some(c => c.parts.some(p => p.inst === 'Mt')));
    });
});
