/**
 * 环节注册表的 params_schema（协议见  评论 22175 / 22177）：agent 经 run_stage 的 params 表达设计点参数。
 * 白名单：只有注册表声明的键、类型和范围才进命令；值只以 argv 片段加 quote() 渲染，没有通往自由 argv / 环境变量 / 路径的口子。
 * 纯数据 / 纯函数，不依赖 Theia 与 Node（浏览器也会引入）；规则文档见 docs/flow-params-schema.md。
 */

/** 工具层固定占用的 flag，注册表不得声明 */
export const RESERVED_FLAGS: readonly string[] = ['--run', '--out', '--design', '--spec', '--force', '--stages', '--container'];
/** 互斥组里除 param 名外还能出现的 run_stage 顶层参数 */
export const EXCLUSIVE_TOP_LEVEL: readonly string[] = ['design', 'spec'];

export const PARAM_STRING_MAX_LENGTH = 64;
export const PARAM_CONFIG_MAX_DEPTH = 4;
export const PARAM_CONFIG_MAX_LEAVES = 64;
export const PARAM_CONFIG_MAX_BYTES = 16 * 1024;
export const PARAM_ERRORS_SHOWN = 5;
export const PARAM_LABEL_MAX_LENGTH = 64;
export const PARAM_UNIT_MAX_LENGTH = 16;

const DISPLAY_KEYS = ['description', 'label', 'unit'];
const NAME_RE = /^[a-z][a-z0-9_]*$/;
const PROP_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.]*$/;
const FLAG_RE = /^--[a-z][a-z0-9-]*$/;
const ENUM_RE = /^[A-Za-z0-9._/-]+$/;
const PRINTABLE_RE = /^[\x20-\x7e]*$/;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** 纯展示元数据：不进命令、不进 config、不参与校验 */
export interface Display { description?: string; label?: string; unit?: string }

export interface NumberSpec extends Display { type: 'integer' | 'number'; minimum: number; maximum: number }
export interface BooleanSpec extends Display { type: 'boolean' }
export interface StringSpec extends Display { type: 'string'; enum?: string[]; pattern?: string; maxLength?: number }
export type LeafSpec = NumberSpec | BooleanSpec | StringSpec;
export interface ObjectSpec extends Display { type: 'object'; props: Array<{ name: string; spec: NodeSpec }> }
export interface ArraySpec extends Display { type: 'array'; items: LeafSpec; minItems: number; maxItems: number }
export type NodeSpec = LeafSpec | ObjectSpec | ArraySpec;

export interface ParamDef {
    name: string;
    flag: string;
    /** kv：每个键一个 `--set KEY=值`；json_file：值写成运行目录里的 JSON 文件再 `<flag> <文件>`；没有 = 标量 */
    as?: 'kv' | 'json_file';
    spec: NodeSpec;
}

/** 条件必填：`param`（string + enum）显式取 `equals` 时，`require` 里的参数必须给出 */
export interface RequiredWhen { param: string; equals: string; require: string[] }

export interface ParamsSchema {
    params: ParamDef[];
    required: string[];
    exclusive: string[][];
    /** 没声明 required_when 时没有该键（视图与结构都与此前一致） */
    requiredWhen?: RequiredWhen[];
}

/** 校验通过后工具层写进运行目录的 JSON 文件（路径固定，调用方不可给） */
export const paramsConfigRel = (run: string, stage: string): string => `out/runs/${run}/${stage}_config.json`;

// ---- 注册表侧：解析与校验 schema -------------------------------------------

class SchemaError extends Error { }

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function only(raw: Record<string, unknown>, allowed: string[], where: string): void {
    const bad = Object.keys(raw).find(k => !allowed.includes(k));
    if (bad !== undefined) {
        throw new SchemaError(`${where}: unknown key "${bad}"`);
    }
}

function shortText(raw: Record<string, unknown>, key: 'label' | 'unit', max: number, where: string): { label?: string; unit?: string } {
    const v = raw[key];
    if (v === undefined) {
        return {};
    }
    if (typeof v !== 'string' || !v.trim() || v !== v.trim() || v.length > max || CONTROL_RE.test(v)) {
        throw new SchemaError(`${where}: ${key} must be a non-empty string of at most ${max} characters without control characters or surrounding spaces`);
    }
    return { [key]: v };
}

/** description / label / unit：都是可选的展示字段，缺省时不出现在结果里（键序固定，便于单测深比较） */
function describeOf(raw: Record<string, unknown>, where: string): Display {
    const out: Display = {};
    if (raw.description !== undefined) {
        if (typeof raw.description !== 'string' || !raw.description || raw.description.length > 400) {
            throw new SchemaError(`${where}: description must be a non-empty string of at most 400 characters`);
        }
        out.description = raw.description;
    }
    return { ...out, ...shortText(raw, 'label', PARAM_LABEL_MAX_LENGTH, where), ...shortText(raw, 'unit', PARAM_UNIT_MAX_LENGTH, where) };
}

function parseLeaf(raw: unknown, where: string, extra: string[] = []): LeafSpec {
    if (!isObj(raw)) {
        throw new SchemaError(`${where}: must be an object`);
    }
    const description = describeOf(raw, where);
    switch (raw.type) {
        case 'integer':
        case 'number': {
            only(raw, ['type', 'minimum', 'maximum', ...DISPLAY_KEYS, ...extra], where);
            const { minimum, maximum } = raw;
            if (typeof minimum !== 'number' || typeof maximum !== 'number' || !Number.isFinite(minimum) || !Number.isFinite(maximum) || minimum > maximum) {
                throw new SchemaError(`${where}: ${raw.type} needs finite minimum <= maximum`);
            }
            if (raw.type === 'integer' && (!Number.isSafeInteger(minimum) || !Number.isSafeInteger(maximum))) {
                throw new SchemaError(`${where}: integer bounds must be safe integers`);
            }
            return { type: raw.type, minimum, maximum, ...description };
        }
        case 'boolean':
            only(raw, ['type', ...DISPLAY_KEYS, ...extra], where);
            return { type: 'boolean', ...description };
        case 'string': {
            only(raw, ['type', 'enum', 'pattern', 'maxLength', ...DISPLAY_KEYS, ...extra], where);
            if ((raw.enum === undefined) === (raw.pattern === undefined)) {
                throw new SchemaError(`${where}: a string needs exactly one of enum or an anchored pattern (free text is not allowed)`);
            }
            if (raw.enum !== undefined) {
                if (raw.maxLength !== undefined) {
                    throw new SchemaError(`${where}: maxLength is only for pattern strings`);
                }
                if (!Array.isArray(raw.enum) || !raw.enum.length || !raw.enum.every(v => typeof v === 'string' && ENUM_RE.test(v) && !v.startsWith('-'))) {
                    throw new SchemaError(`${where}: enum must be a non-empty array of strings matching ${ENUM_RE} that do not start with "-"`);
                }
                return { type: 'string', enum: [...raw.enum as string[]], ...description };
            }
            const { pattern, maxLength } = raw;
            if (typeof pattern !== 'string' || !pattern.startsWith('^') || !pattern.endsWith('$')) {
                throw new SchemaError(`${where}: pattern must be a string anchored with ^ and $`);
            }
            try {
                new RegExp(pattern);
            } catch {
                throw new SchemaError(`${where}: pattern is not a valid regular expression`);
            }
            if (typeof maxLength !== 'number' || !Number.isInteger(maxLength) || maxLength < 1 || maxLength > PARAM_STRING_MAX_LENGTH) {
                throw new SchemaError(`${where}: a pattern string needs maxLength between 1 and ${PARAM_STRING_MAX_LENGTH}`);
            }
            return { type: 'string', pattern, maxLength, ...description };
        }
        default:
            throw new SchemaError(`${where}: type must be integer, number, boolean or string here`);
    }
}

function parseNode(raw: unknown, where: string, depth: number): NodeSpec {
    if (!isObj(raw)) {
        throw new SchemaError(`${where}: must be an object`);
    }
    if (raw.type === 'object') {
        only(raw, ['type', 'properties', ...DISPLAY_KEYS], where);
        if (depth > PARAM_CONFIG_MAX_DEPTH) {
            throw new SchemaError(`${where}: nesting deeper than ${PARAM_CONFIG_MAX_DEPTH}`);
        }
        const props = parseProps(raw.properties, where, name => PROP_RE.test(name), (name, w) => parseNode((raw.properties as Record<string, unknown>)[name], w, depth + 1));
        return { type: 'object', props, ...describeOf(raw, where) };
    }
    if (raw.type === 'array') {
        only(raw, ['type', 'items', 'minItems', 'maxItems', ...DISPLAY_KEYS], where);
        const { minItems = 0, maxItems } = raw;
        if (typeof maxItems !== 'number' || !Number.isInteger(maxItems) || maxItems < 1 || maxItems > PARAM_CONFIG_MAX_LEAVES
            || typeof minItems !== 'number' || !Number.isInteger(minItems) || minItems < 0 || minItems > maxItems) {
            throw new SchemaError(`${where}: array needs maxItems between 1 and ${PARAM_CONFIG_MAX_LEAVES} and 0 <= minItems <= maxItems`);
        }
        return { type: 'array', items: parseLeaf(raw.items, `${where}.items`), minItems, maxItems, ...describeOf(raw, where) };
    }
    return parseLeaf(raw, where);
}

function parseProps(raw: unknown, where: string, nameOk: (name: string) => boolean, each: (name: string, where: string) => NodeSpec): Array<{ name: string; spec: NodeSpec }> {
    if (!isObj(raw) || !Object.keys(raw).length) {
        throw new SchemaError(`${where}: properties must be a non-empty object`);
    }
    return Object.keys(raw).map(name => {
        if (!nameOk(name) || name === '__proto__') {
            throw new SchemaError(`${where}: bad property name "${name}"`);
        }
        return { name, spec: each(name, `${where}.${name}`) };
    });
}

function parseDef(name: string, raw: unknown, where: string): ParamDef {
    if (!isObj(raw)) {
        throw new SchemaError(`${where}: must be an object`);
    }
    if (typeof raw.flag !== 'string' || !FLAG_RE.test(raw.flag)) {
        throw new SchemaError(`${where}: flag must match ${FLAG_RE}`);
    }
    if (RESERVED_FLAGS.includes(raw.flag)) {
        throw new SchemaError(`${where}: flag ${raw.flag} is reserved for the tool layer`);
    }
    const as = raw.as;
    if (as !== undefined && as !== 'kv' && as !== 'json_file') {
        throw new SchemaError(`${where}: as must be "kv" or "json_file"`);
    }
    if (raw.type === 'object') {
        if (!as) {
            throw new SchemaError(`${where}: an object param needs as: "kv" or "json_file"`);
        }
        only(raw, ['type', 'properties', ...DISPLAY_KEYS, 'flag', 'as'], where);
        if (as === 'kv') {
            const props = parseProps(raw.properties, where, k => KV_KEY_RE.test(k), (k, w) => {
                const leaf = parseLeaf((raw.properties as Record<string, unknown>)[k], w);
                if (leaf.type === 'boolean') {
                    throw new SchemaError(`${w}: a kv value must be a number or a string`);
                }
                return leaf;
            });
            return { name, flag: raw.flag, as, spec: { type: 'object', props, ...describeOf(raw, where) } };
        }
        const spec = parseNode({ type: 'object', properties: raw.properties, ...Object.fromEntries(DISPLAY_KEYS.filter(k => raw[k] !== undefined).map(k => [k, raw[k]])) }, where, 1);
        return { name, flag: raw.flag, as, spec };
    }
    if (as) {
        throw new SchemaError(`${where}: as is only for object params`);
    }
    if (raw.type === 'array') {
        throw new SchemaError(`${where}: a top-level param cannot be an array`);
    }
    return { name, flag: raw.flag, spec: parseLeaf(raw, where, ['flag']) };
}

function parseRequiredWhen(raw: unknown, params: ParamDef[]): RequiredWhen[] {
    if (!Array.isArray(raw)) {
        throw new SchemaError('required_when must be an array');
    }
    const names = params.map(p => p.name);
    return raw.map((rule, i) => {
        const where = `required_when[${i}]`;
        if (!isObj(rule)) {
            throw new SchemaError(`${where}: must be an object`);
        }
        only(rule, ['param', 'equals', 'require'], where);
        const { param, equals, require } = rule;
        const spec = typeof param === 'string' ? params.find(p => p.name === param)?.spec : undefined;
        if (spec?.type !== 'string' || !spec.enum) {
            throw new SchemaError(`${where}: param must name a declared string param with an enum`);
        }
        if (typeof equals !== 'string' || !spec.enum.includes(equals)) {
            throw new SchemaError(`${where}: equals must be one of the enum values of ${param}`);
        }
        if (!Array.isArray(require) || !require.length || !require.every(n => typeof n === 'string' && names.includes(n))) {
            throw new SchemaError(`${where}: require must be a non-empty array of declared param names`);
        }
        return { param: param as string, equals, require: [...require as string[]] };
    });
}

/** 解析并校验注册表里一个环节的 params_schema；任何一项不合格整体不采用（由 parseRegistry 并进「整个注册表不采用」） */
export function parseParamsSchema(raw: unknown): { schema: ParamsSchema } | { error: string } {
    try {
        if (!isObj(raw)) {
            throw new SchemaError('must be an object');
        }
        only(raw, ['params', 'required', 'exclusive', 'required_when'], 'params_schema');
        if (!isObj(raw.params) || !Object.keys(raw.params).length) {
            throw new SchemaError('params must be a non-empty object');
        }
        const params = Object.keys(raw.params).map(name => {
            if (!NAME_RE.test(name) || EXCLUSIVE_TOP_LEVEL.includes(name)) {
                throw new SchemaError(`bad param name "${name}"`);
            }
            return parseDef(name, (raw.params as Record<string, unknown>)[name], `params.${name}`);
        });
        const flags = params.map(p => p.flag);
        const dup = flags.find((f, i) => flags.indexOf(f) !== i);
        if (dup) {
            throw new SchemaError(`duplicate flag ${dup}`);
        }
        if (params.filter(p => p.as === 'json_file').length > 1) {
            throw new SchemaError('at most one json_file param per stage (the file path is fixed per stage)');
        }
        const names = params.map(p => p.name);
        const required = raw.required ?? [];
        if (!Array.isArray(required) || !required.every(r => typeof r === 'string' && names.includes(r))) {
            throw new SchemaError('required must list declared param names');
        }
        const exclusive = raw.exclusive ?? [];
        if (!Array.isArray(exclusive) || !exclusive.every(g => Array.isArray(g) && g.length >= 2 && g.every(n => typeof n === 'string' && (names.includes(n) || EXCLUSIVE_TOP_LEVEL.includes(n))))) {
            throw new SchemaError(`exclusive must be groups of at least two names, each a declared param or one of ${EXCLUSIVE_TOP_LEVEL.join(' / ')}`);
        }
        const requiredWhen = raw.required_when === undefined ? undefined : parseRequiredWhen(raw.required_when, params);
        return { schema: { params, required: required as string[], exclusive: exclusive as string[][], ...requiredWhen?.length ? { requiredWhen } : {} } };
    } catch (e) {
        if (e instanceof SchemaError) {
            return { error: e.message };
        }
        throw e;
    }
}

// ---- 提案侧：校验调用方给的 params 并渲染 -------------------------------------

export interface RenderedParams {
    /** 命令行片段（含 flag，值已 quote），按 schema 声明顺序 */
    args: string[];
    /** json_file 参数的内容：路径固定，文本为键排序的规范 JSON */
    config?: { rel: string; text: string };
}

interface Walk { errors: string[]; leaves: number }

const kindOf = (v: unknown): string => Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v;

function checkLeaf(spec: LeafSpec, v: unknown, path: string, w: Walk): unknown {
    w.leaves += 1;
    const bad = (why: string): undefined => {
        w.errors.push(`${path} ${why}`);
        return undefined;
    };
    switch (spec.type) {
        case 'boolean':
            return typeof v === 'boolean' ? v : bad(`must be a boolean, got ${kindOf(v)}`);
        case 'integer':
        case 'number':
            if (typeof v !== 'number' || !Number.isFinite(v) || (spec.type === 'integer' && !Number.isSafeInteger(v))) {
                return bad(`must be ${spec.type === 'integer' ? 'an integer' : 'a finite number'}, got ${typeof v === 'number' ? v : kindOf(v)}`);
            }
            return v < spec.minimum || v > spec.maximum ? bad(`must be between ${spec.minimum} and ${spec.maximum}, got ${v}`) : v;
        case 'string':
            if (typeof v !== 'string') {
                return bad(`must be a string, got ${kindOf(v)}`);
            }
            if (spec.enum) {
                return spec.enum.includes(v) ? v : bad(`must be one of ${spec.enum.join(', ')}`);
            }
            if (v.length < 1 || v.length > spec.maxLength! || !PRINTABLE_RE.test(v) || v.startsWith('-') || !new RegExp(spec.pattern!).test(v)) {
                return bad(`does not match pattern ${spec.pattern} (1-${spec.maxLength} printable characters, not starting with "-")`);
            }
            return v;
    }
}

function checkNode(spec: NodeSpec, v: unknown, path: string, w: Walk): unknown {
    if (spec.type === 'object') {
        if (!isObj(v)) {
            w.errors.push(`${path} must be an object, got ${kindOf(v)}`);
            return undefined;
        }
        const allowed = spec.props.map(p => p.name);
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(v)) {
            if (!allowed.includes(key)) {
                w.errors.push(`${path}.${key} is not a declared key (allowed: ${allowed.join(', ')})`);
            }
        }
        for (const p of spec.props) {
            if (Object.prototype.hasOwnProperty.call(v, p.name)) {
                const r = checkNode(p.spec, v[p.name], `${path}.${p.name}`, w);
                if (r !== undefined) {
                    out[p.name] = r;
                }
            }
        }
        return out;
    }
    if (spec.type === 'array') {
        if (!Array.isArray(v)) {
            w.errors.push(`${path} must be an array, got ${kindOf(v)}`);
            return undefined;
        }
        if (v.length < spec.minItems || v.length > spec.maxItems) {
            w.errors.push(`${path} must have ${spec.minItems}-${spec.maxItems} items, got ${v.length}`);
            return undefined;
        }
        const items = v.map((x, i) => checkLeaf(spec.items, x, `${path}[${i}]`, w));
        return items.every(x => x !== undefined) ? items : undefined;
    }
    return checkLeaf(spec, v, path, w);
}

export const sortKeys = (v: unknown): unknown => Array.isArray(v) ? v.map(sortKeys)
    : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sortKeys(v[k])])) : v;

const isEmptyObject = (v: unknown): boolean => isObj(v) && !Object.keys(v).length;

/**
 * params 对照 schema 校验并渲染成命令行片段。返回 errors 时不得起进程 / 占预算 / 弹审批。
 * 空值（false 布尔、空对象）等价于没写：什么也不渲染，params 为 {} 时命令与不带 params 逐字节一致。
 */
export function renderParams(schema: ParamsSchema, params: unknown, ctx: { run: string; stage: string; design?: string; spec?: string }): { errors: string[] } | RenderedParams {
    if (!isObj(params)) {
        return { errors: [`params must be a JSON object, got ${kindOf(params)}`] };
    }
    const w: Walk = { errors: [], leaves: 0 };
    const names = schema.params.map(p => p.name);
    for (const key of Object.keys(params)) {
        if (!names.includes(key)) {
            w.errors.push(`unknown param "${key}" (allowed: ${names.join(', ')})`);
        }
    }
    const args: string[] = [];
    let config: RenderedParams['config'];
    const present = new Set<string>();
    for (const def of schema.params) {
        if (!Object.prototype.hasOwnProperty.call(params, def.name)) {
            continue;
        }
        const path = def.name;
        const before = w.leaves;
        const value = checkNode(def.spec, params[def.name], path, w);
        if (value === undefined) {
            continue;
        }
        if (value === false || isEmptyObject(value)) {
            continue;
        }
        present.add(def.name);
        if (def.as === 'kv') {
            for (const p of (def.spec as ObjectSpec).props) {
                if (Object.prototype.hasOwnProperty.call(value, p.name)) {
                    args.push(`${def.flag} ${p.name}=${quote(String((value as Record<string, unknown>)[p.name]))}`);
                }
            }
        } else if (def.as === 'json_file') {
            if (w.leaves - before > PARAM_CONFIG_MAX_LEAVES) {
                w.errors.push(`${path} has more than ${PARAM_CONFIG_MAX_LEAVES} values`);
                continue;
            }
            const text = `${JSON.stringify(sortKeys(value), null, 2)}\n`;
            if (text.length > PARAM_CONFIG_MAX_BYTES) {
                w.errors.push(`${path} is larger than ${PARAM_CONFIG_MAX_BYTES} bytes`);
                continue;
            }
            const rel = paramsConfigRel(ctx.run, ctx.stage);
            config = { rel, text };
            args.push(`${def.flag} ${quote(rel)}`);
        } else if (value === true) {
            args.push(def.flag);
        } else {
            args.push(`${def.flag} ${quote(String(value))}`);
        }
    }
    for (const r of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(params, r)) {
            w.errors.push(`${r} is required`);
        }
    }
    for (const rule of schema.requiredWhen ?? []) {
        if (Object.prototype.hasOwnProperty.call(params, rule.param) && params[rule.param] === rule.equals) {
            for (const r of rule.require) {
                if (!Object.prototype.hasOwnProperty.call(params, r)) {
                    w.errors.push(`${r} is required when ${rule.param} is ${rule.equals}`);
                }
            }
        }
    }
    for (const group of schema.exclusive) {
        const given = group.filter(n => present.has(n) || (n === 'design' && ctx.design) || (n === 'spec' && ctx.spec));
        if (given.length > 1) {
            w.errors.push(`${given.join(' and ')} cannot be given together`);
        }
    }
    return w.errors.length ? { errors: w.errors } : { args, ...config ? { config } : {} };
}

/** 拒绝信息：最多 PARAM_ERRORS_SHOWN 条，用 ; 连接 */
export const formatParamErrors = (errors: readonly string[]): string => errors.slice(0, PARAM_ERRORS_SHOWN).join('; ')
    + (errors.length > PARAM_ERRORS_SHOWN ? `; (+${errors.length - PARAM_ERRORS_SHOWN} more)` : '');

// ---- 给 agent 看的 JSON Schema 视图（不含 flag 映射）-----------------------------

function nodeView(spec: NodeSpec): Record<string, unknown> {
    const desc = spec.description ? { description: spec.description } : {};
    switch (spec.type) {
        case 'object':
            return { type: 'object', additionalProperties: false, properties: Object.fromEntries(spec.props.map(p => [p.name, nodeView(p.spec)])), ...desc };
        case 'array':
            return { type: 'array', items: nodeView(spec.items), minItems: spec.minItems, maxItems: spec.maxItems, ...desc };
        case 'integer':
        case 'number':
            return { type: spec.type, minimum: spec.minimum, maximum: spec.maximum, ...desc };
        case 'boolean':
            return { type: 'boolean', ...desc };
        case 'string':
            return { type: 'string', ...spec.enum ? { enum: spec.enum } : { pattern: spec.pattern, maxLength: spec.maxLength }, ...desc };
    }
}

/** capabilities 的 params_schema 与越限 error 的 limits：JSON Schema 子集（不含 flag / as，命令行映射是工具层的事） */
export function paramsSchemaView(schema: ParamsSchema): Record<string, unknown> {
    return {
        type: 'object', additionalProperties: false,
        properties: Object.fromEntries(schema.params.map(p => [p.name, nodeView(p.spec)])),
        required: schema.required,
        ...schema.requiredWhen?.length ? {
            allOf: schema.requiredWhen.map(r => ({ if: { properties: { [r.param]: { const: r.equals } }, required: [r.param] }, then: { required: r.require } })),
        } : {},
        ...schema.exclusive.length ? { exclusive: schema.exclusive } : {},
    };
}
