import { SchDesign, SchDir, SchEdge, SchEndpoint, SchModule, SchSrc } from '../common/schematic-protocol';

/** Yosys `write_json` 的结构（只取用到的字段） */
interface YosysJson {
    modules: { [name: string]: YosysModule };
}
interface YosysModule {
    attributes?: { [k: string]: string | undefined };
    ports: { [name: string]: { direction: SchDir; bits: Bit[] } };
    cells: { [name: string]: YosysCell };
    netnames: { [name: string]: { hide_name: number; bits: Bit[] } };
}
interface YosysCell {
    type: string;
    attributes?: { [k: string]: string | undefined };
    port_directions?: { [port: string]: SchDir };
    connections: { [port: string]: Bit[] };
}
/** 数字是线的编号；字符串是常数位（'0' / '1' / 'x' / 'z'） */
type Bit = number | string;

/** 只是改个名字的单元（`assign` 生成的 `$buf` 等）：穿过它们仍算直连 */
const WIRE_CELLS = new Set(['$buf', '$pos']);
/** 触发器 / 锁存器的时钟、复位、置位端：数据流不从这里穿过（否则每个寄存器输出都「来自」clk / rst） */
const CONTROL_PINS = new Set(['CLK', 'ARST', 'SRST', 'CLR', 'SET', 'EN', 'ALOAD', 'AD']);

/**
 * 按位对应的单元：输出第 i 位只取决于数据端口的第 i 位（外加选择端等全宽控制端口）。
 * 其他单元（加法、比较、移位……）按「每个输出位取决于全部输入位」处理。
 */
const BITWISE_DATA: { [type: string]: string[] } = {
    $buf: ['A'], $pos: ['A'], $not: ['A'], $and: ['A', 'B'], $or: ['A', 'B'], $xor: ['A', 'B'], $xnor: ['A', 'B'],
    $mux: ['A', 'B'], $bwmux: ['A', 'B'],
    $dff: ['D'], $dffe: ['D'], $adff: ['D'], $adffe: ['D'], $sdff: ['D'], $sdffe: ['D'], $sdffce: ['D'],
    $aldff: ['D'], $aldffe: ['D'], $dffsr: ['D'], $dffsre: ['D'], $dlatch: ['D'], $adlatch: ['D'],
};

/** 驱动一位的东西：模块自己的输入端口、实例的输出端口，或胶水逻辑单元的第 idx 位输出 */
type Driver = { kind: 'endpoint'; key: string } | { kind: 'cell'; cell: string; idx: number };

/**
 * 把 slang（`read_slang --keep-hierarchy`）+ `write_json` 的结果转成框图用的结构图。
 * - 实例（类型不以 `$` 开头的单元）是块；`$` 开头的是胶水逻辑，不画，连线穿过它们（标 viaLogic）。
 * - 位级连接按「驱动端口 → 接收端口」合并成总线，宽度是位数。
 * @param mapSrc 把 src 属性里的文件名（临时目录里的副本）映射回原始路径
 */
export function convertYosysJson(json: YosysJson, mapSrc: (file: string) => string | undefined): SchDesign {
    const modules: { [id: string]: SchModule } = {};
    const instantiated = new Set<string>();
    for (const [id, m] of Object.entries(json.modules)) {
        modules[id] = convertModule(id, m, mapSrc);
        for (const inst of modules[id].instances) {
            instantiated.add(inst.module);
        }
    }
    const roots = Object.keys(modules).filter(id => !instantiated.has(id));
    // 只打开一个 stub 文件时没有别的顶层，黑盒自己就是顶层
    const nonBlackBox = roots.filter(id => !modules[id].blackbox);
    const tops = (nonBlackBox.length ? nonBlackBox : roots)
        .sort((a, b) => Number(!!json.modules[b].attributes?.top) - Number(!!json.modules[a].attributes?.top) || a.localeCompare(b));
    return { tops, modules };
}

function convertModule(id: string, m: YosysModule, mapSrc: (file: string) => string | undefined): SchModule {
    const cells = Object.entries(m.cells ?? {});
    const isInstance = (type: string) => !type.startsWith('$');
    const drivers = new Map<number, Driver[]>();
    const addDriver = (bit: Bit, d: Driver) => {
        if (typeof bit === 'number') {
            const list = drivers.get(bit);
            list ? list.push(d) : drivers.set(bit, [d]);
        }
    };
    /** 接收端：模块自己的输出端口、实例的输入端口；每个端口按位记下 */
    const sinks: Array<{ key: string; bits: Bit[] }> = [];
    const key = (e: SchEndpoint) => `${e.inst ?? ''}\u0000${e.port}`;

    for (const [name, p] of Object.entries(m.ports ?? {})) {
        const k = key({ port: name });
        if (p.direction !== 'output') {
            p.bits.forEach(b => addDriver(b, { kind: 'endpoint', key: k }));
        }
        if (p.direction !== 'input') {
            sinks.push({ key: k, bits: p.bits });
        }
    }
    let logicCells = 0;
    for (const [name, c] of cells) {
        const dirs = c.port_directions ?? {};
        if (isInstance(c.type)) {
            for (const [port, bits] of Object.entries(c.connections)) {
                const k = key({ inst: name, port });
                const dir = dirs[port] ?? 'inout';
                if (dir !== 'input') {
                    bits.forEach(b => addDriver(b, { kind: 'endpoint', key: k }));
                }
                if (dir !== 'output') {
                    sinks.push({ key: k, bits });
                }
            }
        } else {
            if (!WIRE_CELLS.has(c.type)) {
                logicCells++;
            }
            for (const [port, bits] of Object.entries(c.connections)) {
                if (dirs[port] === 'output') {
                    bits.forEach((b, idx) => addDriver(b, { kind: 'cell', cell: name, idx }));
                }
            }
        }
    }

    // 每位的来源端口：直接驱动的端口，或者往回穿过胶水逻辑找到的所有端口。按位缓存，环（寄存器反馈）靠 visiting 截断
    const nums = (bs: Bit[]) => bs.filter((b): b is number => typeof b === 'number');
    /** 每个单元：按位的数据端口 + 全宽依赖的其余输入位 */
    const cellDeps = new Map<string, { perBit: Bit[][]; all: number[] }>();
    const depsOfCell = (cell: string) => {
        let d = cellDeps.get(cell);
        if (!d) {
            const c = m.cells[cell];
            const dirs = c.port_directions ?? {};
            const seq = /dff|dlatch|sr$/.test(c.type);
            const inputs = Object.entries(c.connections).filter(([p]) => dirs[p] !== 'output' && !(seq && CONTROL_PINS.has(p)));
            const outWidth = Math.max(0, ...Object.entries(c.connections).filter(([p]) => dirs[p] === 'output').map(([, bs]) => bs.length));
            const data = BITWISE_DATA[c.type];
            // 宽度对得上才能按位对应（比如 A、B 与 Y 同宽）
            const perBitPorts = data ? inputs.filter(([p, bs]) => data.includes(p) && bs.length === outWidth) : [];
            d = {
                perBit: perBitPorts.map(([, bs]) => bs),
                all: nums(inputs.filter(e => !perBitPorts.includes(e)).flatMap(([, bs]) => bs)),
            };
            cellDeps.set(cell, d);
        }
        return d;
    };
    const inputsOf = (cell: string, idx: number): number[] => {
        const d = depsOfCell(cell);
        return d.perBit.length ? [...nums(d.perBit.map(bs => bs[idx])), ...d.all] : d.all;
    };
    const memo = new Map<number, Map<string, boolean>>();
    const visiting = new Set<number>();
    const depsOf = (bit: number) => (drivers.get(bit) ?? []).flatMap(d => d.kind === 'cell' ? inputsOf(d.cell, d.idx).map(b => ({ b, wire: WIRE_CELLS.has(m.cells[d.cell].type) })) : []);
    // 显式栈的后序遍历：扁平的大核里组合逻辑链很深，递归会爆栈
    const sourcesOf = (root: number): Map<string, boolean> => {
        const stack: Array<{ bit: number; expanded: boolean }> = [{ bit: root, expanded: false }];
        while (stack.length) {
            const top = stack[stack.length - 1];
            if (memo.has(top.bit)) {
                stack.pop();
            } else if (!top.expanded) {
                top.expanded = true;
                visiting.add(top.bit);
                for (const { b } of depsOf(top.bit)) {
                    if (!memo.has(b) && !visiting.has(b)) {
                        stack.push({ bit: b, expanded: false });
                    }
                }
            } else {
                stack.pop();
                const out = new Map<string, boolean>();
                for (const d of drivers.get(top.bit) ?? []) {
                    if (d.kind === 'endpoint') {
                        out.set(d.key, false);
                    }
                }
                // 还在 visiting 里的依赖是环（寄存器反馈），它们的来源会从环外的路径汇进来
                for (const { b, wire } of depsOf(top.bit)) {
                    for (const [src, via] of memo.get(b) ?? []) {
                        // 同一来源既有直连又有经逻辑的路径时，记成直连
                        const v = via || !wire;
                        if (!out.has(src) || (out.get(src) && !v)) {
                            out.set(src, v);
                        }
                    }
                }
                visiting.delete(top.bit);
                memo.set(top.bit, out);
            }
        }
        return memo.get(root)!;
    };

    // 合并：同一对（来源端口、接收端口、是否经过逻辑）的位数加起来
    const bundles = new Map<string, { from: string; to: string; viaLogic: boolean; width: number; bits: number[] }>();
    for (const sink of sinks) {
        for (const bit of sink.bits) {
            if (typeof bit !== 'number') {
                continue;
            }
            for (const [from, viaLogic] of sourcesOf(bit)) {
                if (from === sink.key) {
                    continue;
                }
                const k = `${from}\u0001${sink.key}\u0001${viaLogic}`;
                const b = bundles.get(k);
                if (b) {
                    b.width++;
                    b.bits.push(bit);
                } else {
                    bundles.set(k, { from, to: sink.key, viaLogic, width: 1, bits: [bit] });
                }
            }
        }
    }
    const netName = netNamer(m);
    const endpoint = (k: string): SchEndpoint => {
        const [inst, port] = k.split('\u0000');
        return inst ? { inst, port } : { port };
    };
    const edges: SchEdge[] = [...bundles.values()].map(b => ({
        from: endpoint(b.from), to: endpoint(b.to), width: b.width, viaLogic: b.viaLogic,
        net: b.viaLogic ? undefined : netName(b.bits),
    }));

    const attrs = m.attributes ?? {};
    const isStub = edges.length === 0 && cells.every(([, c]) => WIRE_CELLS.has(c.type));
    return {
        id,
        name: id.split('$')[0],
        ports: Object.entries(m.ports ?? {}).map(([name, p]) => ({ name, dir: p.direction, width: p.bits.length })),
        instances: cells.filter(([, c]) => isInstance(c.type))
            .map(([name, c]) => ({ name, module: c.type, src: parseSrc(c.attributes?.src, mapSrc) })),
        edges,
        logicCells,
        // slang 只把被实例化的空模块标成 blackbox；单独打开一个 stub 时它自己是顶层、不带这个属性。
        // 里面没有实例、只有 slang 给没驱动的输出补的 $buf（输入是 x）、也没有任何连线的模块，就是只有端口的 stub，一样当黑盒
        blackbox: (!!attrs.blackbox && attrs.blackbox !== '0' && !/^0+$/.test(attrs.blackbox)) || isStub,
        src: parseSrc(attrs.src, mapSrc),
    };
}

/** 一组位对应的线名：优先找完全覆盖这些位、名字可见的线 */
function netNamer(m: YosysModule): (bits: number[]) => string | undefined {
    const byFirst = new Map<number, Array<{ name: string; bits: Bit[] }>>();
    for (const [name, n] of Object.entries(m.netnames ?? {})) {
        if (n.hide_name || typeof n.bits[0] !== 'number') {
            continue;
        }
        const list = byFirst.get(n.bits[0] as number);
        list ? list.push({ name, bits: n.bits }) : byFirst.set(n.bits[0] as number, [{ name, bits: n.bits }]);
    }
    return bits => {
        const set = new Set(bits);
        const candidates = byFirst.get(Math.min(...bits)) ?? byFirst.get(bits[0]) ?? [];
        return candidates.find(c => c.bits.length === bits.length && c.bits.every(b => set.has(b as number)))?.name;
    };
}

/** `file.sv:10.19` / `file.sv:10.3-12.7`（可能有多段，用 `|` 分隔）→ 第一段 */
function parseSrc(src: string | undefined, mapSrc: (file: string) => string | undefined): SchSrc | undefined {
    const m = src?.split('|')[0].match(/^(.*):(\d+)(?:\.(\d+))?/);
    if (!m) {
        return undefined;
    }
    const file = mapSrc(m[1]);
    return file ? { file, line: Number(m[2]), col: m[3] ? Number(m[3]) : undefined } : undefined;
}
