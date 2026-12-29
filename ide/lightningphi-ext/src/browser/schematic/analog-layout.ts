import { SchAnalog, SchAnalogDevice, SchEdge, SchEndpoint, SchGroup, SchSrc, SupplyKind, supplyKind } from '../../common/schematic-protocol';
import { PartShape, Pt, Side, ShapeOptions, SymPin, isPType, isTransistor, labelWidth, shapeOf } from './analog-symbols';

/**
 * 叶子电路的模拟排版：把器件分成「簇」（单个器件，或者按固定模板排好的差分对 / 电流镜），
 * 簇之间的连线交给 elkjs 布局；电源 / 地不连线，在引脚上画短线加符号。
 * 纯计算，不依赖 DOM / React，单元测试直接跑。
 */

export interface PartPin extends SymPin {
    net: string;
    supply?: SupplyKind;
}

export interface Part {
    inst: string;
    symbol: SchDevice['symbol'];
    /** 符号框在簇里的位置和大小 */
    x: number;
    y: number;
    w: number;
    h: number;
    shape: PartShape;
    name: string;
    /** 符号旁第二行（已截短）和完整的悬停提示 */
    detail: string;
    title: string;
    src?: SchSrc;
    /** 引脚（簇坐标），只含符号上画出来的 */
    pins: { [pin: string]: PartPin };
}

type SchDevice = SchAnalogDevice;

export interface ClusterPort {
    key: string;
    x: number;
    y: number;
    side: Side;
    net: string;
}

export type ClusterKind = 'device' | 'diffpair' | 'mirror';

export interface Cluster {
    id: string;
    kind: ClusterKind;
    w: number;
    h: number;
    parts: Part[];
    /** 簇内部的连线（簇坐标），和连接点 */
    wires: Pt[][];
    dots: Pt[];
    ports: ClusterPort[];
    /** `${器件}.${引脚}` → 簇的端口 key；簇内部连着的引脚没有 */
    pinPort: { [instPin: string]: string };
    /** 差分对 / 电流镜画虚线框的范围 */
    group?: SchGroup;
}

/** 一个网络上簇的端口；cluster 为空的是电路自己的端口 */
export interface NetEnd {
    cluster?: string;
    key: string;
}

export interface AnalogNet {
    net: string;
    ends: NetEnd[];
}

export interface AnalogModel {
    clusters: Cluster[];
    nets: AnalogNet[];
}

const GAP = 28;
const MARGIN = 14;

const OUT_PIN = (d: SchDevice) => (d.symbol === 'npn' || d.symbol === 'pnp' ? 'c' : 'd');
const CTL_PIN = (d: SchDevice) => (d.symbol === 'npn' || d.symbol === 'pnp' ? 'b' : 'g');
const COM_PIN = (d: SchDevice) => (d.symbol === 'npn' || d.symbol === 'pnp' ? 'e' : 's');

function title(d: SchDevice): string {
    const nets = Object.entries(d.pins).map(([p, n]) => `${p}=${n}`).join('  ');
    return [`${d.inst} : ${d.symbol}${d.detail ? ` ${d.detail}` : ''}`, d.params !== d.detail ? d.params : undefined, nets].filter(Boolean).join('\n');
}

function makePart(d: SchDevice, opts: Omit<ShapeOptions, 'symbol' | 'labelW'>, at: Pt, src?: SchSrc, labelW?: number): Part {
    const lw = labelW ?? labelWidth(d.inst, d.detail);
    const shape = shapeOf({ ...opts, symbol: d.symbol, labelW: lw });
    const pins: { [pin: string]: PartPin } = {};
    for (const [name, p] of Object.entries(shape.pins)) {
        const net = d.pins[name];
        if (net) {
            pins[name] = { x: at.x + p.x, y: at.y + p.y, side: p.side, net, supply: supplyKind(net) };
        }
    }
    return {
        inst: d.inst, symbol: d.symbol, x: at.x, y: at.y, w: shape.w, h: shape.h, shape, name: d.inst,
        detail: d.detail ?? '', title: title(d), src, pins,
    };
}

function bulkMode(d: SchDevice): 'wired' | 'tied' {
    const b = d.pins['b'], s = d.pins['s'];
    return b && s && b !== s && (d.symbol === 'nmos' || d.symbol === 'pmos') ? 'wired' : 'tied';
}

/** 两端器件：电源 / 地在哪一端决定上下方向；不接电源 / 地的横着放（串在信号线上） */
function twoTerminalOptions(d: SchDevice): { horizontal?: boolean; vflip?: boolean } {
    const [pa, pb] = d.symbol === 'diode' ? ['a', 'k'] : ['p', 'n'];
    const top = supplyKind(d.pins[pa] ?? ''), bottom = supplyKind(d.pins[pb] ?? '');
    const sources = d.symbol === 'vsource' || d.symbol === 'isource';
    if (!top && !bottom && !sources) {
        return { horizontal: true };
    }
    // 接地的一端放下面，接电源的放上面
    const wrong = top === 'ground' || bottom === 'power';
    const right = top === 'power' || bottom === 'ground';
    return { vflip: wrong && !right };
}

class Builder {
    readonly ports: ClusterPort[] = [];
    readonly pinPort: { [k: string]: string } = {};
    readonly wires: Pt[][] = [];
    readonly dots: Pt[] = [];
    readonly parts: Part[] = [];

    constructor(readonly id: string, readonly kind: ClusterKind) { }

    add(p: Part): Part {
        this.parts.push(p);
        return p;
    }

    /** 引脚连到簇的一个端口（边界上的点）；pinAt 到端口之间画一段线 */
    toPort(p: Part, pin: string, key: string, at: Pt, side: Side, wire?: Pt[]): void {
        const pp = p.pins[pin];
        if (!pp) {
            return;
        }
        if (!this.ports.some(q => q.key === key)) {
            this.ports.push({ key, x: at.x, y: at.y, side, net: pp.net });
        }
        this.pinPort[`${p.inst}.${pin}`] = key;
        if (wire) {
            this.wires.push(wire);
        }
    }

    finish(w: number, h: number, group?: SchGroup): Cluster {
        return { id: this.id, kind: this.kind, w, h, parts: this.parts, wires: this.wires, dots: this.dots, ports: this.ports, pinPort: this.pinPort, group };
    }
}

function singleCluster(d: SchDevice, src: SchSrc | undefined): Cluster {
    const b = new Builder(`dev:${d.inst}`, 'device');
    const opts: Omit<ShapeOptions, 'symbol' | 'labelW'> = isTransistor(d.symbol)
        ? { bulk: bulkMode(d) }
        : twoTerminalOptions(d);
    const p = b.add(makePart(d, opts, { x: 0, y: 0 }, src));
    for (const [pin, pp] of Object.entries(p.pins)) {
        if (!pp.supply) {
            b.toPort(p, pin, `${d.inst}.${pin}`, pp, pp.side);
        }
    }
    return b.finish(p.w, p.h);
}

function diffPairCluster(a: SchDevice, c: SchDevice, tail: SchDevice | undefined, srcOf: (inst: string) => SchSrc | undefined, group: SchGroup): Cluster {
    const b = new Builder(`grp:${a.inst}`, 'diffpair');
    const p = isPType(a.symbol);
    const [out, ctl, com] = [OUT_PIN(a), CTL_PIN(a), COM_PIN(a)];
    const left = makePart(a, { labelWest: true, bulk: 'tied' }, { x: 0, y: 0 }, srcOf(a.inst));
    const right = makePart(c, { labelWest: true, flip: true, bulk: 'tied' }, { x: left.w + GAP, y: 0 }, srcOf(c.inst));
    const W0 = right.x + right.w;
    const pinXa = left.pins[com]?.x ?? 0, pinXb = right.pins[com]?.x ?? 0;
    const cx = (pinXa + pinXb) / 2;
    // N 型：对管在上、尾管在下；P 型相反（电源在上）
    const pairY = tail ? (p ? 88 : 0) : (p ? 28 : 0);
    const jy = tail || !p ? 74 : 14;
    left.y = right.y = pairY;
    for (const part of [left, right]) {
        for (const pin of Object.values(part.pins)) {
            pin.y += pairY;
        }
    }
    b.add(left);
    b.add(right);
    let H = tail ? 148 : 88;
    let tailPart: Part | undefined;
    if (tail) {
        const tailY = p ? 0 : 88;
        const probe = shapeOf({ symbol: tail.symbol, labelW: labelWidth(tail.inst, tail.detail), bulk: 'tied' });
        tailPart = b.add(makePart(tail, { bulk: 'tied' }, { x: cx - probe.pins[OUT_PIN(tail)].x, y: tailY }, srcOf(tail.inst)));
        H = 148;
    }
    const W = Math.max(W0, tailPart ? tailPart.x + tailPart.w : 0);
    // 公共源极 / 发射极：两个引脚拉到 jy 上并起来，再连到尾管的漏极 / 集电极（没有尾管就是簇的端口）
    const comA = left.pins[com], comB = right.pins[com];
    if (comA && comB) {
        b.wires.push([{ x: comA.x, y: comA.y }, { x: comA.x, y: jy }, { x: comB.x, y: jy }, { x: comB.x, y: comB.y }]);
        if (tailPart) {
            const t = tailPart.pins[OUT_PIN(tail!)];
            b.wires.push([{ x: cx, y: jy }, { x: cx, y: t.y }]);
            b.dots.push({ x: cx, y: jy });
        } else {
            const edge = p ? 0 : H;
            b.wires.push([{ x: cx, y: jy }, { x: cx, y: edge }]);
            b.dots.push({ x: cx, y: jy });
            b.toPort(left, com, 'com', { x: cx, y: edge }, p ? 'N' : 'S');
            b.pinPort[`${right.inst}.${com}`] = 'com';
        }
    }
    // 输入栅极在外侧，漏极在远离尾管的一侧
    b.toPort(left, ctl, `${left.inst}.${ctl}`, { x: 0, y: left.pins[ctl]?.y ?? 0 }, 'W');
    b.toPort(right, ctl, `${right.inst}.${ctl}`, { x: W, y: right.pins[ctl]?.y ?? 0 }, 'E');
    // 栅极引脚在符号框边上，簇更宽时延伸到簇边
    if (W > W0 && right.pins[ctl]) {
        b.wires.push([{ x: right.pins[ctl].x, y: right.pins[ctl].y }, { x: W, y: right.pins[ctl].y }]);
    }
    for (const part of [left, right]) {
        const o = part.pins[out];
        if (o && !o.supply) {
            b.toPort(part, out, `${part.inst}.${out}`, o, o.side);
        }
    }
    if (tailPart) {
        const tc = tailPart.pins[CTL_PIN(tail!)];
        if (tc) {
            b.toPort(tailPart, CTL_PIN(tail!), `${tail!.inst}.${CTL_PIN(tail!)}`, { x: 0, y: tc.y }, 'W', [{ x: 0, y: tc.y }, { x: tc.x, y: tc.y }]);
        }
        const ts = tailPart.pins[COM_PIN(tail!)];
        if (ts && !ts.supply) {
            b.toPort(tailPart, COM_PIN(tail!), `${tail!.inst}.${COM_PIN(tail!)}`, ts, ts.side);
        }
    }
    return b.finish(W, H, group);
}

function mirrorCluster(ref: SchDevice, copy: SchDevice, srcOf: (inst: string) => SchSrc | undefined, group: SchGroup): Cluster {
    const b = new Builder(`grp:${ref.inst}`, 'mirror');
    const p = isPType(ref.symbol);
    const [out, ctl, com] = [OUT_PIN(ref), CTL_PIN(ref), COM_PIN(ref)];
    const left = makePart(ref, { flip: true, bulk: 'tied' }, { x: 0, y: MARGIN }, srcOf(ref.inst));
    const right = makePart(copy, { bulk: 'tied' }, { x: 0, y: MARGIN }, srcOf(copy.inst));
    right.x = left.w + GAP;
    for (const pin of Object.values(right.pins)) {
        pin.x += right.x;
    }
    b.add(left);
    b.add(right);
    const W = right.x + right.w;
    const H = MARGIN * 2 + 60;
    const cx = left.w + GAP / 2;
    const gateY = MARGIN + 30;
    const lg = left.pins[ctl], rg = right.pins[ctl];
    if (lg && rg) {
        b.wires.push([{ x: lg.x, y: lg.y }, { x: rg.x, y: rg.y }]);
    }
    // 参考管的栅漏相连：从漏极拉到栅极连线的中点
    const ro = left.pins[out];
    const edgeOut = p ? H : 0;
    const rail = p ? H - 4 : 4;
    if (ro) {
        b.wires.push([{ x: ro.x, y: ro.y }, { x: ro.x, y: rail }, { x: cx, y: rail }, { x: cx, y: gateY }]);
        b.dots.push({ x: cx, y: gateY }, { x: ro.x, y: rail });
        b.toPort(left, out, 'ref', { x: ro.x, y: edgeOut }, p ? 'S' : 'N', [{ x: ro.x, y: edgeOut }, { x: ro.x, y: ro.y }]);
        b.pinPort[`${left.inst}.${ctl}`] = 'ref';
        b.pinPort[`${right.inst}.${ctl}`] = 'ref';
    }
    const co = right.pins[out];
    if (co && !co.supply) {
        b.toPort(right, out, `${right.inst}.${out}`, { x: co.x, y: edgeOut }, p ? 'S' : 'N', [{ x: co.x, y: edgeOut }, { x: co.x, y: co.y }]);
    }
    // 源极 / 发射极
    const edgeCom = p ? 0 : H;
    const ca = left.pins[com], cb = right.pins[com];
    if (ca && cb && ca.net === cb.net && !ca.supply) {
        const joinY = p ? 4 : H - 4;
        b.wires.push([{ x: ca.x, y: ca.y }, { x: ca.x, y: joinY }, { x: cb.x, y: joinY }, { x: cb.x, y: cb.y }]);
        b.wires.push([{ x: cx, y: joinY }, { x: cx, y: edgeCom }]);
        b.dots.push({ x: cx, y: joinY });
        b.toPort(left, com, 'com', { x: cx, y: edgeCom }, p ? 'N' : 'S');
        b.pinPort[`${right.inst}.${com}`] = 'com';
    } else {
        for (const part of [left, right]) {
            const c = part.pins[com];
            if (c && !c.supply) {
                b.toPort(part, com, `${part.inst}.${com}`, { x: c.x, y: edgeCom }, p ? 'N' : 'S', [{ x: c.x, y: edgeCom }, { x: c.x, y: c.y }]);
            }
        }
    }
    return b.finish(W, H, group);
}

/**
 * 从 SchAnalog 建出所有簇和网络。supplyPorts：电路自己的端口名里的电源 / 地由调用方去掉。
 * foreignNets：器件以外的东西（子电路实例的引脚）也接着的网络；尾管只有在公共源极上正好是三个器件引脚、没有别的端点时才并进差分对
 */
export function buildAnalog(analog: SchAnalog, modulePorts: string[], srcByInst: Map<string, SchSrc>, foreignNets: ReadonlySet<string> = new Set()): AnalogModel {
    const devs = new Map(analog.devices.map(d => [d.inst, d]));
    const srcOf = (inst: string) => srcByInst.get(inst);
    // 每个网络上有哪些 (器件, 引脚)
    const onNet = new Map<string, Array<{ inst: string; pin: string }>>();
    for (const d of analog.devices) {
        for (const [pin, net] of Object.entries(d.pins)) {
            onNet.set(net, [...onNet.get(net) ?? [], { inst: d.inst, pin }]);
        }
    }
    const claimed = new Set<string>();
    const clusterOf = new Map<string, Cluster>();
    const clusters: Cluster[] = [];
    const take = (cl: Cluster, insts: string[]) => {
        insts.forEach(i => { claimed.add(i); clusterOf.set(i, cl); });
        clusters.push(cl);
    };
    for (const g of analog.groups) {
        const members = g.members.map(m => devs.get(m));
        if (members.length !== 2 || members.some(m => !m || claimed.has(m.inst))) {
            continue;
        }
        const [m0, m1] = members as SchDevice[];
        if (g.kind === 'mirror') {
            take(mirrorCluster(m0, m1, srcOf, g), g.members);
            continue;
        }
        // 尾管只有在公共源极上正好是这三个引脚时才并进簇里，否则它单独画
        let tail = g.tail ? devs.get(g.tail) : undefined;
        if (tail && (claimed.has(tail.inst) || (onNet.get(m0.pins[COM_PIN(m0)]) ?? []).length !== 3 || foreignNets.has(m0.pins[COM_PIN(m0)]))) {
            tail = undefined;
        }
        take(diffPairCluster(m0, m1, tail, srcOf, g), tail ? [...g.members, tail.inst] : g.members);
    }
    for (const d of analog.devices) {
        if (!claimed.has(d.inst)) {
            const cl = singleCluster(d, srcOf(d.inst));
            clusters.push(cl);
            clusterOf.set(d.inst, cl);
        }
    }
    // 保持网表里的先后顺序（簇按第一个成员的位置排）
    const order = new Map(analog.devices.map((d, i) => [d.inst, i]));
    const first = (c: Cluster) => Math.min(...c.parts.map(p => order.get(p.inst) ?? 0));
    clusters.sort((x, y) => first(x) - first(y));

    const nets = new Map<string, NetEnd[]>();
    const push = (net: string, end: NetEnd) => {
        const list = nets.get(net) ?? [];
        if (!list.some(e => e.cluster === end.cluster && e.key === end.key)) {
            list.push(end);
        }
        nets.set(net, list);
    };
    for (const cl of clusters) {
        for (const [instPin, key] of Object.entries(cl.pinPort)) {
            const dot = instPin.lastIndexOf('.');
            const d = devs.get(instPin.slice(0, dot));
            const net = d?.pins[instPin.slice(dot + 1)];
            if (net && !supplyKind(net)) {
                push(net, { cluster: cl.id, key });
            }
        }
    }
    for (const port of modulePorts) {
        const net = port.toLowerCase();
        if (nets.has(net)) {
            push(net, { key: port });
        }
    }
    return { clusters, nets: [...nets].map(([net, ends]) => ({ net, ends })) };
}

/** 簇的端口作为驱动端的优先级（越小越先）：朝东的引脚（漏 / 集电极、两端器件的 n / k、镜像的参考端）驱动，栅 / 基极、p / a（朝西）接收 */
export function clusterKeyRank(key: string): number {
    const pin = key.slice(key.lastIndexOf('.') + 1);
    return key === 'ref' || pin === 'd' || pin === 'c' || pin === 'n' || pin === 'k' ? 1 : pin === 'p' || pin === 'a' ? 3 : 2;
}

/**
 * 混合层级电路（子电路实例和裸器件并列）的连线：把器件引脚改接到所在簇的端口上。
 * 经过器件的网络按「驱动端 → 其余端」重连成星形（电源 / 地网络上器件的引脚画成短线，不连线；簇内部连着的引脚没有端口，也不连）；
 * 不经过器件的网络原样保留。簇端点的实例名是簇 id，端口名是簇的端口 key。
 * otherRank：簇以外的端点（本模块的端口、子电路实例的引脚）作为驱动端的优先级，同 clusterKeyRank
 */
export function mixedEdges(edges: SchEdge[], clusters: Cluster[], otherRank: (end: SchEndpoint) => number): SchEdge[] {
    const pinTo = new Map<string, SchEndpoint>();
    const clusterIds = new Set<string>();
    for (const c of clusters) {
        clusterIds.add(c.id);
        for (const [instPin, key] of Object.entries(c.pinPort)) {
            pinTo.set(instPin, { inst: c.id, port: key });
        }
    }
    const devices = new Set(clusters.flatMap(c => c.parts.map(p => p.inst)));
    const rank = (e: SchEndpoint) => e.inst && clusterIds.has(e.inst) ? clusterKeyRank(e.port) : otherRank(e);
    const out: SchEdge[] = [];
    const nets = new Map<string, { ends: SchEndpoint[]; touched: boolean; edges: SchEdge[] }>();
    for (const e of edges) {
        const key = e.net ?? `${e.from.inst}.${e.from.port}`;
        const n = nets.get(key) ?? { ends: [], touched: false, edges: [] };
        nets.set(key, n);
        n.edges.push(e);
        for (const end of [e.from, e.to]) {
            const isDevice = !!end.inst && devices.has(end.inst);
            n.touched ||= isDevice;
            const mapped = isDevice ? (supplyKind(e.net ?? '') ? undefined : pinTo.get(`${end.inst}.${end.port}`)) : end;
            if (mapped && !n.ends.some(x => x.inst === mapped.inst && x.port === mapped.port)) {
                n.ends.push(mapped);
            }
        }
    }
    for (const [net, n] of nets) {
        if (!n.touched) {
            out.push(...n.edges);
            continue;
        }
        // Array.prototype.sort 是稳定的：同优先级保持原来的先后（驱动端在前）
        const ends = [...n.ends].sort((a, b) => rank(a) - rank(b));
        for (const t of ends.slice(1)) {
            // 同一个簇的两个端口之间不连线（簇内部已经连好）
            if (t.inst && t.inst === ends[0].inst) {
                continue;
            }
            out.push({ from: ends[0], to: t, width: 1, viaLogic: false, net });
        }
    }
    return out;
}
