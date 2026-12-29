/**
 * 环节 params_schema → 表单模型（规则见 docs/flow-params-schema.md）。纯函数，不依赖 Theia：
 * schema → 字段树、表单取值 → params 对象、校验与渲染。校验与渲染一律交给 common/flow-params.ts 的 renderParams，这里不另写规则；
 * 表单只负责把文本框里的字符串变成 params，所以表单拒绝的输入与 agent 工具层（run_stage）拒绝的一致。
 */
import { nls } from '@theia/core/lib/common/nls';
import { listHint, paramErrorText, patternHint } from './ui-labels';
import { LeafSpec, NodeSpec, ParamsSchema, RenderedParams, formatParamErrors, renderParams } from '../../common/flow-params';

export type FieldKind = 'integer' | 'number' | 'boolean' | 'enum' | 'text' | 'group' | 'list';

export interface FormField {
    /** 取值表的键：param 名，嵌套用 `.` 连接（与 renderParams 的错误路径一致） */
    path: string;
    key: string;
    kind: FieldKind;
    description?: string;
    /** 人读名（schema 的 label）：显示在 key 旁边，key 仍是取值表与错误路径的依据 */
    label?: string;
    /** 数值的单位（schema 的 unit）：写进范围提示（`10 – 400 GHz`）；不进命令 */
    unit?: string;
    required: boolean;
    /** 在 json_file 对象里面：布尔要能区分「没写」和 false（false 会进 config 文件） */
    nested: boolean;
    /** 数值范围 / 枚举 / pattern 的一句话说明 */
    hint?: string;
    options?: string[];
    /** group：object 的子字段；as 标明命令行形态（kv = 每个键一次 `--flag KEY=值`，json_file = 写成配置文件） */
    children?: FormField[];
    as?: 'kv' | 'json_file';
    /** list：元素类型 */
    item?: LeafSpec;
    /** 仅顶层 */
    flag?: string;
}

/** 表单取值：路径 → 文本框里的字符串；顶层布尔勾选 = 'true'，嵌套布尔 = '' / 'true' / 'false' */
export type FormValues = Record<string, string>;

const rangeHint = (s: { minimum: number; maximum: number; unit?: string }): string => `${s.minimum} – ${s.maximum}${s.unit ? ` ${s.unit}` : ''}`;

function leafHint(spec: LeafSpec): string | undefined {
    switch (spec.type) {
        case 'integer':
        case 'number': return rangeHint(spec);
        case 'string': return spec.enum ? undefined : patternHint(spec.pattern!, spec.maxLength!);
        default: return undefined;
    }
}

function fieldOf(path: string, key: string, spec: NodeSpec, required: boolean, nested: boolean): FormField {
    const base = {
        path, key, required, nested,
        ...spec.description ? { description: spec.description } : {}, ...spec.label ? { label: spec.label } : {}, ...spec.unit ? { unit: spec.unit } : {},
    };
    switch (spec.type) {
        case 'integer':
        case 'number': return { ...base, kind: spec.type, hint: rangeHint(spec) };
        case 'boolean': return { ...base, kind: 'boolean' };
        case 'string': return spec.enum ? { ...base, kind: 'enum', options: spec.enum } : { ...base, kind: 'text', hint: leafHint(spec) };
        case 'array': return {
            ...base, kind: 'list', item: spec.items,
            hint: listHint(spec.items.type === 'string' ? 'text' : spec.items.type, `${leafHint(spec.items) ? ` ${leafHint(spec.items)}` : ''}${spec.unit ? ` ${spec.unit}` : ''}`, spec.minItems, spec.maxItems),
        };
        case 'object': return { ...base, kind: 'group', children: spec.props.map(p => fieldOf(`${path}.${p.name}`, p.name, p.spec, false, true)) };
    }
}

/** schema → 表单字段（顺序 = 注册表声明顺序，命令行片段也按这个顺序） */
export function formFields(schema: ParamsSchema): FormField[] {
    return schema.params.map(p => {
        const f = fieldOf(p.name, p.name, p.spec, schema.required.includes(p.name), false);
        return { ...f, flag: p.flag, ...p.as ? { as: p.as } : {}, ...p.as === 'kv' && f.children ? { children: f.children.map(c => ({ ...c, nested: false })) } : {} };
    });
}

/** 互斥组的提示：只列表单里有的 param（design / spec 是 agent 工具层的顶层参数，人手运行不给） */
export function exclusiveNotes(schema: ParamsSchema): string[][] {
    const names = schema.params.map(p => p.name);
    return schema.exclusive.map(g => g.filter(n => names.includes(n))).filter(g => g.length > 1);
}

const NUMBER_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** 文本框的字符串 → 值：形似数字的转成数字，其余原样交给 renderParams 去报类型错 */
function parseNumber(s: string): unknown {
    return NUMBER_RE.test(s.trim()) ? Number(s.trim()) : s;
}

function parseLeaf(spec: LeafSpec, s: string): unknown {
    switch (spec.type) {
        case 'integer':
        case 'number': return parseNumber(s);
        case 'boolean': return s === 'true' ? true : s === 'false' ? false : s;
        default: return s;
    }
}

function valueOf(f: FormField, values: FormValues): unknown {
    switch (f.kind) {
        case 'group': {
            const out: Record<string, unknown> = {};
            for (const c of f.children!) {
                const v = valueOf(c, values);
                if (v !== undefined) {
                    out[c.key] = v;
                }
            }
            return Object.keys(out).length ? out : undefined;
        }
        case 'boolean': {
            const s = values[f.path] ?? '';
            return s === 'true' ? true : s === 'false' ? false : f.required && !f.nested ? false : undefined;
        }
        case 'list': {
            const s = values[f.path] ?? '';
            return s.trim() === '' ? undefined : s.split(',').map(x => parseLeaf(f.item!, x.trim()));
        }
        case 'integer':
        case 'number': {
            const s = values[f.path] ?? '';
            return s.trim() === '' ? undefined : parseNumber(s);
        }
        default: {
            const s = values[f.path] ?? '';
            return s === '' ? undefined : s;
        }
    }
}

/** 表单取值 → params 对象：没填的不进 params（空值与 params 缺省等价） */
export function paramsOf(fields: readonly FormField[], values: FormValues): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const f of fields) {
        const v = valueOf(f, values);
        if (v !== undefined) {
            out[f.key] = v;
        }
    }
    return out;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * params 对象 → 表单取值（paramsOf 的逆）：用来把别的环节给出的值（如光链路环节选点的 pic_config）预填进表单。
 * 表单里没有对应字段的键、类型对不上的值不会悄悄丢掉，而是按路径列在 dropped 里，由对话框写明。
 */
export function valuesOf(fields: readonly FormField[], params: Record<string, unknown>): { values: FormValues; dropped: string[] } {
    const values: FormValues = {};
    const dropped: string[] = [];
    const fill = (fs: readonly FormField[], obj: Record<string, unknown>, prefix: string): void => {
        for (const key of Object.keys(obj)) {
            const f = fs.find(x => x.key === key);
            const v = obj[key];
            const shown = prefix ? `${prefix}.${key}` : key;
            if (!f) {
                dropped.push(shown);
            } else if (f.kind === 'group') {
                if (isObj(v)) {
                    fill(f.children!, v, shown);
                } else {
                    dropped.push(shown);
                }
            } else if (f.kind === 'boolean') {
                if (typeof v !== 'boolean') {
                    dropped.push(shown);
                } else if (f.nested || v) {
                    values[f.path] = String(v);
                }
            } else if (f.kind === 'list') {
                if (Array.isArray(v) && v.every(x => ['string', 'number'].includes(typeof x))) {
                    values[f.path] = v.join(', ');
                } else {
                    dropped.push(shown);
                }
            } else if (typeof v === 'number' || typeof v === 'string') {
                values[f.path] = String(v);
            } else {
                dropped.push(shown);
            }
        }
    };
    fill(fields, params, '');
    return { values, dropped };
}

/** 只留表单里有对应字段的键（按路径递归；值的类型不查，对不上的仍由 valuesOf 列进 dropped）：交接来源里本来就不属于这个环节的键不当成「没带过去」 */
export function keepKnown(fields: readonly FormField[], params: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(params)) {
        const f = fields.find(x => x.key === key);
        if (!f) {
            continue;
        }
        if (f.kind === 'group' && isObj(v)) {
            const inner = keepKnown(f.children!, v);
            if (Object.keys(inner).length) {
                out[key] = inner;
            }
        } else {
            out[key] = v;
        }
    }
    return out;
}

export interface FormResult {
    params: Record<string, unknown>;
    /** 逐字段的错误（路径 → 文案）；互斥冲突挂在涉及的每个字段上 */
    fieldErrors: Record<string, string[]>;
    /** 对不上字段的错误 */
    general: string[];
    /** 没有错误时的渲染结果（命令行片段与 config 文件内容） */
    rendered?: RenderedParams;
}

/** 错误属于哪个字段：以字段路径开头，后面紧跟空格 / `.` / `[`；取最长的 */
function ownerOf(error: string, paths: readonly string[]): string | undefined {
    return paths.filter(p => error === p || error.startsWith(`${p} `) || error.startsWith(`${p}.`) || error.startsWith(`${p}[`))
        .sort((a, b) => b.length - a.length)[0];
}

const allPaths = (fields: readonly FormField[]): string[] => fields.flatMap(f => [f.path, ...f.children ? allPaths(f.children) : []]);

/** 校验并渲染：结果与工具层对同一份 params 的 renderParams 完全一致 */
export function evaluateForm(schema: ParamsSchema, fields: readonly FormField[], values: FormValues, ctx: { run: string; stage: string }): FormResult {
    const params = paramsOf(fields, values);
    const r = renderParams(schema, params, ctx);
    if (!('errors' in r)) {
        return { params, fieldErrors: {}, general: [], rendered: r };
    }
    const paths = allPaths(fields);
    const fieldErrors: Record<string, string[]> = {};
    const general: string[] = [];
    const put = (path: string, message: string) => (fieldErrors[path] ??= []).push(message);
    for (const e of r.errors) {
        const conflict = /^(.+) cannot be given together$/.exec(e);
        if (conflict) {
            const names = conflict[1].split(' and ').filter(n => paths.includes(n));
            names.length ? names.forEach(n => put(n, paramErrorText(e))) : general.push(paramErrorText(e));
            continue;
        }
        const owner = ownerOf(e, paths);
        if (owner) {
            put(owner, e.startsWith(`${owner} `) ? paramErrorText(e.slice(owner.length + 1)) : e);
        } else {
            general.push(e);
        }
    }
    return { params, fieldErrors, general };
}

/** 渲染出的完整命令（原命令 + params 片段，与工具层审批框同口径）；没有片段时与原命令逐字节一致 */
export const commandWithParams = (base: string, rendered?: RenderedParams): string => [base, ...rendered?.args ?? []].join(' ');

/** config 预览：与审批框同一个截断口径（4096 字符） */
export const CONFIG_PREVIEW_SHOWN = 4096;

export function configPreview(config: NonNullable<RenderedParams['config']>): { path: string; content: string; truncated: boolean } {
    const truncated = config.text.length > CONFIG_PREVIEW_SHOWN;
    return { path: config.rel, content: truncated ? config.text.slice(0, CONFIG_PREVIEW_SHOWN) : config.text, truncated };
}

/** 带路径的报错（`<路径> <原因>`）只翻原因部分 */
export function withPath(error: string): string {
    const m = /^([\w.\[\]]+) ((?:is|must|does) .*)$/.exec(error);
    return m ? `${m[1]} ${paramErrorText(m[2])}` : paramErrorText(error);
}

/** 不给任何 params 时 schema 是否拒绝（有必填项）：接力里的前置环节没有表单，据此在开跑前就拒绝；不拒绝返回 undefined */
export function missingParamsReason(stage: string, schema: ParamsSchema | undefined, run: string): string | undefined {
    const r = schema ? renderParams(schema, {}, { run, stage }) : undefined;
    return r && 'errors' in r ? nls.localize('lightningflow/simulation/needsParams', 'Stage {0} needs parameters ({1}): start it with its own Run first.', stage, formatParamErrors(r.errors.map(withPath))) : undefined;
}
