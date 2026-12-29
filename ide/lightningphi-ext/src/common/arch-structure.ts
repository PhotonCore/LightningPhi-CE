/**
 * 架构的结构骨架 `arch/<arch>/<Arch>Structure.json`（DSE 仓库）：块的身份、层次、连线、参数绑定。
 * 只声明「是谁、在哪、和谁相连」；形状 / 是否存在 / 副标题是参数的表达式，选一个设计点就能重新求值。
 * 这里是 IDE 这边对格式的唯一解释：类型、表达式求值、校验、按参数取值展开成要画的图。
 */

export type BlockKind = 'offchip' | 'memory' | 'logic' | 'array' | 'control' | 'group';

export interface StructureBlock {
    id: string;
    label: string;
    kind?: BlockKind;
    /** 副标题；`{表达式}` 按当前取值替换 */
    sub?: string;
    /** 该配置下是否存在 */
    when?: string;
    /** 重复个数 */
    repeat?: string;
    /** 阵列两维 */
    shape?: [string, string];
    /** 绑定的参数（schema 里的键） */
    params?: string[];
    /** 第 1 层对应的周期项 */
    tier1?: string[];
    /** 第 4 层对应：实例化的模块，或信号名前缀 */
    tier4?: { module?: string; prefix?: string[] };
    doc?: string;
    children?: StructureBlock[];
}

export interface StructureEdge {
    /** 块路径，点连接：core.pe.mac */
    from: string;
    to: string;
    when?: string;
    label?: string;
    kind?: 'data' | 'control';
    bidir?: boolean;
}

export interface ArchStructure {
    schema: number;
    blocks: StructureBlock[];
    edges: StructureEdge[];
}

export type Values = Record<string, number | undefined>;

// ---- 表达式：参数名、整数、+ - * / %、比较、&& || !、?:、括号 ----

type Tok = { t: 'num'; v: number } | { t: 'id'; v: string } | { t: 'op'; v: string };

function tokenize(src: string): Tok[] {
    const out: Tok[] = [];
    const re = /\s*(?:(\d+)|([A-Za-z_][A-Za-z0-9_]*)|(==|!=|<=|>=|&&|\|\||[-+*/%<>!?:()]))/y;
    let i = 0;
    while (i < src.length) {
        if (/^\s*$/.test(src.slice(i))) {
            break;
        }
        re.lastIndex = i;
        const m = re.exec(src);
        if (!m) {
            throw new Error(`unexpected "${src.slice(i).trim()[0]}" in "${src}"`);
        }
        i = re.lastIndex;
        out.push(m[1] !== undefined ? { t: 'num', v: Number(m[1]) } : m[2] !== undefined ? { t: 'id', v: m[2] } : { t: 'op', v: m[3] });
    }
    return out;
}

/** 解析后的表达式：给一组取值求值；缺值时结果是 undefined */
export interface Expr {
    ids: string[];
    eval(values: Values): number | undefined;
}

const PREC: string[][] = [['||'], ['&&'], ['==', '!='], ['<', '<=', '>', '>='], ['+', '-'], ['*', '/', '%']];
const APPLY: Record<string, (a: number, b: number) => number> = {
    '||': (a, b) => +(a !== 0 || b !== 0), '&&': (a, b) => +(a !== 0 && b !== 0),
    '==': (a, b) => +(a === b), '!=': (a, b) => +(a !== b),
    '<': (a, b) => +(a < b), '<=': (a, b) => +(a <= b), '>': (a, b) => +(a > b), '>=': (a, b) => +(a >= b),
    '+': (a, b) => a + b, '-': (a, b) => a - b, '*': (a, b) => a * b,
    '/': (a, b) => Math.trunc(a / b), '%': (a, b) => a % b,
};

type Fn = (v: Values) => number | undefined;

export function parseExpr(src: string): Expr {
    const toks = tokenize(src);
    let p = 0;
    const ids = new Set<string>();
    const peek = () => toks[p];
    const isOp = (v: string) => peek()?.t === 'op' && peek()!.v === v;
    const expect = (v: string) => {
        if (!isOp(v)) {
            throw new Error(`expected "${v}" in "${src}"`);
        }
        p++;
    };
    const ternary = (): Fn => {
        const c = binary(0);
        if (!isOp('?')) {
            return c;
        }
        p++;
        const a = ternary();
        expect(':');
        const b = ternary();
        return v => { const x = c(v); return x === undefined ? undefined : x !== 0 ? a(v) : b(v); };
    };
    const binary = (level: number): Fn => {
        if (level >= PREC.length) {
            return unary();
        }
        let left = binary(level + 1);
        while (peek()?.t === 'op' && PREC[level].includes(String(peek()!.v))) {
            const op = APPLY[toks[p++].v];
            const l = left, r = binary(level + 1);
            left = v => { const a = l(v), b = r(v); return a === undefined || b === undefined ? undefined : op(a, b); };
        }
        return left;
    };
    const unary = (): Fn => {
        if (isOp('!')) {
            p++;
            const f = unary();
            return v => { const x = f(v); return x === undefined ? undefined : +(x === 0); };
        }
        if (isOp('-')) {
            p++;
            const f = unary();
            return v => { const x = f(v); return x === undefined ? undefined : -x; };
        }
        if (isOp('(')) {
            p++;
            const f = ternary();
            expect(')');
            return f;
        }
        const t = toks[p++];
        if (t?.t === 'num') {
            const n = t.v;
            return () => n;
        }
        if (t?.t === 'id') {
            const name = t.v;
            ids.add(name);
            return v => v[name];
        }
        throw new Error(`unexpected end of "${src}"`);
    };
    const f = ternary();
    if (p < toks.length) {
        throw new Error(`unexpected "${(toks[p] as { v: unknown }).v}" in "${src}"`);
    }
    return { ids: [...ids], eval: f };
}

/** `{表达式}` 模板里的表达式 */
function templateParts(tpl: string): string[] {
    return [...tpl.matchAll(/\{([^}]*)\}/g)].map(m => m[1]);
}

/** 模板求值；缺值的地方原样写出表达式（比如 `pe_cin`），比一个问号有用 */
export function renderTemplate(tpl: string, values: Values): string {
    return tpl.replace(/\{([^}]*)\}/g, (_m, e: string) => {
        try {
            const x = parseExpr(e).eval(values);
            return x === undefined ? e.trim() : String(x);
        } catch {
            return e.trim();
        }
    });
}

// ---- 校验 ----

/** 结构错误（找不到块、表达式写错、参数不在 schema 里） */
export function validateStructure(s: unknown, schemaKeys?: string[]): string[] {
    const errors: string[] = [];
    const st = s as ArchStructure;
    if (!st || typeof st !== 'object' || !Array.isArray(st.blocks)) {
        return ['expected an object with "blocks" and "edges" arrays'];
    }
    if (st.schema !== 1) {
        errors.push(`unsupported "schema": ${JSON.stringify(st.schema)} (this IDE reads schema 1)`);
    }
    const keys = schemaKeys ? new Set(schemaKeys) : undefined;
    const paths = new Set<string>();
    const checkExpr = (where: string, src: string | undefined) => {
        if (src === undefined) {
            return;
        }
        try {
            for (const id of parseExpr(src).ids) {
                if (keys && !keys.has(id)) {
                    errors.push(`${where}: "${id}" is not a parameter of the schema`);
                }
            }
        } catch (e) {
            errors.push(`${where}: ${e instanceof Error ? e.message : e}`);
        }
    };
    const walk = (blocks: StructureBlock[], prefix: string) => {
        for (const b of blocks) {
            if (!b || typeof b.id !== 'string' || !b.id) {
                errors.push(`${prefix || 'top level'}: a block has no "id"`);
                continue;
            }
            const path = prefix ? `${prefix}.${b.id}` : b.id;
            if (paths.has(path)) {
                errors.push(`${path}: duplicate block id`);
            }
            paths.add(path);
            checkExpr(`${path}.when`, b.when);
            checkExpr(`${path}.repeat`, b.repeat);
            b.shape?.forEach((e, i) => checkExpr(`${path}.shape[${i}]`, e));
            if (b.sub) {
                templateParts(b.sub).forEach(e => checkExpr(`${path}.sub`, e));
            }
            for (const k of b.params ?? []) {
                if (keys && !keys.has(k)) {
                    errors.push(`${path}.params: "${k}" is not a parameter of the schema`);
                }
            }
            walk(b.children ?? [], path);
        }
    };
    walk(st.blocks, '');
    (Array.isArray(st.edges) ? st.edges : []).forEach((e, i) => {
        const where = `edges[${i}] ${e?.from} → ${e?.to}`;
        for (const end of [e?.from, e?.to]) {
            if (!paths.has(end)) {
                errors.push(`${where}: no block "${end}"`);
            }
        }
        checkExpr(`${where} when`, e?.when);
        if (e?.label) {
            templateParts(e.label).forEach(x => checkExpr(`${where} label`, x));
        }
    });
    return errors;
}

// ---- 按取值展开 ----

export interface ResolvedBlock {
    /** 路径 core.pe.mac */
    path: string;
    block: StructureBlock;
    sub?: string;
    /** 重复个数（> 1 时画成叠放） */
    repeat?: number;
    shape?: [number | undefined, number | undefined];
    /** 条件里用到的参数缺值，没法判断存不存在：照画，标出来 */
    uncertain?: boolean;
    children: ResolvedBlock[];
}

export interface ResolvedEdge {
    id: string;
    edge: StructureEdge;
    label?: string;
    uncertain?: boolean;
}

export interface ResolvedStructure {
    blocks: ResolvedBlock[];
    edges: ResolvedEdge[];
    /** 这组取值下不存在的块（给详情面板说明「为什么没有 X」） */
    absent: Array<{ path: string; when: string }>;
}

const evalOr = (src: string | undefined, values: Values): number | undefined => {
    if (src === undefined) {
        return undefined;
    }
    try {
        return parseExpr(src).eval(values);
    } catch {
        return undefined;
    }
};

export function resolveStructure(s: ArchStructure, values: Values): ResolvedStructure {
    const present = new Set<string>();
    const absent: ResolvedStructure['absent'] = [];
    const walk = (blocks: StructureBlock[], prefix: string): ResolvedBlock[] => blocks.flatMap(b => {
        const path = prefix ? `${prefix}.${b.id}` : b.id;
        const w = b.when === undefined ? 1 : evalOr(b.when, values);
        if (w === 0) {
            absent.push({ path, when: b.when! });
            return [];
        }
        present.add(path);
        const repeat = evalOr(b.repeat, values);
        return [{
            path, block: b, uncertain: w === undefined,
            sub: b.sub ? renderTemplate(b.sub, values) : undefined,
            repeat: b.repeat ? repeat : undefined,
            shape: b.shape ? [evalOr(b.shape[0], values), evalOr(b.shape[1], values)] : undefined,
            children: walk(b.children ?? [], path),
        }];
    });
    const blocks = walk(s.blocks, '');
    const edges = (s.edges ?? []).flatMap((e, i) => {
        const w = e.when === undefined ? 1 : evalOr(e.when, values);
        if (w === 0 || !present.has(e.from) || !present.has(e.to)) {
            return [];
        }
        return [{ id: `e${i}`, edge: e, label: e.label ? renderTemplate(e.label, values) : undefined, uncertain: w === undefined }];
    });
    return { blocks, edges, absent };
}

/** 结构文件名：arch/<arch>/<Arch>Structure.json */
export function structureFileName(arch: string): string {
    return `${arch.charAt(0).toUpperCase()}${arch.slice(1)}Structure.json`;
}
