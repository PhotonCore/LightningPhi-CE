import * as crypto from 'crypto';

/**
 * 与 accel-dse `bench_lib.canonical` / `entry_sha`（json.dumps(sort_keys=True, ensure_ascii=False, separators=(",", ":"))）逐字节相同的规范化 JSON。
 * JSON.parse 会丢掉 `50.0` 与 `50` 的区别，且浮点的写法（`1e-05` / `1e-7`）两边不同，所以这里自己解析：整数词原样保留，带小数点 / 指数的按 Python float 的 repr 重写。
 */

type Node = null | boolean | string | { int: string } | { float: number } | Node[] | Map<string, Node>;

const NUMBER_RE = /-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/y;

class Reader {
    private i = 0;
    constructor(private readonly s: string) { }

    parse(): Node {
        const v = this.value();
        this.ws();
        if (this.i !== this.s.length) {
            throw new Error(`unexpected trailing content at ${this.i}`);
        }
        return v;
    }

    private ws(): void {
        while (this.i < this.s.length && ' \t\n\r'.includes(this.s[this.i])) {
            this.i++;
        }
    }

    private value(): Node {
        this.ws();
        const c = this.s[this.i];
        if (c === '{') {
            return this.object();
        }
        if (c === '[') {
            return this.array();
        }
        if (c === '"') {
            return this.string();
        }
        for (const [word, v] of [['true', true], ['false', false], ['null', null]] as const) {
            if (this.s.startsWith(word, this.i)) {
                this.i += word.length;
                return v;
            }
        }
        NUMBER_RE.lastIndex = this.i;
        const m = NUMBER_RE.exec(this.s);
        if (!m) {
            throw new Error(`unexpected token at ${this.i}`);
        }
        this.i += m[0].length;
        if (m[2] === undefined && m[3] === undefined) {
            return { int: m[0] === '-0' ? '0' : m[0] };
        }
        const f = Number(m[0]);
        if (!Number.isFinite(f)) {
            throw new Error(`number out of range: ${m[0]}`);
        }
        return { float: f };
    }

    private string(): string {
        const start = this.i++;
        while (this.i < this.s.length && this.s[this.i] !== '"') {
            this.i += this.s[this.i] === '\\' ? 2 : 1;
        }
        if (this.i >= this.s.length) {
            throw new Error('unterminated string');
        }
        this.i++;
        return JSON.parse(this.s.slice(start, this.i)) as string;
    }

    private array(): Node[] {
        this.i++;
        const out: Node[] = [];
        this.ws();
        if (this.s[this.i] === ']') {
            this.i++;
            return out;
        }
        for (; ;) {
            out.push(this.value());
            this.ws();
            const c = this.s[this.i++];
            if (c === ']') {
                return out;
            }
            if (c !== ',') {
                throw new Error(`expected , or ] at ${this.i - 1}`);
            }
        }
    }

    private object(): Map<string, Node> {
        this.i++;
        const out = new Map<string, Node>();
        this.ws();
        if (this.s[this.i] === '}') {
            this.i++;
            return out;
        }
        for (; ;) {
            this.ws();
            if (this.s[this.i] !== '"') {
                throw new Error(`expected a key at ${this.i}`);
            }
            const key = this.string();
            this.ws();
            if (this.s[this.i++] !== ':') {
                throw new Error(`expected : at ${this.i - 1}`);
            }
            out.set(key, this.value());
            this.ws();
            const c = this.s[this.i++];
            if (c === '}') {
                return out;
            }
            if (c !== ',') {
                throw new Error(`expected , or } at ${this.i - 1}`);
            }
        }
    }
}

/** Python repr(float)：最短往返数字；十进制指数 < -4 或 >= 16 用科学计数法（`1e-05`、`1e+16`），否则定点并保证带小数点 */
export function pyFloatRepr(d: number): string {
    if (d === 0) {
        return Object.is(d, -0) ? '-0.0' : '0.0';
    }
    const sign = d < 0 ? '-' : '';
    const [mant, exp] = Math.abs(d).toExponential().split('e');
    const digits = mant.replace('.', '');
    const e10 = Number(exp);
    if (e10 < -4 || e10 >= 16) {
        const abs = Math.abs(e10);
        return `${sign}${digits[0]}${digits.length > 1 ? `.${digits.slice(1)}` : ''}e${e10 < 0 ? '-' : '+'}${abs < 10 ? '0' : ''}${abs}`;
    }
    const decpt = e10 + 1;
    if (decpt <= 0) {
        return `${sign}0.${'0'.repeat(-decpt)}${digits}`;
    }
    if (decpt >= digits.length) {
        return `${sign}${digits}${'0'.repeat(decpt - digits.length)}.0`;
    }
    return `${sign}${digits.slice(0, decpt)}.${digits.slice(decpt)}`;
}

const byCodePoint = (a: string, b: string): number => {
    const x = Array.from(a, c => c.codePointAt(0)!);
    const y = Array.from(b, c => c.codePointAt(0)!);
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
        if (x[i] !== y[i]) {
            return x[i] - y[i];
        }
    }
    return x.length - y.length;
};

function emit(n: Node): string {
    if (n === null || typeof n === 'boolean' || typeof n === 'string') {
        return JSON.stringify(n);
    }
    if (Array.isArray(n)) {
        return `[${n.map(emit).join(',')}]`;
    }
    if (n instanceof Map) {
        return `{${[...n.keys()].sort(byCodePoint).map(k => `${JSON.stringify(k)}:${emit(n.get(k)!)}`).join(',')}}`;
    }
    return 'int' in n ? n.int : pyFloatRepr(n.float);
}

/** JSON 文本的 Python 规范化形式；文本不是合法 JSON 抛 Error */
export function pyCanonical(jsonText: string): string {
    return emit(new Reader(jsonText).parse());
}

/** 条目的 entry_sha：去掉顶层 `status` 后规范化的 sha256（`bench_lib.entry_sha`）；顶层不是对象抛 Error */
export function entrySha(entryJsonText: string): string {
    const root = new Reader(entryJsonText).parse();
    if (!(root instanceof Map)) {
        throw new Error('entry must be a JSON object');
    }
    root.delete('status');
    return crypto.createHash('sha256').update(emit(root), 'utf8').digest('hex');
}

export type PyJson = Node;

/** JSON 文本顶层对象经 `pick` 取出 / 改写后的规范化 sha256（用于只哈希 task.json 的一部分，如 pic 的 solve_hash）；顶层不是对象抛 Error */
export function pickSha(jsonText: string, pick: (root: Map<string, PyJson>) => PyJson): string {
    const root = new Reader(jsonText).parse();
    if (!(root instanceof Map)) {
        throw new Error('expected a JSON object');
    }
    return crypto.createHash('sha256').update(emit(pick(root)), 'utf8').digest('hex');
}

/**
 * `JSON.stringify(value, undefined, 2)` 的同格式输出，但值没变的浮点保持浮点写法：JSON.parse 把 `50.0` 读成 50、写回成 `50`，
 * Python 读到的就从 float 变成 int，规范化文本（`50.0` vs `50`）变了，solve_hash 随之变。oldText 里同一路径上是浮点词且数值相同的，写成带小数点的形式。
 * oldText 缺失或不是合法 JSON 时与 JSON.stringify 完全一致。
 */
export function stringifyKeepingFloats(value: unknown, oldText?: string, indent = 2): string {
    let old: Node | undefined;
    try {
        old = oldText === undefined ? undefined : new Reader(oldText).parse();
    } catch {
        old = undefined;
    }
    const ser = (v: unknown, o: Node | undefined, pad: string): string | undefined => {
        if (typeof v === 'number' && Number.isInteger(v) && !!o && typeof o === 'object' && !Array.isArray(o) && !(o instanceof Map) && 'float' in o && o.float === v) {
            return v.toFixed(1);
        }
        if (v === null || typeof v !== 'object') {
            return JSON.stringify(v);
        }
        const inner = pad + ' '.repeat(indent);
        if (Array.isArray(v)) {
            if (!v.length) {
                return '[]';
            }
            const oa = Array.isArray(o) ? o : undefined;
            return `[\n${v.map((x, i) => `${inner}${ser(x, oa?.[i], inner) ?? 'null'}`).join(',\n')}\n${pad}]`;
        }
        const om = o instanceof Map ? o : undefined;
        const items: string[] = [];
        for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
            const s = ser(x, om?.get(k), inner);
            if (s !== undefined) {
                items.push(`${inner}${JSON.stringify(k)}: ${s}`);
            }
        }
        return items.length ? `{\n${items.join(',\n')}\n${pad}}` : '{}';
    };
    return ser(value, old, '') ?? 'undefined';
}
