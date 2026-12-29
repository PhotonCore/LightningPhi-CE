/**
 * 需求键词表与行内校验：界面手工录入、模型提议、被直接编辑的 .req.json 共用同一份。
 * 不另立规范，只把现有来源拼成一张表：
 *  - 光链路键：photonic-req-map 快照（agentic_req_map.json，键 / 类型 / 比较符 / 单位 / 枚举 / 用户用语；LightningAgent 提示词词汇同源）
 *  - 数字加速器键：dse-kinds 快照 digital_accel 的 requirements_map（缺名称 / 单位的补在下面的最小表里）
 *  - 流程参数与取值范围：kind 的 requirements_map（需求键 → 环节.参数）+ 注册表里链路 DSE 环节的 params_schema（minimum / maximum）
 * 纯数据 / 纯函数，不依赖 Theia。
 */

import { DIGITAL_ACCEL, DSE_KINDS, DseKind } from './dse-kinds';
import { parseParamsSchema, NumberSpec } from './flow-params';
import * as sandboxRegistry from './flow-stages-sandbox.snapshot.json';
import { PHOTONIC_KEYS, MapKey, canonicalKey, convertValue } from './photonic-req-value';
import { REQUIREMENT_OPS, RequirementGroup, RequirementItem, RequirementOp, RequirementStatus } from './requirements';
import { PHOTONIC_REQ_MAP } from './photonic-link-vocab';
import { FABRICATION_TARGETS } from './process-plan';

export type ReqValueType = 'int' | 'float' | 'enum' | 'string';

export interface ReqKey {
    id: string;
    group: RequirementGroup;
    /** 英文名（界面用）与中文名（搜索用，来自映射表的用户用语） */
    label: string;
    labelZh?: string;
    /** 规范单位；无量纲没有 */
    unit?: string;
    /** 允许的单位（含换算用的写法，如 Tb/s）；undefined = 不检查（自定义键） */
    units?: string[];
    type: ReqValueType;
    /** 允许的比较符；undefined = 不限 */
    ops?: RequirementOp[];
    defaultOp: RequirementOp;
    /** type=enum：取值 */
    values?: string[];
    /** 规范单位下的取值范围 */
    min?: number;
    max?: number;
    /** 映射表登记的别名（也认） */
    aliases: string[];
    /** 搜索用语 */
    terms: string[];
    /** 落到哪个流程参数（环节.参数）；没有 = 不会被任何环节使用 */
    flow?: { stage: string; param: string };
    origin: 'photonic' | 'dse';
}

export interface ParamRange { minimum?: number; maximum?: number }

/** 注册表里链路 DSE 环节的 params_schema 范围（取自沙箱注册表快照；工作区注册表有时由调用方覆盖） */
export function registryRanges(raw: unknown = sandboxRegistry): Record<string, Record<string, ParamRange>> {
    const out: Record<string, Record<string, ParamRange>> = {};
    const stages = (raw as { stages?: Array<{ id?: string; params_schema?: unknown }> }).stages ?? [];
    for (const s of stages) {
        if (!s.id || s.params_schema === undefined) {
            continue;
        }
        const r = parseParamsSchema(s.params_schema);
        if ('error' in r) {
            continue;
        }
        const ranges: Record<string, ParamRange> = {};
        for (const p of r.schema.params) {
            if (p.spec.type === 'integer' || p.spec.type === 'number') {
                const n = p.spec as NumberSpec;
                ranges[p.name] = { minimum: n.minimum, maximum: n.maximum };
            }
        }
        out[s.id] = ranges;
    }
    return out;
}

/** 数字加速器键缺的名称 / 单位 / 分组（dse-kinds 只给键与比较符） */
const DIGITAL_INFO: Record<string, { label: string; labelZh: string; unit?: string; group: RequirementGroup }> = {
    fmax_mhz_min: { label: 'Minimum clock frequency', labelZh: '最低时钟频率', unit: 'MHz', group: 'performance' },
    fps_per_core_min: { label: 'Minimum throughput per core', labelZh: '单核最低吞吐', unit: 'frame/s', group: 'performance' },
    onchip_sram_mm2_max: { label: 'Maximum on-chip SRAM area', labelZh: '片上 SRAM 面积上限', unit: 'mm²', group: 'area-power' },
    logic_mm2_max: { label: 'Maximum logic area', labelZh: '逻辑面积上限', unit: 'mm²', group: 'area-power' },
    process: { label: 'Process', labelZh: '工艺', group: 'platform' },
    ddr_capacity_mib: { label: 'DDR capacity', labelZh: 'DDR 容量', unit: 'MiB', group: 'platform' },
};
const UNIT_ALIASES: Record<string, string[]> = { 'mm²': ['mm²', 'mm2', 'mm^2'], 'frame/s': ['frame/s', 'fps', 'frames/s'], MiB: ['MiB'], MHz: ['MHz', 'GHz', 'kHz'] };
/** 单位换算（到规范单位），只给数字加速器键；光链路的换算在映射表 units 里 */
const DIGITAL_FACTOR: Record<string, number> = { MHz: 1, GHz: 1000, kHz: 0.001 };

/** 光链路映射表的类型换成界面类型 */
const toType = (t: string): ReqValueType => (t === 'int' ? 'int' : t === 'enum' ? 'enum' : 'float');

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const isAscii = (t: string): boolean => /^[\x20-\x7e]+$/.test(t);

const OP_FOR: Record<string, RequirementOp[]> = {
    '=': ['=', '≈'],
    '<=': ['<=', '<', '=', '≈'],
    '>=': ['>=', '>', '=', '≈'],
};

/** 内在的下限（与范围无关的常识：个数至少 1、误码率在 (0, 1]） */
const SANITY: Record<string, { min?: number; max?: number }> = {
    channel_count: { min: 1 },
    prbs_order: { min: 1 },
    port_count: { min: 1 },
    ber_max: { min: 1e-30, max: 1 },
    ber_full_max: { min: 1e-30, max: 1 },
};

function flowOf(kinds: readonly DseKind[], id: string): { stage: string; param: string; ops?: string[] } | undefined {
    for (const k of kinds) {
        const e = k.requirements_map.entries.find(x => x.id === id);
        if (e) {
            return { stage: k.requirements_map.params_stage ?? k.stage, param: e.key, ops: e.ops };
        }
    }
    return undefined;
}

export interface ReqVocab {
    keys: ReqKey[];
    byId: Map<string, ReqKey>;
    ranges: Record<string, Record<string, ParamRange>>;
}

export function buildVocab(opts: { ranges?: Record<string, Record<string, ParamRange>> } = {}): ReqVocab {
    const ranges = opts.ranges ?? registryRanges();
    const keys: ReqKey[] = [];
    // 光链路：映射表里的全部键
    for (const [id, k] of Object.entries(PHOTONIC_KEYS) as Array<[string, MapKey]>) {
        const terms = k.terms ?? [];
        const en = terms.find(isAscii) ?? id;
        const zh = terms.find(t => !isAscii(t));
        const flow = flowOf(DSE_KINDS, id);
        const range = flow ? ranges[flow.stage]?.[flow.param] : undefined;
        const sanity = SANITY[id] ?? {};
        const unitSet = (PHOTONIC_REQ_MAP as unknown as { units: Record<string, Record<string, number>> }).units[k.unit_set ?? 'none'] ?? {};
        // 比较符：映射表给的（需求检查用）与流程参数的映射登记的（Send to LightningDSE 用，如 r_min_gbps 收 >=）取并集；缺省取流程参数的第一个
        const ops = k.op ? [...new Set([...(flow?.ops ?? []), ...OP_FOR[k.op]])] as RequirementOp[] : undefined;
        keys.push({
            id, group: 'photonic', label: cap(en), labelZh: zh, unit: k.unit, units: Object.keys(unitSet),
            type: toType(k.type), ops, defaultOp: (flow?.ops?.[0] ?? k.op ?? '=') as RequirementOp,
            values: k.values ? Object.keys(k.values) : undefined,
            min: range?.minimum ?? sanity.min, max: range?.maximum ?? sanity.max,
            aliases: k.aliases ?? [], terms, flow: flow && { stage: flow.stage, param: flow.param }, origin: 'photonic',
        });
    }
    // 数字加速器：规范 id（id 与落点同名）；别名（fmax_mhz → fmax_mhz_min）只用于认键
    for (const e of DIGITAL_ACCEL.requirements_map.entries) {
        if (e.id !== e.key) {
            continue;
        }
        const info = DIGITAL_INFO[e.id];
        const aliases = DIGITAL_ACCEL.requirements_map.entries.filter(x => x.key === e.key && x.id !== e.id).map(x => x.id);
        const ops = e.value === 'string' ? ['='] : e.ops;
        keys.push({
            id: e.id, group: info?.group ?? 'other', label: info?.label ?? e.id, labelZh: info?.labelZh, unit: info?.unit,
            units: info?.unit ? (UNIT_ALIASES[info.unit] ?? [info.unit]) : [],
            type: e.value === 'string' ? 'string' : 'float', ops: ops as RequirementOp[] | undefined,
            defaultOp: ((ops?.[0] as RequirementOp | undefined) ?? '='),
            aliases, terms: [info?.label ?? e.id, ...(info?.labelZh ? [info.labelZh] : [])],
            flow: { stage: DIGITAL_ACCEL.stage, param: e.key }, origin: 'dse',
        });
    }
    keys.push({
        id: 'workload', group: 'workload', label: 'Workload', labelZh: '工作负载', type: 'string', ops: ['='], defaultOp: '=', aliases: [],
        terms: ['Workload', '工作负载'], flow: { stage: DIGITAL_ACCEL.stage, param: 'workload' }, origin: 'dse',
    });
    keys.push({
        id: 'fabrication_target', group: 'platform', label: 'Fabrication target', labelZh: '流片目标', type: 'enum', ops: ['='], defaultOp: '=', aliases: [],
        values: [...FABRICATION_TARGETS], terms: ['Fabrication target', '流片目标', 'tape-out', 'shuttle'], origin: 'dse',
    });
    const byId = new Map<string, ReqKey>();
    for (const k of keys) {
        byId.set(k.id, k);
        k.aliases.forEach(a => byId.set(a, k));
    }
    return { keys, byId, ranges };
}

export const REQ_VOCAB: ReqVocab = buildVocab();

/** 需求 id 对应的词表键；自定义键返回 undefined（光链路认映射表的别名与大小写，数字键与 Send to LightningDSE 一样按原样） */
export function lookupKey(id: string, vocab: ReqVocab = REQ_VOCAB): ReqKey | undefined {
    const c = canonicalKey(id);
    return (c ? vocab.byId.get(c) : undefined) ?? vocab.byId.get(id.trim());
}

/** 搜索：id、英文名、中文名、别名与用户用语，大小写不敏感；空查询给全部。group 给了就只列该组的键 */
export function searchKeys(query: string, group?: RequirementGroup, vocab: ReqVocab = REQ_VOCAB): ReqKey[] {
    const q = query.trim().toLowerCase();
    return vocab.keys.filter(k => (!group || k.group === group)
        && (!q || [k.id, k.label, k.labelZh ?? '', ...k.aliases, ...k.terms].some(s => s.toLowerCase().includes(q))));
}

/** 选中一个键后自动填的字段 */
export function itemFromKey(k: ReqKey): Pick<RequirementItem, 'id' | 'group' | 'label' | 'op' | 'unit'> {
    return { id: k.id, group: k.group, label: k.label, op: k.defaultOp, ...(k.unit ? { unit: k.unit } : {}) };
}

/** 这一项落到哪个流程参数；没有返回 undefined（自定义键或词表里没有映射的键） */
export function mappingOf(id: string, vocab: ReqVocab = REQ_VOCAB): { stage: string; param: string } | undefined {
    return lookupKey(id, vocab)?.flow;
}

export interface ReqIssue {
    field: 'id' | 'op' | 'value' | 'unit';
    message: string;
}

const hasValue = (v: RequirementItem['value']): boolean => v !== undefined && v !== null && v !== '';

const fmt = (n: number): string => (Math.abs(n) >= 1e6 || (n !== 0 && Math.abs(n) < 1e-3) ? n.toExponential() : String(n));

/**
 * 校验一项：类型、范围、枚举、比较符、单位。自定义键只查比较符与 id 非空。
 * 空值不算错（open / proposed 允许没有值）；要置为 confirmed 用 confirmIssues。
 */
export function validateItem(item: RequirementItem, vocab: ReqVocab = REQ_VOCAB): ReqIssue[] {
    const issues: ReqIssue[] = [];
    if (!item.id || !item.id.trim()) {
        return [{ field: 'id', message: 'The key is empty.' }];
    }
    if (item.op !== undefined && !(REQUIREMENT_OPS as string[]).includes(item.op)) {
        issues.push({ field: 'op', message: `Unknown comparison "${item.op}"; use one of ${REQUIREMENT_OPS.join(' ')}.` });
    }
    const k = lookupKey(item.id, vocab);
    if (!k) {
        return issues;
    }
    const op = item.op ?? '=';
    if (k.ops && (REQUIREMENT_OPS as string[]).includes(op) && !k.ops.includes(op)) {
        issues.push({ field: 'op', message: `${k.id} takes ${k.ops.join(' ')}, not ${op}.` });
    }
    const unit = (item.unit ?? '').trim();
    if (k.units && unit && !k.units.includes(unit)) {
        issues.push({ field: 'unit', message: k.units.length ? `Unit "${unit}" does not fit ${k.id}; use ${k.units.join(', ')}.` : `${k.id} has no unit; remove "${unit}".` });
    }
    if (!hasValue(item.value)) {
        return issues;
    }
    const v = item.value;
    if (k.type === 'enum') {
        const ok = typeof v === 'string' && (PHOTONIC_KEYS[k.id] ? !('why' in convertValue(PHOTONIC_KEYS[k.id], item)) : !!k.values?.includes(v));
        if (!ok) {
            issues.push({ field: 'value', message: `Not an allowed value; use one of ${(k.values ?? []).join(', ')}.` });
        }
        return issues;
    }
    if (k.type === 'string') {
        if (typeof v !== 'string') {
            issues.push({ field: 'value', message: 'Must be text.' });
        }
        return issues;
    }
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    if (typeof v === 'boolean' || !isFinite(n)) {
        issues.push({ field: 'value', message: 'Must be a number.' });
        return issues;
    }
    // 换成规范单位再查整数与范围
    let canon = n;
    if (k.origin === 'photonic') {
        const c = convertValue(PHOTONIC_KEYS[k.id], item);
        if ('why' in c) {
            if (!issues.some(i => i.field === 'unit')) {
                issues.push({ field: c.why.startsWith('unit') ? 'unit' : 'value', message: k.type === 'int' && !Number.isInteger(n) ? 'Must be a whole number.' : `Cannot convert ${v}${unit ? ' ' + unit : ''}.` });
            }
            return issues;
        }
        canon = c.value as number;
    } else {
        canon = Number((n * (DIGITAL_FACTOR[unit] ?? 1)).toPrecision(12));
    }
    if (k.type === 'int' && !Number.isInteger(canon)) {
        issues.push({ field: 'value', message: 'Must be a whole number.' });
    }
    if ((k.min !== undefined && canon < k.min) || (k.max !== undefined && canon > k.max)) {
        const range = k.min !== undefined && k.max !== undefined ? `${fmt(k.min)} – ${fmt(k.max)}` : k.min !== undefined ? `≥ ${fmt(k.min)}` : `≤ ${fmt(k.max!)}`;
        issues.push({ field: 'value', message: `Out of range: ${fmt(canon)}${k.unit ? ' ' + k.unit : ''}; allowed ${range}${k.unit ? ' ' + k.unit : ''}.` });
    }
    return issues;
}

/** 置为 confirmed 前的检查：行内错误加上「已知键必须有值」；返回空数组才能确认 */
export function confirmIssues(item: RequirementItem, vocab: ReqVocab = REQ_VOCAB): ReqIssue[] {
    const issues = validateItem(item, vocab);
    if (!hasValue(item.value) && !issues.some(i => i.field === 'value')) {
        issues.push({ field: 'value', message: 'A confirmed requirement needs a value.' });
    }
    return issues;
}

export const canConfirm = (item: RequirementItem, vocab: ReqVocab = REQ_VOCAB): boolean => confirmIssues(item, vocab).length === 0;

/** 把一项的校验问题合成一句话（给模型的工具结果用） */
export function issuesText(issues: ReqIssue[]): string {
    return issues.map(i => `${i.field}: ${i.message}`).join(' ');
}

export interface FileProblem {
    /** 出问题的项 id；整份文件级的问题没有 */
    id?: string;
    message: string;
}

const STATUSES: RequirementStatus[] = ['confirmed', 'proposed', 'open'];
const GROUP_IDS = ['workload', 'performance', 'area-power', 'platform', 'interfaces', 'photonic', 'other'];

/**
 * 直接编辑过的 .req.json：逐条列出格式 / 取值问题（parseRequirements 对这些是宽松读取，丢掉或改写，不报错）。
 * 读不了的 JSON 由调用方报；这里只看能解析的内容。
 */
export function fileProblems(text: string, vocab: ReqVocab = REQ_VOCAB): FileProblem[] {
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch {
        return [];
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return [];
    }
    const doc = raw as Record<string, unknown>;
    const out: FileProblem[] = [];
    if (doc.items !== undefined && !Array.isArray(doc.items)) {
        out.push({ message: '"items" must be a list; none of the items were read.' });
    }
    const seen = new Set<string>();
    (Array.isArray(doc.items) ? doc.items : []).forEach((it: unknown, n: number) => {
        const at = `items[${n}]`;
        if (!it || typeof it !== 'object' || Array.isArray(it)) {
            out.push({ message: `${at}: not an object; ignored.` });
            return;
        }
        const i = it as Record<string, unknown>;
        if (typeof i.id !== 'string' || !i.id.trim()) {
            out.push({ message: `${at}: "id" is missing or not text; this item was dropped.` });
            return;
        }
        const id = i.id;
        const push = (message: string) => out.push({ id, message });
        if (seen.has(id)) {
            push('Duplicate id; only the first one is used by the flow.');
        }
        seen.add(id);
        if (typeof i.group !== 'string' || !GROUP_IDS.includes(i.group)) {
            push(`Unknown group ${JSON.stringify(i.group ?? null)}; shown under Other.`);
        }
        if (!STATUSES.includes(i.status as RequirementStatus)) {
            push(`Unknown status ${JSON.stringify(i.status ?? null)}; read as open.`);
        }
        if (i.op !== undefined && !(REQUIREMENT_OPS as string[]).includes(i.op as string)) {
            push(`Unknown comparison ${JSON.stringify(i.op)}.`);
        }
        const v = i.value;
        if (v !== undefined && v !== null && typeof v !== 'number' && typeof v !== 'string' && typeof v !== 'boolean') {
            push('"value" must be a number, text or boolean.');
            return;
        }
        if (i.unit !== undefined && typeof i.unit !== 'string') {
            push('"unit" must be text.');
            return;
        }
        for (const issue of validateItem(i as unknown as RequirementItem, vocab)) {
            push(`${issue.field}: ${issue.message}`);
        }
    });
    if (doc.open !== undefined && !Array.isArray(doc.open)) {
        out.push({ message: '"open" must be a list of questions; none were read.' });
    }
    (Array.isArray(doc.open) ? doc.open : []).forEach((q: unknown, n: number) => {
        if (!q || typeof q !== 'object' || typeof (q as { question?: unknown }).question !== 'string') {
            out.push({ message: `open[${n}]: no "question" text; dropped.` });
        }
    });
    return out;
}

/** 已读入的文档里现在还有问题的项（界面改过之后，文件级问题清掉，剩这个） */
export function itemProblems(items: readonly RequirementItem[], vocab: ReqVocab = REQ_VOCAB): FileProblem[] {
    return items.flatMap(i => validateItem(i, vocab).map(issue => ({ id: i.id, message: `${issue.field}: ${issue.message}` })));
}
