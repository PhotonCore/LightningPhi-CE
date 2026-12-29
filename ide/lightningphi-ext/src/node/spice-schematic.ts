import * as fs from 'fs';
import * as path from 'path';
import {
    MAX_DEVICE_BLOCKS, SchAnalog, SchAnalogDevice, SchDesign, SchDir, SchEdge, SchGroup, SchInstance, SchModule, SchPort, SchSymbol, isSupplyNet,
} from '../common/schematic-protocol';

/**
 * SPICE 网表 → 结构图（ P3、）。每个 .subckt 是一个模块，X 实例（引用本网表里定义的子电路）是块；
 * 模块间的连线：同一个网络上的子电路实例引脚和本模块引脚之间连起来。
 * 叶子电路（里面没有子电路实例）里的器件是下一层：管子、R / C / L、二极管、独立源，以及引用 PDK 器件子电路的 X 实例
 * （sg13g2 的 MOS 就是这样）按类型映射到电路符号（deviceSymbol），识别出差分对和电流镜（recognizeGroups），
 * 随 SchModule.analog 交给前端按模拟电路方式排版。有器件映射不到符号时回落成通用方块，器件数超过 MAX_DEVICE_BLOCKS 时一个都不画，
 * 原因记在 SchModule.deviceLayout。
 * 非叶子电路里与子电路实例并列的裸器件（testbench 的源和负载、既有子电路又有管子的电路）同样画成符号（deviceLayout.mode 为 mixed），
 * 数量超过上限时只计数（logicCells）。
 * SPICE 没有端口方向，按引脚名猜：in* 是输入，out* 是输出，其余（电源、偏置、双向）当作 inout；CDL 的 *.PININFO 优先。
 * .include 的文件一起读（相对当前文件）；.lib 是 PDK 模型库，不读。网表是唯一来源，只读。
 */

const MAX_INCLUDE_DEPTH = 6;
const MAX_BYTES = 16 << 20;

const INPUT_PIN = /^(in|inp|inn|ip|im|iin.*|vin.*|in_?[pn]?\d*|in_.*|.*_in|ref.*|vref.*|clk.*|en|enb?|enable.*|rst.*|sel.*|ctrl.*|d\d*|a\d*|b\d*)$/i;
const OUTPUT_PIN = /^(out|outp|outn|op|on|o|y|q|qb|vout.*|out_?.*|.*_out)$/i;
function pinDir(name: string): SchDir {
    return isSupplyNet(name) ? 'inout' : INPUT_PIN.test(name) ? 'input' : OUTPUT_PIN.test(name) ? 'output' : 'inout';
}

export interface Line {
    text: string;
    file: string;
    line: number;
}

interface RawInstance {
    name: string;
    nodes: string[];
    /** X 实例引用的子电路（小写）；其他器件为空 */
    sub?: string;
    /** 器件的模型名（M 的第 6 个字段、没定义的 X 的子电路名……），画器件块时当类型 */
    model?: string;
    /** 器件行上节点（和模型名）之后的内容：值和参数。标注、结构识别（参数相同）用 */
    rest?: string[];
    src: Line;
}

const MOS_N = /nmos|nfet|n_?ch|cmosn|(^|[^a-z])n(_|\d|$)/;
const MOS_P = /pmos|pfet|p_?ch|cmosp|(^|[^a-z])p(_|\d|$)/;

/**
 * 器件 → 电路符号；映射不到返回 undefined。
 * M / Q：`.model` 声明的类型优先，没有再按模型名；X（PDK 器件子电路）按模型名和节点数；D / R / C / L / V / I 按器件字母。
 */
export function deviceSymbol(kind: string, model: string | undefined, count: number, modelTypes: ReadonlyMap<string, string> = new Map()): SchSymbol | undefined {
    const m = (model ?? '').toLowerCase();
    const declared = modelTypes.get(m) ?? '';
    const mosByName = (): SchSymbol | undefined => MOS_P.test(m) && !MOS_N.test(m) ? 'pmos' : MOS_N.test(m) && !MOS_P.test(m) ? 'nmos' : undefined;
    const bjtByName = (): SchSymbol | undefined => /pnp/.test(m) ? 'pnp' : /npn/.test(m) ? 'npn' : undefined;
    switch (kind) {
        case 'm': return /^nmos|^nch$/.test(declared) ? 'nmos' : /^pmos|^pch$/.test(declared) ? 'pmos' : mosByName();
        case 'q': return declared === 'npn' || declared === 'pnp' ? declared : bjtByName();
        case 'd': return 'diode';
        case 'r': return 'res';
        case 'c': return 'cap';
        case 'l': return 'ind';
        case 'v': return 'vsource';
        case 'i': return 'isource';
        case 'x':
            if (count === 4 && /mos|fet/.test(m)) {
                return mosByName();
            }
            if ((count === 3 || count === 4) && /npn|pnp/.test(m)) {
                return bjtByName();
            }
            if ((count === 2 || count === 3) && /(^|_)(rsi|rppd|rhigh|res)/.test(m)) {
                return 'res';
            }
            if ((count === 2 || count === 3) && /cap|mim/.test(m)) {
                return 'cap';
            }
            if (count === 2 && /dio|antenna/.test(m)) {
                return 'diode';
            }
            return undefined;
        default: return undefined;
    }
}

/** 器件的引脚名和方向：按符号（没有符号按器件字母）定 */
function devicePins(kind: string, symbol: SchSymbol | undefined, count: number): Array<{ name: string; dir: SchDir }> {
    const io = (names: string[], dirs: SchDir[] = []) => names.map((name, i) => ({ name, dir: dirs[i] ?? 'inout' }));
    const mos = io(['d', 'g', 's', 'b'], ['output', 'input', 'inout', 'inout']);
    const bjt = () => io(['c', 'b', 'e', 's'].slice(0, Math.max(3, Math.min(4, count))), ['output', 'input', 'inout', 'inout']);
    switch (symbol) {
        case 'nmos': case 'pmos': return mos;
        case 'npn': case 'pnp': return bjt();
        case 'diode': return io(['a', 'k']);
        case 'res': case 'cap': case 'ind': return io(['p', 'n', 'b'].slice(0, Math.max(2, Math.min(3, count))));
        case 'vsource': case 'isource': return io(['p', 'n']);
        default:
    }
    switch (kind) {
        case 'm': return mos;
        case 'q': return bjt();
        case 'd': return io(['a', 'k']);
        case 'e': case 'g': return io(['p', 'n', 'cp', 'cn'], ['output', 'inout', 'input', 'input']);
        case 'x': return io(Array.from({ length: count }, (_, i) => `p${i + 1}`));
        default: return io(['p', 'n']);
    }
}

/** 器件行的节点数（不含模型名和参数）、模型名和节点之后的值 / 参数 */
function deviceNodes(kind: string, tokens: string[]): { nodes: string[]; model?: string; rest: string[] } {
    const end = paramStart(tokens);
    const body = tokens.slice(1, end);
    const n = kind === 'm' ? 4 : kind === 'e' || kind === 'g' ? 4 : kind === 'q' ? (body.length >= 5 ? 4 : 3) : 2;
    const model = kind === 'm' || kind === 'q' || kind === 'd' ? body[n] : undefined;
    return { nodes: body.slice(0, n), model, rest: [...body.slice(n + (model === undefined ? 0 : 1)), ...tokens.slice(end)] };
}

/** 晶体管（和 BJT）的三个端：输出（漏 / 集电）、控制（栅 / 基）、公共（源 / 发射）；其他符号没有 */
const TRANSISTOR: Partial<Record<SchSymbol, { out: string; ctl: string; com: string }>> = {
    nmos: { out: 'd', ctl: 'g', com: 's' }, pmos: { out: 'd', ctl: 'g', com: 's' },
    npn: { out: 'c', ctl: 'b', com: 'e' }, pnp: { out: 'c', ctl: 'b', com: 'e' },
};

/** recognizeGroups 的输入：器件加上模型名（匹配用，不输出） */
export interface AnalogDevice extends SchAnalogDevice {
    model?: string;
}

/**
 * 在叶子电路的器件里识别电流镜和差分对（确定性规则，网表是唯一来源）：
 * - 电流镜：同符号、同模型、栅网络相同（不是电源）、源网络相同的管子里，有栅漏相连（二极管接法）的参考管，其余漏极不接栅的是镜像管；
 * - 差分对：同符号、同模型、同参数、源网络相同（不是电源）的恰好两个管子，栅极不同、漏极不同、都不是二极管接法；
 *   源极共点处只有一个同极性的管子漏极时，它是尾电流管。
 * 一个器件最多属于一个结构，电流镜先认（尾电流管常是镜像管）。
 */
export function recognizeGroups(devices: AnalogDevice[]): SchGroup[] {
    const claimed = new Set<string>();
    const groups: SchGroup[] = [];
    const net = (d: AnalogDevice, pin: string) => d.pins[pin];
    const ts = devices.filter(d => TRANSISTOR[d.symbol]);
    const bucket = (list: AnalogDevice[], key: (d: AnalogDevice) => string | undefined) => {
        const m = new Map<string, AnalogDevice[]>();
        for (const d of list) {
            const k = key(d);
            if (k !== undefined) {
                m.set(k, [...m.get(k) ?? [], d]);
            }
        }
        return [...m.values()];
    };
    const pinOf = (d: AnalogDevice) => TRANSISTOR[d.symbol]!;
    const diode = (d: AnalogDevice) => !!net(d, pinOf(d).out) && net(d, pinOf(d).out) === net(d, pinOf(d).ctl);

    for (const g of bucket(ts, d => {
        const t = pinOf(d), gate = net(d, t.ctl), src = net(d, t.com);
        return !gate || !src || isSupplyNet(gate) ? undefined : `${d.symbol}|${d.model ?? ''}|${gate}|${src}`;
    })) {
        const refs = g.filter(diode);
        const copies = g.filter(d => !diode(d));
        if (refs.length && copies.length) {
            const members = [refs[0], ...copies].map(d => d.inst);
            members.forEach(m => claimed.add(m));
            groups.push({ kind: 'mirror', members });
        }
    }

    const rest = ts.filter(d => !claimed.has(d.inst));
    for (const g of bucket(rest, d => {
        const src = net(d, pinOf(d).com);
        return !src || isSupplyNet(src) ? undefined : `${d.symbol}|${d.model ?? ''}|${(d.params ?? '').toLowerCase().split(/\s+/).sort().join(' ')}|${src}`;
    })) {
        if (g.length !== 2) {
            continue;
        }
        const [a, b] = g;
        const ta = pinOf(a), tb = pinOf(b);
        if (net(a, ta.ctl) === net(b, tb.ctl) || net(a, ta.out) === net(b, tb.out) || diode(a) || diode(b)) {
            continue;
        }
        const src = net(a, ta.com);
        const tails = ts.filter(d => !claimed.has(d.inst) && d !== a && d !== b && d.symbol === a.symbol && net(d, pinOf(d).out) === src);
        const members = [a.inst, b.inst];
        members.forEach(m => claimed.add(m));
        const group: SchGroup = { kind: 'diffpair', members };
        if (tails.length === 1) {
            group.tail = tails[0].inst;
            claimed.add(tails[0].inst);
        }
        groups.push(group);
    }
    return groups;
}

interface RawSubckt {
    name: string;
    pins: string[];
    items: RawInstance[];
    src?: Line;
    /** CDL 的 *.PININFO 给出的方向（引脚名小写 → 方向） */
    dirs?: Map<string, SchDir>;
}

/** 读文件（含 .include），合并续行（+ 开头），去掉注释 */
/** 读网表，跟随 .include（不跟随 .lib）；baseDir：顶层文件里相对路径的 .include 从哪里找，缺省是文件所在目录 */
export async function readLines(file: string, depth: number, seen: Set<string>, notes: string[], baseDir = path.dirname(file)): Promise<Line[]> {
    if (seen.has(file)) {
        return [];
    }
    seen.add(file);
    const st = await fs.promises.stat(file);
    if (st.size > MAX_BYTES) {
        throw new Error(`${path.basename(file)} is larger than ${MAX_BYTES >> 20} MB`);
    }
    const raw = (await fs.promises.readFile(file, 'utf8')).split(/\r?\n/);
    const out: Line[] = [];
    let first = true;
    for (let i = 0; i < raw.length; i++) {
        let text = raw[i];
        // 顶层文件的第一行是标题（SPICE 仿真网表的规矩）；CDL 和只装子电路的库文件没有标题行，第一行就是 .SUBCKT / .include 这类语句
        if (first && depth === 0 && !/\.cdl$/i.test(file) && !/^\s*\./.test(text)) {
            first = false;
            continue;
        }
        first = false;
        // CDL 的引脚方向：*.PININFO A:I Y:O VDD:B（注释形式），留给解析器
        if (/^\s*\*\.pininfo\b/i.test(text)) {
            out.push({ text: text.replace(/^\s*\*/, ''), file, line: i + 1 });
            continue;
        }
        text = text.replace(/\s[$;].*$/, '').replace(/^\s+/, '');
        if (!text || text.startsWith('*')) {
            continue;
        }
        if (text.startsWith('+')) {
            if (out.length) {
                out[out.length - 1].text += ` ${text.slice(1)}`;
            }
            continue;
        }
        const inc = /^\.inc(?:lude)?\s+["']?([^"'\s]+)["']?/i.exec(text);
        if (inc) {
            const target = path.resolve(depth === 0 ? baseDir : path.dirname(file), inc[1]);
            if (depth < MAX_INCLUDE_DEPTH && fs.existsSync(target)) {
                out.push(...await readLines(target, depth + 1, seen, notes));
            } else {
                notes.push(`not read: .include ${inc[1]} (${fs.existsSync(target) ? 'too deep' : 'not found'})`);
            }
            continue;
        }
        out.push({ text, file, line: i + 1 });
    }
    return out;
}

/** 器件字母 → 没有模型名时块上显示的类型 */
const DEVICE_KIND: Record<string, string> = {
    r: 'resistor', c: 'capacitor', l: 'inductor', v: 'voltage source', i: 'current source', d: 'diode', m: 'MOSFET', q: 'BJT',
    e: 'VCVS', g: 'VCCS', f: 'CCCS', h: 'CCVS', b: 'behavioral source', k: 'coupling', t: 'line', s: 'switch', w: 'switch',
};

/** 参数（k=v、params:）开始的位置 */
function paramStart(tokens: string[]): number {
    const i = tokens.findIndex(t => t.includes('=') || /^params:$/i.test(t));
    return i < 0 ? tokens.length : i;
}

export async function parseSpiceHierarchy(file: string): Promise<{ design: SchDesign; notes: string[] }> {
    const notes: string[] = [];
    const lines = await readLines(file, 0, new Set(), notes);
    const top: RawSubckt = { name: path.basename(file).replace(/\.[^.]+$/, ''), pins: [], items: [] };
    const subckts = new Map<string, RawSubckt>();
    /** .model 声明的类型（模型名小写 → nmos / pmos / npn / pnp / d …） */
    const modelTypes = new Map<string, string>();
    let cur = top;
    let inControl = false;
    for (const l of lines) {
        const tokens = l.text.split(/\s+/).filter(Boolean);
        const head = tokens[0].toLowerCase();
        if (head === '.control') {
            inControl = true;
            continue;
        }
        if (head === '.endc') {
            inControl = false;
            continue;
        }
        if (inControl) {
            continue;
        }
        if (head === '.subckt') {
            const end = paramStart(tokens);
            cur = { name: tokens[1], pins: tokens.slice(2, end), items: [], src: l };
            subckts.set(tokens[1].toLowerCase(), cur);
            continue;
        }
        if (head === '.ends') {
            cur = top;
            continue;
        }
        if (head === '.pininfo') {
            cur.dirs ??= new Map();
            for (const t of tokens.slice(1)) {
                const [pin, d] = t.split(':');
                const dir: SchDir | undefined = /^i$/i.test(d ?? '') ? 'input' : /^o$/i.test(d ?? '') ? 'output' : /^b$/i.test(d ?? '') ? 'inout' : undefined;
                if (pin && dir) {
                    cur.dirs.set(pin.toLowerCase(), dir);
                }
            }
            continue;
        }
        if (head === '.model' && tokens.length > 2) {
            modelTypes.set(tokens[1].toLowerCase(), /^[a-z]+/i.exec(tokens[2])?.[0].toLowerCase() ?? '');
            continue;
        }
        if (head.startsWith('.')) {
            continue;
        }
        const kind = head[0];
        if (kind === 'x') {
            // CDL 的实例行在节点和子电路名之间可以有一个 /
            const xt = tokens.filter(t => t !== '/');
            const end = paramStart(xt);
            const body = xt.slice(1, end);
            cur.items.push({ name: tokens[0], nodes: body.slice(0, -1), sub: body[body.length - 1]?.toLowerCase(), rest: xt.slice(end), src: l });
        } else if (/[a-z]/.test(kind)) {
            const { nodes, model, rest } = deviceNodes(kind, tokens);
            cur.items.push({ name: tokens[0], nodes, model: model?.toLowerCase(), rest, src: l });
        }
    }

    const modules: { [id: string]: SchModule } = {};
    const used = new Set<string>();
    const toModule = (s: RawSubckt, id: string): SchModule => {
        // 方向：CDL 的 *.PININFO 优先，否则按引脚名猜
        const dirOf = (sub: RawSubckt | undefined, pin: string) => sub?.dirs?.get(pin.toLowerCase()) ?? pinDir(pin);
        const ports: SchPort[] = s.pins.map(p => ({ name: p, dir: dirOf(s, p), width: 1 }));
        const instances: SchInstance[] = [];
        let devices = 0;
        // 网络 → 连在上面的端点（子电路实例的引脚、本模块的引脚）
        const nets = new Map<string, Array<{ inst?: string; port: string; dir: SchDir }>>();
        const at = (net: string) => {
            const k = net.toLowerCase();
            const list = nets.get(k) ?? [];
            nets.set(k, list);
            return list;
        };
        s.pins.forEach(p => at(p).push({ port: p, dir: dirOf(s, p) }));
        // 叶子电路（没有子电路实例）：器件就是下一层；非叶子电路里的裸器件和子电路块并列。数量不多时画出来
        const leaf = !s.items.some(it => it.sub && subckts.has(it.sub));
        const bareCount = s.items.filter(it => !(it.sub && subckts.has(it.sub))).length;
        const drawDevices = bareCount > 0 && bareCount <= MAX_DEVICE_BLOCKS;
        const analogDevices: AnalogDevice[] = [];
        let unmapped: string | undefined;
        for (const it of s.items) {
            const def = it.sub ? subckts.get(it.sub) : undefined;
            if (!def) {
                devices++;
                if (drawDevices) {
                    const kind = it.name[0].toLowerCase();
                    const model = kind === 'x' ? it.sub : it.model;
                    const symbol = deviceSymbol(kind, model, it.nodes.length, modelTypes);
                    const pins = devicePins(kind, symbol, it.nodes.length);
                    const id = `(device)${kind}:${model ?? kind}:${pins.length}`;
                    modules[id] ??= {
                        id, name: model ?? DEVICE_KIND[kind] ?? kind.toUpperCase(), blackbox: true, instances: [], edges: [], logicCells: 0, symbol,
                        ports: pins.map(p => ({ name: p.name, dir: p.dir, width: 1 })),
                    };
                    instances.push({ name: it.name, module: id, src: { file: it.src.file, line: it.src.line } });
                    it.nodes.forEach((n, i) => pins[i] && at(n).push({ inst: it.name, port: pins[i].name, dir: pins[i].dir }));
                    if (symbol) {
                        const rest = (it.rest ?? []).join(' ');
                        analogDevices.push({
                            inst: it.name, symbol, model, params: rest || undefined,
                            pins: Object.fromEntries(it.nodes.flatMap((n, i) => pins[i] ? [[pins[i].name, n.toLowerCase()]] : [])),
                            detail: TRANSISTOR[symbol] || symbol === 'diode' ? model : rest || undefined,
                        });
                    } else {
                        unmapped ??= `${it.name} (${model ?? DEVICE_KIND[kind] ?? kind.toUpperCase()})`;
                    }
                }
                continue;
            }
            used.add(it.sub!);
            instances.push({ name: it.name, module: it.sub!, src: { file: it.src.file, line: it.src.line } });
            // 实例的节点按位置对应子电路的引脚
            it.nodes.forEach((n, i) => {
                const pin = def.pins[i];
                if (pin) {
                    at(n).push({ inst: it.name, port: pin, dir: dirOf(def, pin) });
                }
            });
        }
        const edges: SchEdge[] = [];
        for (const [net, ends] of nets) {
            if (ends.length < 2) {
                continue;
            }
            // 驱动端：本模块的输入引脚，或实例的输出引脚；都没有就取第一个
            const driver = ends.find(e => !e.inst && e.dir === 'input') ?? ends.find(e => e.inst && e.dir === 'output') ?? ends[0];
            for (const e of ends) {
                if (e !== driver) {
                    edges.push({ from: { inst: driver.inst, port: driver.port }, to: { inst: e.inst, port: e.port }, width: 1, viaLogic: false, net });
                }
            }
        }
        let deviceLayout: SchModule['deviceLayout'];
        let analog: SchAnalog | undefined;
        if (leaf && s.items.length > 0 && !drawDevices) {
            deviceLayout = { mode: 'blocks', reason: 'too-many', count: s.items.length };
        } else if (!leaf && bareCount > MAX_DEVICE_BLOCKS) {
            deviceLayout = { mode: 'mixed', reason: 'too-many', count: bareCount };
        } else if (drawDevices) {
            if (unmapped && leaf) {
                deviceLayout = { mode: 'blocks', reason: 'unmapped', detail: unmapped };
            } else {
                // 非叶子电路里映射不到符号的器件（没定义的子电路……）单独画成通用方块，不拖累别的器件
                deviceLayout = leaf ? { mode: 'analog' } : unmapped ? { mode: 'mixed', unmapped } : { mode: 'mixed' };
                analog = {
                    devices: analogDevices.map(({ model: _model, ...d }) => d),
                    groups: recognizeGroups(analogDevices),
                };
            }
        }
        return {
            id, name: s.name, ports, instances, edges, logicCells: devices, deviceLayout, analog,
            // 只有引脚、里面没有任何东西的子电路（引用的外部宏）当黑盒
            blackbox: s !== top && s.items.length === 0,
            src: s.src ? { file: s.src.file, line: s.src.line } : { file, line: 1 },
        };
    };
    for (const [id, s] of subckts) {
        modules[id] = toModule(s, id);
    }
    const tops: string[] = [];
    // 网表本身（子电路之外的部分）有子电路实例时，它就是顶层（testbench）；
    // 一个子电路都没有的平铺网表（晶体管级测试平台），顶层本身就是唯一的模块，里面画器件
    if (top.items.some(it => it.sub && subckts.has(it.sub)) || (!subckts.size && top.items.length)) {
        const id = `(top)${top.name}`;
        modules[id] = toModule(top, id);
        tops.push(id);
    }
    tops.push(...[...subckts.keys()].filter(k => !used.has(k)).sort());
    return { design: { kind: 'spice', tops, modules }, notes };
}
