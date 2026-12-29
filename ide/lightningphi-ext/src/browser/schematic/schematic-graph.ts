import type { ElkExtendedEdge, ElkNode, ElkPort } from 'elkjs/lib/elk-api';
import { SchAnalog, SchDesign, SchDir, SchEndpoint, SchInstance, SchModule, SchPort, SchSrc, isSupplyNet } from '../../common/schematic-protocol';
import { nls } from '@theia/core/lib/common/nls';
import { AnalogNet, Cluster, buildAnalog, clusterKeyRank, mixedEdges } from './analog-layout';

/** 同一模块的实例达到这个数就折叠成阵列块 */
export const ARRAY_MIN = 4;
/** 可见块数上限：超过就不再展开（布局会秒级甚至分钟级，见 的实测） */
export const MAX_VISIBLE = 400;

const HEADER = 34;
const PORT_ROW = 16;
const PORT_SIZE = 8;
const CHAR_W = 6.6;
const MIN_W = 150;
/** 展开的阵列里每个成员画成的小块 */
const CELL_W = 64;
const CELL_H = 30;
const CELL_GAP = 10;

const CLOCK_RESET = /^(clk|clock|aclk|pclk|hclk|[a-z0-9]*_clk|clk_[a-z0-9_]*|rst|reset|resetn|rst_n|rstn|aresetn|presetn|hresetn|[a-z0-9]*_rst_?n?|rst_[a-z0-9_]*)$/i;

/** SPICE 网表解析器给器件建的伪模块（id 以 (device) 开头） */
export function isDevice(m: SchModule | undefined): boolean {
    return !!m?.id.startsWith('(device)');
}

export function isClockOrReset(port: string): boolean {
    return CLOCK_RESET.test(port);
}

/** 视图状态：从哪个实例看进去、展开了哪些块 */
export interface ViewState {
    /** 顶层模块 id */
    top: string;
    /** 从顶层往下钻进的实例名路径（面包屑） */
    drill: string[];
    /** 展开的块（节点 id） */
    expanded: Set<string>;
    /** RTL 隐藏时钟 / 复位，SPICE 隐藏电源 / 地（isHiddenPort） */
    hideClockReset: boolean;
}

/** 勾了「隐藏」时要藏的端口：RTL 是时钟 / 复位，SPICE 是电源 / 地 */
export function isHiddenPort(design: SchDesign, port: string): boolean {
    return design.kind === 'spice' ? isSupplyNet(port) : isClockOrReset(port);
}

/** cluster：SPICE 叶子电路里排好的器件符号（单个器件，或固定模板排好的差分对 / 电流镜） */
export type NodeKind = 'instance' | 'array' | 'port' | 'cluster';

/** 一个可见的块（布局前） */
interface VNode {
    id: string;
    kind: NodeKind;
    label: string;
    sub: string;
    module?: SchModule;
    /** 阵列成员（kind === 'array'） */
    members?: SchInstance[];
    /** 成员在网格里的行列（kind === 'array'） */
    grid?: Array<{ inst: SchInstance; row: number; col: number }>;
    internalLinks?: number;
    /** 阵列成员之间的连线（成员实例名对，去重） */
    memberPairs?: Array<[string, string]>;
    ports: SchPort[];
    /** 根层的端口块的方向 */
    dir?: SchDir;
    inst?: SchInstance;
    expanded: boolean;
    children?: VLevel;
    /** 叶子模块视图里代表模块自身的块（不能再打开） */
    self?: boolean;
    cluster?: Cluster;
}

interface VEdge {
    id: string;
    source: string;
    sourcePort: string;
    target: string;
    targetPort: string;
    width: number;
    viaLogic: boolean;
    net?: string;
    title: string;
    /** 端口宽度（合并后连线的位数和两端端口宽度不同时，说明只连了其中一部分） */
    fromWidth: number;
    toWidth: number;
}

interface VLevel {
    nodes: VNode[];
    edges: VEdge[];
}

/** 画图用的结果（坐标都是绝对的） */
export interface RNode {
    id: string;
    kind: NodeKind;
    x: number;
    y: number;
    w: number;
    h: number;
    label: string;
    sub: string;
    blackbox: boolean;
    /** SPICE 叶子电路里的器件（MOS、电阻、源……）：不是子电路，没有里面 */
    device?: boolean;
    expandable: boolean;
    expanded: boolean;
    compound: boolean;
    depth: number;
    src?: SchSrc;
    moduleName?: string;
    instName?: string;
    dir?: SchDir;
    ports: Array<{ id: string; name: string; dir: SchDir; width: number; x: number; y: number; side: 'W' | 'E' }>;
    cells?: Array<{ name: string; x: number; y: number; w: number; h: number; src?: SchSrc }>;
    cellLinks?: Array<{ x1: number; y1: number; x2: number; y2: number }>;
    internalLinks?: number;
    memberCount?: number;
    /** 模块里不画出来的单元数（RTL 的胶水逻辑，SPICE 的器件） */
    devices?: number;
    /** 叶子模块视图里代表模块自身的块 */
    self?: boolean;
    /** kind === 'cluster'：器件符号、簇内连线和端口（簇坐标，画的时候平移到 x, y） */
    cluster?: Cluster;
    /** 叶子电路：双击钻进去看器件符号（或为什么没画），不能原地展开 */
    leafView?: boolean;
}

export interface REdge {
    id: string;
    points: Array<{ x: number; y: number }>;
    width: number;
    viaLogic: boolean;
    /** 直连且只连了端口的一部分时标出位数；完整宽度在端口名旁已经有了 */
    label?: string;
    title: string;
    source: string;
    target: string;
    /** 模拟排版里的网络名 */
    net?: string;
}

export interface Rendered {
    nodes: RNode[];
    edges: REdge[];
    /** 模拟排版里连线在引脚上分叉的点（画实心圆点） */
    junctions: Array<{ x: number; y: number }>;
    width: number;
    height: number;
}

export interface BuiltGraph {
    elk: ElkNode;
    level: VLevel;
    visibleBlocks: number;
    /** 被隐藏的时钟 / 复位连线数 */
    hiddenClockReset: number;
}

/** 当前视图的根模块（钻进去之后是那个实例的模块） */
export function rootModule(design: SchDesign, state: ViewState): { module: SchModule; path: Array<{ inst: string; module: SchModule }> } | undefined {
    let module = design.modules[state.top];
    const path: Array<{ inst: string; module: SchModule }> = [];
    for (const name of state.drill) {
        const inst = module?.instances.find(i => i.name === name);
        const next = inst && design.modules[inst.module];
        if (!next) {
            break;
        }
        module = next;
        path.push({ inst: name, module });
    }
    return module ? { module, path } : undefined;
}

export function buildGraph(design: SchDesign, state: ViewState): BuiltGraph | undefined {
    const root = rootModule(design, state);
    if (!root) {
        return undefined;
    }
    const counter = { blocks: 0, hidden: 0 };
    // 黑盒（IP stub、硬核宏单元）里面什么都没有：画成一个带全部端口的块，而不是一排孤零零的端口
    const level: VLevel = root.module.blackbox
        ? {
            nodes: [{
                id: `/${root.module.id}`, kind: 'instance', label: root.path[root.path.length - 1]?.inst ?? root.module.name,
                sub: root.module.name, module: root.module, ports: root.module.ports, expanded: false,
            }],
            edges: [],
        }
        : selfLevel(design, root.module, root.path[root.path.length - 1]?.inst, state, counter);
    return { elk: toElkRoot(level), level, visibleBlocks: counter.blocks, hiddenClockReset: counter.hidden };
}

/** 代表当前模块自身的外框块的 id 前缀；instancePath 会跳过它 */
export const SELF_PREFIX = '=';

/**
 * 当前模块自身画成外框块（第 1 层），它的子模块实例（第 2 层，缺省不展开）画在框里，I/O 在框外连到框的端口上。
 * 叶子模块（没有子模块实例）就是一个空框，而不是一排互不相连的端口
 */
function selfLevel(design: SchDesign, module: SchModule, inst: string | undefined, state: ViewState, counter: { blocks: number; hidden: number }): VLevel {
    const analog = module.deviceLayout?.mode === 'analog' && !!module.analog;
    const ports = module.ports.filter(p => {
        // 模拟排版里电源 / 地一律画成引脚上的短线，不作为框的端口
        if (analog) {
            return !isSupplyNet(p.name);
        }
        const hide = state.hideClockReset && isHiddenPort(design, p.name);
        // 有子块时隐藏的连线由 buildLevel 计数；叶子模块只能按端口计
        if (hide && !module.instances.length) {
            counter.hidden++;
        }
        return !hide;
    });
    const block = `/${SELF_PREFIX}${module.id}`;
    counter.blocks++;
    const children = analog ? buildAnalogLevel(module, block, ports, counter)
        : module.instances.length ? buildLevel(design, module, block, false, state, counter) : undefined;
    const nodes: VNode[] = [
        ...ports.map((p): VNode => ({ id: `/:${p.name}`, kind: 'port', label: p.name, sub: p.width > 1 ? `[${p.width - 1}:0]` : '', ports: [p], dir: p.dir, expanded: false })),
        { id: block, kind: 'instance', label: inst ?? module.name, sub: module.name, module, ports, expanded: !!children, children, self: true },
    ];
    const edges: VEdge[] = ports.map((p, i) => {
        const outer = { node: `/:${p.name}`, port: `/:${p.name}.` };
        const inner = { node: block, port: `${block}.${p.name}` };
        const [s, t] = p.dir === 'output' ? [inner, outer] : [outer, inner];
        return {
            id: `|self${i}`, source: s.node, sourcePort: s.port, target: t.node, targetPort: t.port, width: p.width, viaLogic: false,
            fromWidth: p.width, toWidth: p.width, title: `${p.name} [${p.width}]`,
        };
    });
    return { nodes, edges };
}

/** 引脚作为驱动端的优先级（越小越先）：输入端口最先，其次是朝东的引脚，最后是别的 */
function hubRank(n: AnalogNet['ends'][number], ports: SchPort[]): number {
    if (!n.cluster) {
        return ports.find(p => p.name === n.key)?.dir === 'input' ? 0 : 5;
    }
    // 左→右的信号流：漏 / 集电极、两端器件的 n / k（朝东的引脚）驱动；栅 / 基极、p / a（朝西）接收
    return clusterKeyRank(n.key);
}

/** 叶子电路的器件符号层：簇作为块，网络按「驱动端 → 其余端」连成星形（电源 / 地不连线，画在引脚上） */
function buildAnalogLevel(module: SchModule, prefix: string, ports: SchPort[], counter: { blocks: number; hidden: number }): VLevel {
    const src = new Map(module.instances.flatMap(i => i.src ? [[i.name, i.src] as [string, SchSrc]] : []));
    const model = buildAnalog(module.analog!, ports.map(p => p.name), src);
    const nodes: VNode[] = model.clusters.map(c => ({
        id: `${prefix}/${c.id}`, kind: 'cluster', label: c.parts[0].name, sub: '', ports: [], expanded: false, cluster: c,
    }));
    counter.blocks += nodes.length;
    const edges: VEdge[] = [];
    for (const net of model.nets) {
        if (net.ends.length < 2) {
            continue;
        }
        const ends = [...net.ends].sort((a, b) => hubRank(a, ports) - hubRank(b, ports));
        const at = (e: AnalogNet['ends'][number]) => e.cluster ? { node: `${prefix}/${e.cluster}`, port: `${prefix}/${e.cluster}.${e.key}` } : { node: prefix, port: `${prefix}.${e.key}` };
        const hub = at(ends[0]);
        for (const e of ends.slice(1)) {
            const t = at(e);
            if (t.node === hub.node && t.node !== prefix) {
                continue;
            }
            edges.push({
                id: `${prefix}|a${edges.length}`, source: hub.node, sourcePort: hub.port, target: t.node, targetPort: t.port, width: 1, viaLogic: false,
                net: net.net, title: net.net, fromWidth: 1, toWidth: 1,
            });
        }
    }
    return { nodes, edges };
}

/** 混合层级电路里裸器件的符号簇；子电路实例的引脚也接着的网络告诉 buildAnalog，免得把它们并进簇里 */
function buildMixed(module: SchModule, analog: SchAnalog): ReturnType<typeof buildAnalog> {
    const bare = new Set(analog.devices.map(d => d.inst));
    const foreign = new Set(module.edges.flatMap(e => e.net && [e.from, e.to].some(x => !x.inst || !bare.has(x.inst)) ? [e.net] : []));
    return buildAnalog(analog, [], new Map(module.instances.flatMap(i => i.src ? [[i.name, i.src] as [string, SchSrc]] : [])), foreign);
}

function arrayKey(inst: SchInstance, design: SchDesign): string {
    const base = design.modules[inst.module]?.name ?? inst.module;
    return `${inst.name.replace(/\[\d+\]/g, '[*]').replace(/\d+$/, '#')}\u0000${base}`;
}

function indices(name: string): number[] {
    return [...name.matchAll(/\[(\d+)\]|(\d+)$/g)].map(m => Number(m[1] ?? m[2]));
}

function buildLevel(design: SchDesign, module: SchModule, prefix: string, isRoot: boolean, state: ViewState, counter: { blocks: number; hidden: number }): VLevel {
    const nodes: VNode[] = [];
    const hidden = (port: string) => state.hideClockReset && isHiddenPort(design, port);
    const visiblePorts = (ports: SchPort[] | undefined) => (ports ?? []).filter(p => !hidden(p.name));
    /** 实例名 → 所在的可见节点 id */
    const owner = new Map<string, string>();

    if (isRoot) {
        for (const p of module.ports) {
            if (hidden(p.name)) {
                continue;
            }
            nodes.push({ id: `${prefix}/:${p.name}`, kind: 'port', label: p.name, sub: p.width > 1 ? `[${p.width - 1}:0]` : '', ports: [p], dir: p.dir, expanded: false });
        }
    }

    // 混合层级（子电路实例和裸器件并列）：裸器件排成符号簇，和子电路块画在同一层
    const mixed = module.deviceLayout?.mode === 'mixed' && module.analog ? buildMixed(module, module.analog) : undefined;
    const clusterIds = new Set(mixed?.clusters.map(c => c.id));

    // 同一模块的同构实例（名字去掉下标后相同）达到 ARRAY_MIN 个就折叠成阵列
    const groups = new Map<string, SchInstance[]>();
    const symbolInsts = new Set(mixed?.clusters.flatMap(c => c.parts.map(p => p.inst)));
    for (const inst of module.instances) {
        if (symbolInsts.has(inst.name)) {
            continue;
        }
        const k = arrayKey(inst, design);
        const g = groups.get(k);
        g ? g.push(inst) : groups.set(k, [inst]);
    }
    for (const [k, members] of groups) {
        if (members.length >= ARRAY_MIN) {
            const id = `${prefix}/#${k.split('\u0000')[0]}`;
            const first = design.modules[members[0].module];
            const idx = members.map(m => indices(m.name));
            const dims = Math.max(...idx.map(i => i.length));
            const grid = members.map((inst, i) => {
                const ix = idx[i];
                return dims >= 2 ? { inst, row: ix[ix.length - 2] ?? 0, col: ix[ix.length - 1] ?? 0 } : { inst, row: 0, col: ix[0] ?? i };
            });
            members.forEach(m => owner.set(m.name, id));
            counter.blocks++;
            nodes.push({
                id, kind: 'array', label: k.split('\u0000')[0], sub: `${first?.name ?? members[0].module} ×${members.length}`,
                module: first, members, grid, ports: visiblePorts(first?.ports), expanded: state.expanded.has(id), inst: members[0],
            });
        } else {
            for (const inst of members) {
                const id = `${prefix}/${inst.name}`;
                const mod = design.modules[inst.module];
                owner.set(inst.name, id);
                counter.blocks++;
                // 只有里面还有子块的才能展开；最底层的模块里只有胶水逻辑，展开也只是一堆端口
                const canExpand = !!mod && !mod.blackbox && mod.instances.length > 0;
                const expanded = canExpand && state.expanded.has(id);
                nodes.push({
                    id, kind: 'instance', label: inst.name, sub: mod ? mod.name : inst.module, module: mod, inst,
                    ports: visiblePorts(mod?.ports), expanded,
                    children: expanded && mod ? buildLevel(design, mod, id, false, state, counter) : undefined,
                });
            }
        }
    }

    for (const c of mixed?.clusters ?? []) {
        const id = `${prefix}/${c.id}`;
        c.parts.forEach(p => owner.set(p.inst, id));
        counter.blocks++;
        nodes.push({ id, kind: 'cluster', label: c.parts[0].name, sub: '', ports: [], expanded: false, cluster: c });
    }
    const dirOf = (e: SchEndpoint): SchDir => e.inst
        ? design.modules[module.instances.find(i => i.name === e.inst)?.module ?? '']?.ports.find(p => p.name === e.port)?.dir ?? 'inout'
        : module.ports.find(p => p.name === e.port)?.dir ?? 'inout';
    // 本模块的输入端口先驱动，其次是子电路实例的输出引脚，本模块的其他端口最后
    const otherRank = (e: SchEndpoint) => !e.inst ? (dirOf(e) === 'input' ? 0 : 4) : dirOf(e) === 'output' ? 1 : dirOf(e) === 'input' ? 3 : 2;
    const moduleEdges = mixed ? mixedEdges(module.edges, mixed.clusters, otherRank) : module.edges;

    // 端点映射到可见节点的端口，再按（节点对、是否经过逻辑）合并一次
    const portId = (nodeId: string, port: string) => `${nodeId}.${port}`;
    const resolve = (e: SchEndpoint): { node: string; port: string } => {
        if (!e.inst) {
            return isRoot ? { node: `${prefix}/:${e.port}`, port: portId(`${prefix}/:${e.port}`, '') } : { node: prefix, port: portId(prefix, e.port) };
        }
        const node = owner.get(e.inst) ?? `${prefix}/${e.inst}`;
        return { node, port: portId(node, e.port) };
    };
    const widthOf = (e: SchEndpoint): number => {
        if (e.inst && clusterIds.has(e.inst)) {
            return 1;
        }
        const ports = e.inst ? design.modules[module.instances.find(i => i.name === e.inst)?.module ?? '']?.ports : module.ports;
        return ports?.find(p => p.name === e.port)?.width ?? 0;
    };
    const merged = new Map<string, VEdge>();
    const internal = new Map<string, number>();
    const pairs = new Map<string, Set<string>>();
    for (const e of moduleEdges) {
        if (hidden(e.to.port) || hidden(e.from.port) || (design.kind === 'spice' && !!e.net && hidden(e.net))) {
            counter.hidden++;
            continue;
        }
        const s = resolve(e.from);
        const t = resolve(e.to);
        if (s.node === t.node && s.node !== prefix) {
            internal.set(s.node, (internal.get(s.node) ?? 0) + 1);
            if (e.from.inst && e.to.inst && e.from.inst !== e.to.inst) {
                const set = pairs.get(s.node) ?? new Set<string>();
                set.add(`${e.from.inst}\u0000${e.to.inst}`);
                pairs.set(s.node, set);
            }
            continue;
        }
        const k = `${s.port}\u0001${t.port}\u0001${e.viaLogic}`;
        const m = merged.get(k);
        const desc = `${e.from.inst ? `${e.from.inst}.` : ''}${e.from.port} → ${e.to.inst ? `${e.to.inst}.` : ''}${e.to.port}`;
        if (m) {
            m.width += e.width;
            if (m.title.split('\n').length < 12) {
                m.title += `\n${desc} [${e.width}]`;
            }
        } else {
            merged.set(k, {
                id: `${prefix}|e${merged.size}`, source: s.node, sourcePort: s.port, target: t.node, targetPort: t.port,
                width: e.width, viaLogic: e.viaLogic, net: e.net, fromWidth: widthOf(e.from), toWidth: widthOf(e.to),
                title: `${e.net ? `${e.net}\n` : ''}${desc} [${e.width}]${e.viaLogic ? `\n${nls.localize('lightningflow/schematic/viaGlue', 'via glue logic')}` : ''}`,
            });
        }
    }
    for (const n of nodes) {
        n.internalLinks = internal.get(n.id);
        n.memberPairs = [...pairs.get(n.id) ?? []].map(p => p.split('\u0000') as [string, string]);
    }
    // 引用了不存在的端口的连线交给 ELK 会直接抛异常（特化出来的模块端口名对不上时），丢掉
    const known = new Set<string>();
    for (const n of nodes) {
        if (n.kind === 'port') {
            known.add(`${n.id}.`);
        } else if (n.cluster) {
            n.cluster.ports.forEach(p => known.add(portId(n.id, p.key)));
        } else {
            n.ports.forEach(p => known.add(portId(n.id, p.name)));
        }
    }
    if (!isRoot) {
        visiblePorts(module.ports).forEach(p => known.add(portId(prefix, p.name)));
    }
    return { nodes, edges: [...merged.values()].filter(e => known.has(e.sourcePort) && known.has(e.targetPort)) };
}

function portsFor(n: VNode): SchPort[] {
    return n.kind === 'port' ? [] : n.ports;
}

function blockWidth(n: VNode): number {
    const ins = n.ports.filter(p => p.dir === 'input');
    const outs = n.ports.filter(p => p.dir !== 'input');
    const longest = (ps: SchPort[]) => Math.max(0, ...ps.map(p => p.name.length + (p.width > 1 ? String(p.width).length + 2 : 0)));
    return Math.max(MIN_W, (Math.max(n.label.length, n.sub.length) + 4) * CHAR_W, (longest(ins) + longest(outs)) * CHAR_W + 40);
}

function arrayGridSize(n: VNode): { w: number; h: number; rows: number; cols: number } {
    const rows = Math.max(...n.grid!.map(g => g.row)) + 1;
    const cols = Math.max(...n.grid!.map(g => g.col)) + 1;
    return { rows, cols, w: cols * (CELL_W + CELL_GAP) + CELL_GAP, h: rows * (CELL_H + CELL_GAP) + CELL_GAP };
}

const SIDE = { N: 'NORTH', S: 'SOUTH', E: 'EAST', W: 'WEST' } as const;

function toElkNode(n: VNode): ElkNode {
    if (n.cluster) {
        const c = n.cluster;
        return {
            id: n.id, width: c.w, height: c.h,
            ports: c.ports.map(p => ({ id: `${n.id}.${p.key}`, x: p.x, y: p.y, width: 0, height: 0, layoutOptions: { 'elk.port.side': SIDE[p.side] } })),
            layoutOptions: { 'elk.portConstraints': 'FIXED_POS' },
        };
    }
    if (n.kind === 'port') {
        return {
            id: n.id, width: Math.max(70, (n.label.length + n.sub.length + 3) * CHAR_W), height: 22,
            ports: [{ id: `${n.id}.`, width: 1, height: 1, layoutOptions: { 'elk.port.side': n.dir === 'input' ? 'EAST' : 'WEST' } }],
            layoutOptions: {
                'elk.portConstraints': 'FIXED_SIDE',
                'elk.layered.layering.layerConstraint': n.dir === 'input' ? 'FIRST' : 'LAST',
            },
        };
    }
    const ports: ElkPort[] = portsFor(n).map(p => ({
        id: `${n.id}.${p.name}`, width: PORT_SIZE, height: PORT_SIZE,
        layoutOptions: { 'elk.port.side': p.dir === 'input' ? 'WEST' : 'EAST' },
    }));
    // 展开的块（尺寸由 ELK 定）只能固定端口所在的边
    const portLayout = { 'elk.portConstraints': 'FIXED_SIDE' };
    const rows = Math.max(n.ports.filter(p => p.dir === 'input').length, n.ports.filter(p => p.dir !== 'input').length);
    const minH = HEADER + Math.max(1, rows) * PORT_ROW + 8;
    const w = blockWidth(n);
    if (n.children) {
        return {
            id: n.id, ports,
            children: n.children.nodes.map(toElkNode),
            edges: n.children.edges.map(toElkEdge),
            layoutOptions: {
                ...LAYERED,
                ...(n.children.nodes.some(c => c.cluster) ? ANALOG : {}),
                ...portLayout,
                'elk.padding': `[top=${HEADER + 8},left=${PORT_SIZE * 2 + CHAR_W * 10},bottom=16,right=${PORT_SIZE * 2 + CHAR_W * 10}]`,
                'elk.nodeSize.constraints': 'PORTS MINIMUM_SIZE',
                'elk.nodeSize.minimum': `(${w}, ${minH})`,
            },
        };
    }
    // 尺寸固定的块：端口按声明顺序从标题下面一行一个排，坐标自己给（FIXED_POS），不压标题
    const fixed = (width: number, height: number): ElkNode => {
        let wi = 0, ei = 0;
        const placed = portsFor(n).map(p => {
            const west = p.dir === 'input';
            const row = west ? wi++ : ei++;
            return { ...ports.find(q => q.id === `${n.id}.${p.name}`)!, x: west ? -PORT_SIZE / 2 : width - PORT_SIZE / 2, y: HEADER + row * PORT_ROW };
        });
        return { id: n.id, ports: placed, width, height, layoutOptions: { 'elk.portConstraints': 'FIXED_POS' } };
    };
    if (n.kind === 'array' && n.expanded) {
        const g = arrayGridSize(n);
        return fixed(Math.max(w, g.w + 2 * (PORT_SIZE + CHAR_W * 8)), Math.max(minH, g.h + HEADER + 8));
    }
    return fixed(w, minH);
}

function toElkEdge(e: VEdge): ElkExtendedEdge {
    return { id: e.id, sources: [e.sourcePort], targets: [e.targetPort] };
}

const LAYERED = {
    'elk.algorithm': 'layered',
    'elk.direction': 'RIGHT',
    'elk.edgeRouting': 'ORTHOGONAL',
    'elk.layered.spacing.nodeNodeBetweenLayers': '60',
    'elk.spacing.nodeNode': '28',
    'elk.layered.spacing.edgeNodeBetweenLayers': '16',
    'elk.spacing.edgeEdge': '8',
    'elk.layered.mergeEdges': 'false',
};

/** 器件符号层的间距：引脚上的电源 / 地短线和标注都画在块外面，留出地方 */
const ANALOG = {
    'elk.layered.spacing.nodeNodeBetweenLayers': '80',
    'elk.spacing.nodeNode': '96',
    'elk.layered.spacing.edgeNodeBetweenLayers': '24',
    'elk.spacing.edgeEdge': '10',
    'elk.spacing.edgeNode': '24',
};

function toElkRoot(level: VLevel): ElkNode {
    return {
        id: 'root',
        layoutOptions: {
            ...LAYERED,
            'elk.padding': '[top=24,left=24,bottom=24,right=24]',
            // 分开排不连通的部分时，没接线的输出端口会跑到左上角（「放最后一列」的约束只在同一部分里生效）
            'elk.separateConnectedComponents': 'false',
            'org.eclipse.elk.json.shapeCoords': 'ROOT',
            'org.eclipse.elk.json.edgeCoords': 'ROOT',
        },
        children: level.nodes.map(toElkNode),
        edges: level.edges.map(toElkEdge),
    };
}

/** 布局结果 + 视图模型 → 画图用的绝对坐标 */
export function render(level: VLevel, laid: ElkNode): Rendered {
    const nodes: RNode[] = [];
    const edges: REdge[] = [];
    const elkById = new Map<string, ElkNode>();
    const walk = (n: ElkNode) => {
        elkById.set(n.id, n);
        n.children?.forEach(walk);
    };
    walk(laid);
    const edgeById = new Map<string, ElkExtendedEdge>();
    const walkEdges = (n: ElkNode) => {
        (n.edges as ElkExtendedEdge[] | undefined)?.forEach(e => edgeById.set(e.id, e));
        n.children?.forEach(walkEdges);
    };
    walkEdges(laid);

    const emit = (lv: VLevel, depth: number) => {
        for (const v of lv.nodes) {
            const e = elkById.get(v.id);
            if (!e) {
                continue;
            }
            const x = e.x ?? 0, y = e.y ?? 0, w = e.width ?? 0, h = e.height ?? 0;
            const ports = (e.ports ?? []).filter(p => v.kind !== 'port' && !v.cluster).map(p => {
                const name = p.id.slice(v.id.length + 1);
                const sp = v.ports.find(q => q.name === name)!;
                const px = p.x ?? 0;
                return { id: p.id, name, dir: sp.dir, width: sp.width, x: px + PORT_SIZE / 2, y: (p.y ?? 0) + PORT_SIZE / 2, side: (px < x + w / 2 ? 'W' : 'E') as 'W' | 'E' };
            });
            const lm = v.module?.deviceLayout;
            const leafView = !v.self && v.kind === 'instance' && (lm?.mode === 'analog' || (lm?.mode === 'blocks' && lm.reason === 'too-many'));
            const r: RNode = {
                id: v.id, kind: v.kind, x, y, w, h, label: v.label, sub: v.sub,
                blackbox: !!v.module?.blackbox && !isDevice(v.module), device: isDevice(v.module), compound: !!v.children, depth,
                leafView,
                expandable: !v.self && !leafView && (v.kind === 'array' || (v.kind === 'instance' && !!v.module && !v.module.blackbox && v.module.instances.length > 0)),
                expanded: v.expanded, src: v.inst?.src ?? v.module?.src, moduleName: v.module?.name, instName: v.inst?.name,
                dir: v.dir, ports, internalLinks: v.internalLinks, memberCount: v.members?.length, devices: v.module?.logicCells, self: v.self, cluster: v.cluster,
            };
            if (v.kind === 'array' && v.expanded) {
                const g = arrayGridSize(v);
                const ox = x + (w - g.w) / 2 + CELL_GAP;
                const oy = y + HEADER + CELL_GAP / 2;
                const pos = new Map<string, { cx: number; cy: number }>();
                r.cells = v.grid!.map(c => {
                    const cx = ox + c.col * (CELL_W + CELL_GAP), cy = oy + c.row * (CELL_H + CELL_GAP);
                    pos.set(c.inst.name, { cx: cx + CELL_W / 2, cy: cy + CELL_H / 2 });
                    return { name: c.inst.name, x: cx, y: cy, w: CELL_W, h: CELL_H, src: c.inst.src };
                });
                r.cellLinks = memberLinks(v, pos);
            }
            nodes.push(r);
            if (v.children) {
                emit(v.children, depth + 1);
            }
        }
        for (const ve of lv.edges) {
            const e = edgeById.get(ve.id);
            const s = e?.sections?.[0];
            if (!s) {
                continue;
            }
            const points = [s.startPoint, ...(s.bendPoints ?? []), s.endPoint];
            const partial = !ve.viaLogic && (ve.width !== ve.fromWidth || ve.width !== ve.toWidth);
            edges.push({
                id: ve.id, points, width: ve.width, viaLogic: ve.viaLogic, title: ve.title, source: ve.source, target: ve.target,
                label: partial ? String(ve.width) : undefined, net: ve.net,
            });
            if (analogLevel(lv)) {
                for (const [port, pt] of [[ve.sourcePort, s.startPoint], [ve.targetPort, s.endPoint]] as const) {
                    ends.set(port, [...(ends.get(port) ?? []), pt]);
                }
            }
        }
    };
    const ends = new Map<string, Array<{ x: number; y: number }>>();
    emit(level, 0);
    const junctions: Array<{ x: number; y: number }> = [];
    for (const pts of ends.values()) {
        if (pts.length > 1) {
            junctions.push(pts[0]);
        }
    }
    return { nodes, edges, junctions, width: laid.width ?? 0, height: laid.height ?? 0 };
}

function analogLevel(lv: VLevel): boolean {
    return lv.nodes.some(n => !!n.cluster);
}

/** 展开的阵列里成员之间的连线（直线，连成员中心） */
function memberLinks(v: VNode, pos: Map<string, { cx: number; cy: number }>): Array<{ x1: number; y1: number; x2: number; y2: number }> {
    const out: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    for (const [a, b] of v.memberPairs ?? []) {
        const p = pos.get(a), q = pos.get(b);
        if (p && q) {
            out.push({ x1: p.cx, y1: p.cy, x2: q.cx, y2: q.cy });
        }
    }
    return out;
}
