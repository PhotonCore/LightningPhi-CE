/**
 * PIC spec 的读取端：把 schema 2 的文件转成 PDS 用的视图（器件列表 + 由组合推出的器件数 + 拓扑展开结果）。
 *
 * 格式的唯一来源是 DSE 仓库 docs/mlir/09-config.md §8；拓扑简写的展开规则是 DSE 仓库导出的 topologies.json
 * （scripts/common/photonics/topologies.json，format 1，不复制进本仓库，运行时从工作区读）。
 * 校验以 DSE 侧的 load_spec 为准，这里只读：形状不对给出一句原因，不重做 §8.7 的全部校验；
 * 显式网表的连线自洽性（实例 / 端口存在、端点不重复、无悬空）与 load_spec 同口径，见 netlistProblems。
 */
import type { PicCell, PicSpec } from './pds-protocol';
import type { MeshMzi, PicCircuit, UnitInstance } from './pic-topology';

/** topologies.json 在工作区里的位置（相对工作区根） */
export const TOPOLOGIES_REL = 'scripts/common/photonics/topologies.json';
export const TOPOLOGIES_FORMAT = 1;

export interface TopologyLoop { var: string; start: string; stop: string; step?: string }

export interface TopologyArrangement {
    loops: TopologyLoop[];
    column: string;
    pair: string;
    n_units: string;
    depth?: string;
}

export interface TopologyRules {
    params: Record<string, { kind: string; min?: number; max?: number; values?: string[]; of?: string; required?: boolean }>;
    modes: string;
    unit_ports: { in: string[]; out: string[] };
    per_mode: Record<string, number>;
    arrangements: Record<string, TopologyArrangement>;
}

export interface TopologyTable {
    format: number;
    device_ports?: Record<string, string[]>;
    topologies: Record<string, TopologyRules>;
    conformance?: Record<string, Record<string, { n_units: number; sites?: Array<[number, number]> }>>;
}

// ---------------------------------------------------------------- 整数表达式求值器

type Expr = (vars: Record<string, number>) => number;

const TOKEN = /\s*(?:(\d+)|([A-Za-z_]\w*)|(\/\/|[-+*%()]))/y;

/** 文法：整数字面量、变量名、+ - * // %、一元负号、括号；// 向下取整除，% 取余的符号跟除数（同 Python） */
export function compileExpr(src: string): Expr {
    const tokens: string[] = [];
    let end = 0;
    while (src.slice(end).trim()) {
        TOKEN.lastIndex = end;
        const m = TOKEN.exec(src);
        if (!m) {
            throw new Error(`expression "${src}": unexpected character at ${end}`);
        }
        tokens.push(m[1] ?? m[2] ?? m[3]);
        end = TOKEN.lastIndex;
    }
    let i = 0;
    const peek = () => tokens[i];
    const expect = (t: string) => {
        if (tokens[i++] !== t) {
            throw new Error(`expression "${src}": expected ${t}`);
        }
    };
    const atom = (): Expr => {
        const t = tokens[i++];
        if (t === undefined) {
            throw new Error(`expression "${src}": unexpected end`);
        }
        if (t === '(') {
            const e = sum();
            expect(')');
            return e;
        }
        if (/^\d+$/.test(t)) {
            const v = Number(t);
            return () => v;
        }
        if (/^[A-Za-z_]/.test(t)) {
            return vars => {
                if (!(t in vars)) {
                    throw new Error(`expression "${src}": unknown variable ${t}`);
                }
                return vars[t];
            };
        }
        throw new Error(`expression "${src}": unexpected ${t}`);
    };
    const unary = (): Expr => {
        if (peek() === '-') {
            i++;
            const e = unary();
            return vars => -e(vars);
        }
        return atom();
    };
    const product = (): Expr => {
        let l = unary();
        while (peek() === '*' || peek() === '//' || peek() === '%') {
            const op = tokens[i++];
            const lhs = l;
            const r = unary();
            l = vars => {
                const a = lhs(vars), b = r(vars);
                if (op === '*') {
                    return a * b;
                }
                if (b === 0) {
                    throw new Error(`expression "${src}": division by zero`);
                }
                return op === '//' ? Math.floor(a / b) : a - b * Math.floor(a / b);
            };
        }
        return l;
    };
    const sum = (): Expr => {
        let l = product();
        while (peek() === '+' || peek() === '-') {
            const op = tokens[i++];
            const lhs = l;
            const r = product();
            l = vars => op === '+' ? lhs(vars) + r(vars) : lhs(vars) - r(vars);
        }
        return l;
    };
    const e = sum();
    if (i !== tokens.length) {
        throw new Error(`expression "${src}": unexpected ${tokens[i]}`);
    }
    return e;
}

const MAX_UNITS = 2_000_000;

/** 单元的位置 [列, pair]（按列、pair 排序，同导出的 conformance）：按 loops（嵌套 for，stop 不含）枚举 */
export function unitSites(rules: TopologyRules, arrangement: string, n: number): Array<[number, number]> {
    const arr = rules.arrangements[arrangement];
    if (!arr) {
        throw new Error(`unknown arrangement "${arrangement}"`);
    }
    const loops = arr.loops.map(l => ({ var: l.var, start: compileExpr(l.start), stop: compileExpr(l.stop), step: compileExpr(l.step ?? '1') }));
    const column = compileExpr(arr.column);
    const pair = compileExpr(arr.pair);
    const sites: Array<[number, number]> = [];
    const vars: Record<string, number> = { N: n };
    const walk = (depth: number) => {
        if (depth === loops.length) {
            if (sites.length >= MAX_UNITS) {
                throw new Error('topology expands to too many units');
            }
            sites.push([column(vars), pair(vars)]);
            return;
        }
        const l = loops[depth];
        const step = l.step(vars);
        if (step === 0) {
            throw new Error(`loop ${l.var}: step is 0`);
        }
        const stop = l.stop(vars);
        for (let v = l.start(vars); step > 0 ? v < stop : v > stop; v += step) {
            vars[l.var] = v;
            walk(depth + 1);
        }
        delete vars[l.var];
    };
    walk(0);
    return sites.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

/** 用表里的 conformance 自测求值器；返回不一致的说明（空 = 一致） */
export function conformanceProblems(table: TopologyTable): string[] {
    const out: string[] = [];
    for (const [key, byN] of Object.entries(table.conformance ?? {})) {
        const [topo, arr] = key.split('/');
        const rules = table.topologies[topo];
        if (!rules?.arrangements[arr]) {
            out.push(`${key}: not in the table`);
            continue;
        }
        for (const [n, want] of Object.entries(byN)) {
            try {
                const sites = unitSites(rules, arr, Number(n));
                const nUnits = compileExpr(rules.arrangements[arr].n_units)({ N: Number(n) });
                if (sites.length !== want.n_units || nUnits !== want.n_units) {
                    out.push(`${key} N=${n}: ${sites.length} units enumerated / n_units=${nUnits}, expected ${want.n_units}`);
                } else if (want.sites && JSON.stringify(sites) !== JSON.stringify(want.sites)) {
                    out.push(`${key} N=${n}: unit sites differ from the exported ones`);
                }
            } catch (e) {
                out.push(`${key} N=${n}: ${e instanceof Error ? e.message : e}`);
            }
        }
    }
    return out;
}

/** topologies.json 的格式与自测；不合格返回原因，合格返回 undefined */
export function topologyTableProblem(table: unknown): string | undefined {
    const t = table as TopologyTable | undefined;
    if (!isObject(t) || !isObject(t.topologies)) {
        return `${TOPOLOGIES_REL}: expected an object with "topologies"`;
    }
    if (t.format !== TOPOLOGIES_FORMAT) {
        return `${TOPOLOGIES_REL}: format ${String(t.format)} is not supported (this IDE reads format ${TOPOLOGIES_FORMAT})`;
    }
    const bad = conformanceProblems(t);
    return bad.length ? `${TOPOLOGIES_REL}: the IDE's evaluator disagrees with the exported conformance data: ${bad[0]}` : undefined;
}

// ---------------------------------------------------------------- spec 视图

export interface SpecView {
    /** PDS 用的规范形式：cells 是器件列表（schema 2 由 devices 推出，count 是展开结果） */
    spec: PicSpec;
    /** 展开结果里每个设计任务（PicCell.device ?? type）的实例数 */
    counts: Record<string, number>;
    /** 内置 / 导出拓扑的光路（只有 mzi-mesh 有图） */
    circuit?: PicCircuit;
    warnings: string[];
    /** 显式网表里的组合器件（cells 段，如微环）：设计任务按它算，而不是按里面的原语（foldComposites） */
    composites?: PicCell[];
}

/**
 * 把组合器件折成一个设计任务：同名任务的原语条目换成组合器件本身（类型、数量、fom 取自 cells 段）。
 * 只给 LightningPDS 用：SpecView.cells / counts 的口径和 DSE load_spec 一致（按原语计），不改。
 */
export function foldComposites(cells: PicCell[], counts: Record<string, number>, composites: PicCell[]): { cells: PicCell[]; counts: Record<string, number> } {
    const out = { cells: [...cells], counts: { ...counts } };
    for (const c of composites) {
        const i = out.cells.findIndex(x => x.device === c.device);
        out.cells = out.cells.filter(x => x.device !== c.device);
        out.cells.splice(i < 0 ? out.cells.length : i, 0, c);
        out.counts[c.device!] = c.count ?? 0;
    }
    return out;
}

/**
 * cells 段里能当一个设计任务的组合器件：它的原语都归同一个任务名、且那个任务名下没有别的原语，
 * 各原语在顶层的实例数除以单元内个数得到同一个整数。对不上的不折（保持按原语显示）。
 */
function compositesOf(cells: Record<string, unknown>, nameOf: Record<string, string>, placed: Record<string, number>): PicCell[] {
    const out: PicCell[] = [];
    for (const [type, cell] of Object.entries(cells)) {
        if (!isObject(cell) || !isObject(cell.instances)) {
            continue;
        }
        const per: Record<string, number> = {};
        for (const key of Object.values(cell.instances)) {
            per[String(key)] = (per[String(key)] ?? 0) + 1;
        }
        const keys = Object.keys(per);
        const names = new Set(keys.map(k => nameOf[k]));
        const [device] = names;
        const ratios = new Set(keys.map(k => (placed[k] ?? 0) / per[k]));
        const [count] = ratios;
        if (keys.length && names.size === 1 && device && ratios.size === 1 && Number.isInteger(count)
            && Object.keys(nameOf).every(k => nameOf[k] !== device || k in per)) {
            out.push({ type, device, count, fom: isObject(cell.fom) ? cell.fom as Record<string, number> : undefined });
        }
    }
    return out;
}

function isObject(v: unknown): v is Record<string, unknown> {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** schema 2 里任何位置出现 count 键的路径（DSE：数量由组合推出，不许手写，§8.1）；没有返回 undefined */
function findCountKey(o: unknown, path: string): string | undefined {
    if (Array.isArray(o)) {
        for (let i = 0; i < o.length; i++) {
            const hit = findCountKey(o[i], `${path}[${i}]`);
            if (hit) {
                return hit;
            }
        }
    } else if (isObject(o)) {
        for (const [k, v] of Object.entries(o)) {
            if (k === 'count') {
                return `${path}.count`;
            }
            const hit = findCountKey(v, `${path}.${k}`);
            if (hit) {
                return hit;
            }
        }
    }
    return undefined;
}

/** 与 DSE 的 _extra_keys 同口径：不在允许集合里、也不以下划线开头的键是拼写错误 */
function checkKnownKeys(obj: Record<string, unknown>, allowed: string[], where: string): void {
    const bad = Object.keys(obj).find(k => !allowed.includes(k) && !k.startsWith('_'));
    if (bad !== undefined) {
        throw new Error(`schema 2: ${where}: unknown key "${bad}" (allowed: ${[...allowed].sort().join(', ')})`);
    }
}

const EXPLICIT_TOP_KEYS = ['instances', 'nets', 'ports', 'placement'];

/** devices.<键>.manifest 形如 pic/devices/<器件>/…：设计任务就放在那个目录，否则用键名 */
function deviceName(key: string, manifest: unknown): string {
    const m = typeof manifest === 'string' ? /^pic\/devices\/([^/]+)\//.exec(manifest) : null;
    return m ? m[1] : key;
}

/**
 * 读出的 spec → 视图。只读 schema 2（与 DSE load_spec 一致，schema 1 已删除 ）；数量只由 top 的展开推出。
 * 拓扑简写需要 table；没有就抛错（调用方把原因显示出来）。
 */
export function normalizeSpec(raw: unknown, table?: TopologyTable, tableProblem?: string): SpecView {
    if (!isObject(raw)) {
        throw new Error('expected a JSON object');
    }
    if (raw.schema === 1) {
        throw new Error('schema 1 (array + cells[].count) is no longer supported; migrate the spec to schema 2 (DSE docs/mlir/09-config.md §8)');
    }
    if (raw.schema !== 2) {
        throw new Error(`schema ${raw.schema === undefined ? 'is missing' : `${JSON.stringify(raw.schema)} is not supported`} (expected 2; DSE docs/mlir/09-config.md §8)`);
    }
    return normalizeSchema2(raw, table, tableProblem);
}

const MAX_REPORTED = 5;
const NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const ENDPOINT_RE = /^([A-Za-z][A-Za-z0-9_]*)\.([A-Za-z][A-Za-z0-9_]*)$/;

/**
 * 显式网表的连线是否自洽，口径同 DSE load_spec 的 _check_netlist：端点是 <实例>.<端口>、实例存在、端口属于器件、
 * 每个内部端点在 nets / ports 里至多出现一次、每个实例端口都在 nets 里或经 ports 对外暴露。
 * 没有端口表（table.device_ports 缺失）或器件类型不在表里时，只做不需要端口表的检查。返回全部问题（空 = 自洽）。
 */
export function netlistProblems(top: Record<string, unknown>, devices: Record<string, unknown>, devicePorts?: Record<string, string[]>): string[] {
    const out: string[] = [];
    if (!Array.isArray(top.nets) || !isObject(top.ports)) {
        return ['top.nets must be an array and top.ports an object'];
    }
    const insts = top.instances as Record<string, { device: string }>;
    const portsOf = (instance: string): string[] | undefined => {
        const type = (devices[insts[instance].device] as { type?: unknown } | undefined)?.type;
        return devicePorts && typeof type === 'string' ? devicePorts[type] : undefined;
    };
    for (const name of Object.keys(insts)) {
        if (!NAME_RE.test(name)) {
            out.push(`top.instances.${name}: instance name must match [A-Za-z][A-Za-z0-9_]*`);
        }
    }
    if (devicePorts) {
        for (const [key, dev] of Object.entries(devices)) {
            const type = (dev as { type?: unknown } | undefined)?.type;
            if (typeof type === 'string' && !(type in devicePorts) && Object.values(insts).some(i => i.device === key)) {
                out.push(`devices.${key}.type=${JSON.stringify(type)} has no port table (known: ${Object.keys(devicePorts).join(', ')})`);
            }
        }
    }
    const seen = new Map<string, string>();
    const use = (ep: unknown, where: string) => {
        const m = typeof ep === 'string' ? ENDPOINT_RE.exec(ep) : null;
        if (!m) {
            out.push(`${where}: endpoint ${JSON.stringify(ep)} is not <instance>.<port>`);
            return;
        }
        const [, inst, port] = m;
        if (!Object.prototype.hasOwnProperty.call(insts, inst)) {
            out.push(`${where}: instance '${inst}' does not exist`);
        } else {
            const ports = portsOf(inst);
            if (ports && !ports.includes(port)) {
                out.push(`${where}: ${ep} is not a port of device ${insts[inst].device} (${ports.join(', ')})`);
            }
        }
        const prev = seen.get(m[0]);
        if (prev !== undefined) {
            out.push(`${where}: endpoint ${m[0]} is already used by ${prev} (each internal port may appear at most once)`);
        }
        seen.set(m[0], where);
    };
    top.nets.forEach((net: unknown, i) => {
        const where = `top.nets[${i}]`;
        if (!Array.isArray(net) || net.length !== 2) {
            out.push(`${where}: expected a list of two endpoints`);
            return;
        }
        if (net[0] === net[1]) {
            out.push(`${where}: endpoint ${String(net[0])} is connected to itself`);
        }
        net.forEach(ep => use(ep, where));
    });
    for (const [pname, ep] of Object.entries(top.ports)) {
        if (!NAME_RE.test(pname)) {
            out.push(`top.ports.${pname}: port name must match [A-Za-z][A-Za-z0-9_]*`);
        }
        use(ep, `top.ports.${pname}`);
    }
    for (const name of Object.keys(insts)) {
        for (const port of portsOf(name) ?? []) {
            if (!seen.has(`${name}.${port}`)) {
                out.push(`top: ${name}.${port} is dangling (neither in nets nor exposed in ports)`);
            }
        }
    }
    return out;
}

function normalizeSchema2(raw: Record<string, unknown>, table: TopologyTable | undefined, tableProblem: string | undefined): SpecView {
    const { devices, cells, top, ...rest } = raw;
    if (!isObject(devices) || !isObject(cells) || !isObject(top)) {
        throw new Error('schema 2: expected "devices", "cells" and "top" objects');
    }
    if (typeof raw.name !== 'string') {
        throw new Error('schema 2: "name" must be a string');
    }
    const countPath = findCountKey(raw, '$');
    if (countPath) {
        throw new Error(`schema 2: "count" is not allowed (${countPath.slice(2)}): counts are derived from the composition, never hand-written (DSE docs/mlir/09-config.md §8.1)`);
    }
    const cellsOut: PicCell[] = [];
    const nameOf: Record<string, string> = {};
    for (const [key, dev] of Object.entries(devices)) {
        if (!isObject(dev) || typeof dev.type !== 'string') {
            throw new Error(`schema 2: devices.${key} needs a "type"`);
        }
        nameOf[key] = deviceName(key, dev.manifest);
        cellsOut.push({
            type: dev.type, device: nameOf[key], fom: isObject(dev.fom) ? dev.fom as Record<string, number> : undefined,
            ...(typeof dev.manifest === 'string' ? { manifest: dev.manifest } : {}),
        });
    }
    const counts: Record<string, number> = {};
    const warnings: string[] = [];
    const add = (key: string, k: number) => {
        if (!(key in nameOf)) {
            throw new Error(`schema 2: device "${key}" is not in devices`);
        }
        counts[nameOf[key]] = (counts[nameOf[key]] ?? 0) + k;
    };

    const shorthand = 'topology' in top, explicit = 'instances' in top;
    if (shorthand === explicit) {
        throw new Error('schema 2: "top" must be either a topology shorthand ("topology") or an explicit netlist ("instances")');
    }
    let circuit: PicCircuit | undefined;
    let composites: PicCell[] | undefined;
    if (explicit) {
        checkKnownKeys(top, EXPLICIT_TOP_KEYS, 'top');
        if (!isObject(top.instances)) {
            throw new Error('schema 2: top.instances must be an object');
        }
        const placed: Record<string, number> = {};
        for (const [name, inst] of Object.entries(top.instances)) {
            if (!isObject(inst) || typeof inst.device !== 'string') {
                throw new Error(`schema 2: top.instances.${name} needs a "device"`);
            }
            add(inst.device, 1);
            placed[inst.device] = (placed[inst.device] ?? 0) + 1;
        }
        const found = compositesOf(cells, nameOf, placed);
        composites = found.length ? found : undefined;
        const problems = netlistProblems(top, devices, table?.device_ports);
        if (problems.length) {
            throw new Error(`schema 2: ${problems.slice(0, MAX_REPORTED).join('; ')}${problems.length > MAX_REPORTED ? `; … (${problems.length - MAX_REPORTED} more)` : ''}`);
        }
        if (!table?.device_ports) {
            warnings.push(`${tableProblem ?? `${TOPOLOGIES_REL} not found in the workspace`}: device port tables are unavailable, so dangling ports and nets to unknown ports are not checked`);
        }
    } else {
        circuit = expandShorthand(top, cells, devices, nameOf, add, table, tableProblem);
        if (circuit) {
            circuit.counts = counts;
            circuit.extras = [...new Set(Object.values(nameOf))].filter(t => !(t in counts));
        }
    }
    for (const c of cellsOut) {
        c.count = counts[c.device ?? c.type] ?? 0;
    }
    return { spec: { ...rest, schema: 2, name: raw.name, cells: cellsOut } as PicSpec, counts, circuit, warnings, ...(composites ? { composites } : {}) };
}

/** 拓扑简写 → 经 add 累加每个器件键的实例数，并给出 mzi-mesh 的光路（counts / extras 由调用方补）；表外拓扑、参数不对抛错 */
function expandShorthand(top: Record<string, unknown>, cells: Record<string, unknown>, devices: Record<string, unknown>,
    nameOf: Record<string, string>, add: (key: string, k: number) => void, table: TopologyTable | undefined, tableProblem: string | undefined): PicCircuit | undefined {
    if (tableProblem || !table) {
        throw new Error(tableProblem ?? `${TOPOLOGIES_REL} not found in the workspace (needed to expand the "${String(top.topology)}" topology shorthand)`);
    }
    const topo = String(top.topology);
    const rules = table.topologies[topo];
    if (!rules) {
        throw new Error(`top.topology "${topo}" is not in ${TOPOLOGIES_REL} (known: ${Object.keys(table.topologies).join(', ')}); use an explicit netlist`);
    }
    checkKnownKeys(top, [...Object.keys(rules.params), 'topology'], 'top');
    const n = top.size;
    const minSize = rules.params.size?.min ?? 1;
    const maxSize = rules.params.size?.max;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < minSize || (maxSize !== undefined && n > maxSize)) {
        throw new Error(`top.size must be an integer ≥ ${minSize}${maxSize !== undefined ? ` and ≤ ${maxSize}` : ''}`);
    }
    const arrangement = String(top.arrangement);
    if (!(arrangement in rules.arrangements)) {
        throw new Error(`top.arrangement "${arrangement}" is not one of ${Object.keys(rules.arrangements).join(', ')}`);
    }
    const unitCell = typeof top.unit === 'string' ? cells[top.unit] : undefined;
    if (!isObject(unitCell) || !isObject(unitCell.instances)) {
        throw new Error(`top.unit "${String(top.unit)}" is not a cell with instances`);
    }
    const sites = unitSites(rules, arrangement, n);
    const modes = compileExpr(rules.modes)({ N: n });
    const unit: UnitInstance[] = Object.entries(unitCell.instances).map(([name, key]) => {
        add(String(key), sites.length);
        const type = String((devices[String(key)] as { type?: unknown } | undefined)?.type);
        return { name, type: nameOf[String(key)], role: /coupler|mmi/.test(type) ? 'coupler' : name };
    });
    const roles: Record<string, string | undefined> = {};
    for (const [role, per] of Object.entries(rules.per_mode)) {
        const key = top[role];
        if (typeof key === 'string') {
            add(key, per * modes);
            roles[role] = nameOf[key];
        }
    }
    if (topo !== 'mzi-mesh') {
        return undefined;
    }
    const mzis: MeshMzi[] = sites.map(([col, p]) => ({ id: `m${col}_${p}`, col, mode: p }));
    return {
        topology: 'mzi-mesh', arrangement: arrangement as PicCircuit['arrangement'], n,
        columns: sites.reduce((m, s) => Math.max(m, s[0] + 1), 1), mzis, unit,
        phaseScreen: roles.output_phase_screen, io: roles.io, counts: {}, extras: [],
    };
}
