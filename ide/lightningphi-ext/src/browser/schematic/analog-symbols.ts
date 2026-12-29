import { SchSymbol, SupplyKind } from '../../common/schematic-protocol';

/** 电路符号的几何：坐标单位是像素，原点在符号框左上角；纯计算，不依赖 DOM / React */

export type Side = 'N' | 'S' | 'E' | 'W';
export interface Pt { x: number; y: number }
export interface SymPin extends Pt { side: Side }

type Cmd = ['M' | 'L', number, number] | ['Q', number, number, number, number] | ['Z'];
export interface PathPrim { t: 'path'; cmds: Cmd[]; fill?: boolean }
export interface CirclePrim { t: 'circle'; x: number; y: number; r: number; fill?: boolean }
export type Prim = PathPrim | CirclePrim;

export interface PartShape {
    w: number;
    h: number;
    pins: { [pin: string]: SymPin };
    prims: Prim[];
    /** 标注（名字一行、型号 / 值一行）的位置 */
    label: { x: number; anchor: 'start' | 'middle' | 'end'; name: number; detail: number };
}

export interface ShapeOptions {
    symbol: SchSymbol;
    /** 符号旁标注区的宽度（立式符号） */
    labelW: number;
    /** 左右镜像（栅极在右） */
    flip?: boolean;
    /** 上下镜像（两端器件：把接地的一端放下面） */
    vflip?: boolean;
    /** 标注区放在栅极 / 基极那一侧（差分对外侧） */
    labelWest?: boolean;
    /** 衬底：wired 引一根线到右边（有引脚）、tied 只画个短头（不连线） */
    bulk?: 'wired' | 'tied';
    /** 两端器件横着放（不接电源 / 地时，串在信号线上） */
    horizontal?: boolean;
}

export const NAME_CHAR_W = 6.6;
export const DETAIL_CHAR_W = 5.6;
/** 型号 / 值最多显示这么多个字符，全文在悬停提示里 */
export const DETAIL_MAX = 18;

export function shortDetail(detail: string | undefined): string {
    return !detail ? '' : detail.length > DETAIL_MAX ? `${detail.slice(0, DETAIL_MAX - 1)}…` : detail;
}

export function labelWidth(name: string, detail: string | undefined): number {
    return Math.ceil(Math.max(name.length * NAME_CHAR_W, shortDetail(detail).length * DETAIL_CHAR_W)) + 8;
}

export const isTransistor = (s: SchSymbol): boolean => s === 'nmos' || s === 'pmos' || s === 'npn' || s === 'pnp';
/** P 型（电源在上、源极 / 发射极在上） */
export const isPType = (s: SchSymbol): boolean => s === 'pmos' || s === 'pnp';

const M = (x: number, y: number): Cmd => ['M', x, y];
const L = (x: number, y: number): Cmd => ['L', x, y];
const line = (...pts: Array<[number, number]>): PathPrim => ({ t: 'path', cmds: pts.map(([x, y], i) => (i ? L(x, y) : M(x, y))) });
const closed = (...pts: Array<[number, number]>): PathPrim => ({ t: 'path', cmds: [...line(...pts).cmds, ['Z']], fill: false });
const solid = (...pts: Array<[number, number]>): PathPrim => ({ ...closed(...pts), fill: true });

/** 箭头：尖在 tip，朝 dir（单位向量）方向 */
function arrow(tip: [number, number], dir: [number, number], size = 7): PathPrim {
    const [dx, dy] = dir;
    const bx = tip[0] - dx * size, by = tip[1] - dy * size;
    return solid(tip, [bx - dy * size * 0.45, by + dx * size * 0.45], [bx + dy * size * 0.45, by - dx * size * 0.45]);
}

function mapPrim(p: Prim, f: (x: number, y: number) => [number, number]): Prim {
    if (p.t === 'circle') {
        const [x, y] = f(p.x, p.y);
        return { ...p, x, y };
    }
    return {
        ...p, cmds: p.cmds.map((c): Cmd => {
            if (c[0] === 'Z') {
                return c;
            }
            if (c[0] === 'Q') {
                const [x1, y1] = f(c[1], c[2]), [x, y] = f(c[3], c[4]);
                return ['Q', x1, y1, x, y];
            }
            const [x, y] = f(c[1], c[2]);
            return [c[0], x, y];
        }),
    };
}

export function pathD(p: PathPrim): string {
    return p.cmds.map(c => (c[0] === 'Z' ? 'Z' : `${c[0]}${c.slice(1).join(' ')}`)).join(' ');
}

interface Core {
    cw: number;
    ch: number;
    pins: { [pin: string]: SymPin };
    prims: Prim[];
}

/** 立式晶体管的符号体（栅 / 基极在左，上下两端在右偏一点），ox 是左边为标注区让出的宽度，ext 是右边标注区宽度 */
function transistor(symbol: SchSymbol, ox: number, bulk: ShapeOptions['bulk'], ext: number): Core {
    const x = (v: number) => v + ox;
    const p = isPType(symbol);
    const prims: Prim[] = [];
    const pins: { [pin: string]: SymPin } = {};
    const cw = 44;
    const top = p ? (symbol === 'pmos' ? 's' : 'e') : (symbol === 'nmos' ? 'd' : 'c');
    const bot = p ? (symbol === 'pmos' ? 'd' : 'c') : (symbol === 'nmos' ? 's' : 'e');
    pins[top] = { x: x(32), y: 0, side: 'N' };
    pins[bot] = { x: x(32), y: 60, side: 'S' };
    if (symbol === 'nmos' || symbol === 'pmos') {
        pins['g'] = { x: 0, y: 30, side: 'W' };
        prims.push(line([0, 30], [x(p ? 2 : 10), 30]));
        if (p) {
            prims.push({ t: 'circle', x: x(5), y: 30, r: 3 });
            prims.push(line([x(8), 30], [x(10), 30]));
        }
        prims.push(line([x(10), 18], [x(10), 42]));
        prims.push(line([x(16), 12], [x(16), 48]));
        prims.push(line([x(16), 14], [x(32), 14], [x(32), 0]));
        prims.push(line([x(16), 46], [x(32), 46], [x(32), 60]));
        if (bulk) {
            const end = bulk === 'wired' ? ox + cw + ext : x(cw);
            prims.push(line([x(16), 30], [end, 30]));
            // 衬底箭头：N 沟道指向沟道，P 沟道指向外
            prims.push(p ? arrow([x(23), 30], [1, 0], 7) : arrow([x(16), 30], [-1, 0], 7));
            if (bulk === 'wired') {
                pins['b'] = { x: end, y: 30, side: 'E' };
            }
        }
    } else {
        pins['b'] = { x: 0, y: 30, side: 'W' };
        prims.push(line([0, 30], [x(14), 30]));
        prims.push(line([x(14), 16], [x(14), 44]));
        // 上端（npn 的集电极 / pnp 的发射极）和下端
        prims.push(line([x(14), 25], [x(32), 11], [x(32), 0]));
        prims.push(line([x(14), 35], [x(32), 49], [x(32), 60]));
        // 发射极箭头：npn 指向外（下端），pnp 指向基极（上端）
        const u = Math.hypot(18, 14);
        if (p) {
            prims.push(arrow([x(14 + 18 * 0.3), 25 - 14 * 0.3], [-18 / u, 14 / u], 7));
        } else {
            prims.push(arrow([x(14 + 18 * 0.85), 35 + 14 * 0.85], [18 / u, 14 / u], 7));
        }
    }
    return { cw: ox + cw, ch: 60, pins, prims };
}

/** 立式两端器件 / 源的符号体：引脚 p（a）在上、n（k）在下 */
function twoTerminal(symbol: SchSymbol): Core & { pn: [string, string] } {
    const prims: Prim[] = [];
    switch (symbol) {
        case 'res':
            prims.push(line([10, 0], [10, 10]), line([10, 40], [10, 50]), closed([6, 10], [14, 10], [14, 40], [6, 40]));
            return { cw: 20, ch: 50, pn: ['p', 'n'], prims, pins: { p: { x: 10, y: 0, side: 'N' }, n: { x: 10, y: 50, side: 'S' } } };
        case 'cap':
            prims.push(line([10, 0], [10, 22]), line([10, 28], [10, 50]), line([2, 22], [18, 22]), line([2, 28], [18, 28]));
            return { cw: 20, ch: 50, pn: ['p', 'n'], prims, pins: { p: { x: 10, y: 0, side: 'N' }, n: { x: 10, y: 50, side: 'S' } } };
        case 'ind': {
            const cmds: Cmd[] = [M(10, 0), L(10, 8)];
            for (let k = 0; k < 4; k++) {
                cmds.push(['Q', 19, 8 + 8.5 * k + 4.25, 10, 8 + 8.5 * (k + 1)]);
            }
            cmds.push(L(10, 50));
            prims.push({ t: 'path', cmds });
            return { cw: 20, ch: 50, pn: ['p', 'n'], prims, pins: { p: { x: 10, y: 0, side: 'N' }, n: { x: 10, y: 50, side: 'S' } } };
        }
        case 'diode':
            prims.push(line([10, 0], [10, 15]), line([10, 35], [10, 50]), solid([3, 15], [17, 15], [10, 35]), line([3, 35], [17, 35]));
            return { cw: 20, ch: 50, pn: ['a', 'k'], prims, pins: { a: { x: 10, y: 0, side: 'N' }, k: { x: 10, y: 50, side: 'S' } } };
        default: {
            // vsource / isource
            prims.push(line([15, 0], [15, 13]), line([15, 37], [15, 50]), { t: 'circle', x: 15, y: 25, r: 12 });
            if (symbol === 'vsource') {
                prims.push(line([11, 19], [19, 19]), line([15, 15], [15, 23]), line([11, 33], [19, 33]));
            } else {
                prims.push(line([15, 17], [15, 29]), arrow([15, 34], [0, 1], 7));
            }
            return { cw: 30, ch: 50, pn: ['p', 'n'], prims, pins: { p: { x: 15, y: 0, side: 'N' }, n: { x: 15, y: 50, side: 'S' } } };
        }
    }
}

/** 一个器件的符号形状（含标注区） */
export function shapeOf(o: ShapeOptions): PartShape {
    const { symbol } = o;
    let w: number, h: number, pins: { [pin: string]: SymPin }, prims: Prim[];
    let label: PartShape['label'];
    if (isTransistor(symbol)) {
        const ext = o.labelWest ? 0 : o.labelW;
        const c = transistor(symbol, o.labelWest ? o.labelW : 0, o.bulk, ext);
        w = c.cw + ext;
        h = 60;
        pins = c.pins;
        prims = c.prims;
        label = o.labelWest ? { x: o.labelW - 4, anchor: 'end', name: 24, detail: 43 } : { x: c.cw + 4, anchor: 'start', name: 24, detail: 43 };
    } else if (o.horizontal && symbol !== 'vsource' && symbol !== 'isource') {
        const c = twoTerminal(symbol);
        w = Math.max(c.ch, o.labelW);
        h = 46;
        const ox = (w - c.ch) / 2;
        const f = (x: number, y: number): [number, number] => [ox + (o.vflip ? c.ch - y : y), 13 + x];
        const names = c.pn;
        const a = f(c.pins[names[0]].x, c.pins[names[0]].y), b = f(c.pins[names[1]].x, c.pins[names[1]].y);
        prims = [...c.prims.map(p => mapPrim(p, f)), line([0, 23], [a[0], 23]), line([b[0], 23], [w, 23])];
        pins = {
            [names[o.vflip ? 1 : 0]]: { x: 0, y: 23, side: 'W' },
            [names[o.vflip ? 0 : 1]]: { x: w, y: 23, side: 'E' },
        };
        label = { x: w / 2, anchor: 'middle', name: 10, detail: 44 };
    } else {
        const c = twoTerminal(symbol);
        const ext = o.labelW;
        w = c.cw + ext;
        h = c.ch;
        const f = (x: number, y: number): [number, number] => [x, o.vflip ? c.ch - y : y];
        prims = c.prims.map(p => mapPrim(p, f));
        pins = Object.fromEntries(Object.entries(c.pins).map(([k, p]) => [k, { x: p.x, y: o.vflip ? c.ch - p.y : p.y, side: (o.vflip ? (p.side === 'N' ? 'S' : 'N') : p.side) as Side }]));
        label = { x: c.cw + 4, anchor: 'start', name: h / 2 - 3, detail: h / 2 + 9 };
    }
    if (o.flip) {
        const f = (x: number, y: number): [number, number] => [w - x, y];
        prims = prims.map(p => mapPrim(p, f));
        pins = Object.fromEntries(Object.entries(pins).map(([k, p]) => [k, { x: w - p.x, y: p.y, side: (p.side === 'E' ? 'W' : p.side === 'W' ? 'E' : p.side) as Side }]));
        label = { ...label, x: w - label.x, anchor: label.anchor === 'start' ? 'end' : label.anchor === 'end' ? 'start' : 'middle' };
    }
    return { w, h, pins, prims, label };
}

/** 电源 / 地的符号（接在引脚外面的一根短线加符号）：线段和符号，方向 dir 是从引脚往外的单位向量 */
export const STUB_LEN = 14;

export function railPrims(at: Pt, side: Side, kind: SupplyKind): { prims: Prim[]; end: Pt; text: { x: number; y: number; anchor: 'start' | 'middle' | 'end' } } {
    const d = side === 'N' ? [0, -1] : side === 'S' ? [0, 1] : side === 'E' ? [1, 0] : [-1, 0];
    const px = -d[1], py = d[0];
    const ex = at.x + d[0] * STUB_LEN, ey = at.y + d[1] * STUB_LEN;
    const prims: Prim[] = [line([at.x, at.y], [ex, ey])];
    if (kind === 'power') {
        prims.push(line([ex + px * 7, ey + py * 7], [ex - px * 7, ey - py * 7]));
    } else {
        [[7, 0], [4.5, 3], [2, 6]].forEach(([half, off]) => {
            prims.push(line([ex + d[0] * off + px * half, ey + d[1] * off + py * half], [ex + d[0] * off - px * half, ey + d[1] * off - py * half]));
        });
    }
    const gap = kind === 'power' ? 3 : 11;
    const tx = ex + d[0] * gap, ty = ey + d[1] * gap;
    return {
        prims, end: { x: ex, y: ey },
        text: side === 'N' ? { x: tx, y: ty - 1, anchor: 'middle' } : side === 'S' ? { x: tx, y: ty + 8, anchor: 'middle' }
            : side === 'E' ? { x: tx + 2, y: ty + 3, anchor: 'start' } : { x: tx - 2, y: ty + 3, anchor: 'end' },
    };
}
