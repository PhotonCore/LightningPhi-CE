/**
 * LightningDSE 的 DSE kind（docs/design/lightningdse-generic.md §3）：同一套视图、结果契约和交接机制，差别只写在 kind 描述里。
 * 描述的唯一来源是 accel-dse 的 scripts/common/dse-kinds.json；本仓库存逐字节相同的快照 dse-kinds.snapshot.json
 * （`npm run sync:dse-kinds` 刷新，dse-kinds.spec.ts 在配置了 ACCEL_DSE_ROOT 时核对），形状与字段名照搬，不另起一套。
 * 点文件头的 `kind` 是环节 id（= kind.stage，设计 §3.3 字面），不是 kind 的 id：按 `kind == kinds[x].stage` 配对（kindForStage）。
 */
import { isMissingModule } from './optional-module';

/**
 * 公开版导出树不带快照（不含 DSE kind，kind 列表为空）：缺省时当空列表，下面两个具名 kind 退成空壳，界面按“没有可用 kind”显示。
 * 私有仓里快照一直在，行为不变。
 */
let snapshot: unknown = { schema: 1, kinds: [] };
try {
    // 必须是 try 块里直接写的 require("字面量")：esbuild 只对这种写法放行缺失的模块（见 optional-module.ts）
    snapshot = require('./dse-kinds.snapshot.json');
} catch (e) {
    if (!isMissingModule(e, 'dse-kinds.snapshot')) {
        throw e;
    }
}

/** 图表 / 表格的指标；放在这里（而不是 dse-run-protocol.ts）让公开版不依赖 DSE 运行协议文件 */
export interface MetricInfo {
    /** DsePoint.perf 里的键 */
    key: string;
    /** 界面显示名 */
    label: string;
    unit?: string;
    /** 默认 higher（性能指标越大越好）；拍数、面积这类写 lower */
    better?: 'higher' | 'lower';
}

export interface DseObjective {
    /** DsePoint.perf 里的键，也是光链路点文件里 objectives 的键 */
    key: string;
    /** 产出方原始记录里的字段名（数字 kind：points.json 的字段；光链路：stage.json.metrics.selected 行的字段） */
    field: string;
    label: string;
    unit: string | null;
    better: 'higher' | 'lower';
    /** 只在光链路出现：提供这个目标的档位（convert 档没有 E / 余量）；缺省 = 所有档位都有 */
    tiers?: string[];
}

export interface DseHandoff {
    /** 选点交接的产物 id */
    artifact: string;
    /** 相对运行目录 */
    file: string;
    /** 在 stage.json.metrics 里指向该产物的键（光链路） */
    metrics_key?: string;
    /** 消费这个产物的下游环节 id */
    downstream: string[];
    /** 对产物执行的 IDE 命令（数字 kind） */
    action?: string;
}

export type DseSection = 'constraints' | 'platform' | 'params';

export interface DseRequirementEntry {
    /** 规范需求项 id（光链路取自 agentic_req_map.json 的键） */
    id: string;
    section: DseSection;
    /** 写进问题规格的键 */
    key: string;
    value: 'number' | 'string';
    /** 允许的比较符；缺省不检查 */
    ops?: string[];
}

export interface DseRequirementsMap {
    target: string;
    /** 光链路：问题规格就是该环节的 params（取值域以注册表 params_schema 为准） */
    params_stage?: string;
    /** 光链路：越界拒绝、不夹值 */
    on_out_of_range?: 'reject';
    entries: DseRequirementEntry[];
}

/** 右侧标签页 */
export type DseTab = 'dse' | 'design_points' | 'workload' | 'architecture' | 'report';

export interface DseKind {
    id: string;
    label: string;
    /** 引擎环节 id（注册表里的环节；运行目录里是 <stage>/stage.json）；点文件头的 kind 也是它 */
    stage: string;
    /** 相对运行目录 */
    points_file: string;
    /** 选点文件；光链路没有（选点只是点文件里 selected 标签的那一个） */
    selected_file: string | null;
    /** 第一个是缺省的主性能指标 */
    objectives: DseObjective[];
    area?: { field: string; label: string; unit: string | null };
    handoff: DseHandoff[];
    tabs: DseTab[];
    requirements_map: DseRequirementsMap;
}

const TABS: readonly string[] = ['dse', 'design_points', 'workload', 'architecture', 'report'];
const SECTIONS: readonly string[] = ['constraints', 'platform', 'params'];
const OPS: readonly string[] = ['=', '>=', '<=', '>', '<'];

const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** 校验一个 kind 条目；返回第一个问题（路径 + 原因），没有问题返回 undefined */
function kindProblem(k: unknown): string | undefined {
    if (!isObj(k)) {
        return 'not an object';
    }
    for (const f of ['id', 'label', 'stage', 'points_file']) {
        if (!isStr(k[f])) {
            return `${f}: expected a non-empty string`;
        }
    }
    if (k.selected_file !== null && !isStr(k.selected_file)) {
        return 'selected_file: expected a string or null';
    }
    if (!Array.isArray(k.objectives) || !k.objectives.length) {
        return 'objectives: expected a non-empty list';
    }
    const keys = new Set<string>();
    for (const o of k.objectives as unknown[]) {
        if (!isObj(o) || !isStr(o.key) || !isStr(o.field) || !isStr(o.label) || !(o.unit === null || isStr(o.unit)) || (o.better !== 'higher' && o.better !== 'lower')
            || (o.tiers !== undefined && !isStrList(o.tiers))) {
            return `objectives: bad entry ${JSON.stringify(o)}`;
        }
        if (keys.has(o.key)) {
            return `objectives: duplicate key ${o.key}`;
        }
        keys.add(o.key);
    }
    if (!Array.isArray(k.handoff) || (k.handoff as unknown[]).some(h => !isObj(h) || !isStr(h.artifact) || !isStr(h.file) || !isStrList(h.downstream) || (h.metrics_key !== undefined && !isStr(h.metrics_key)) || (h.action !== undefined && !isStr(h.action)))) {
        return 'handoff: bad entry';
    }
    if (!Array.isArray(k.tabs) || (k.tabs as unknown[]).some(t => typeof t !== 'string' || !TABS.includes(t))) {
        return `tabs: expected a list of ${TABS.join(' / ')}`;
    }
    const rm = k.requirements_map;
    if (!isObj(rm) || !isStr(rm.target) || !Array.isArray(rm.entries)) {
        return 'requirements_map: expected { target, entries[] }';
    }
    const ids = new Set<string>();
    for (const e of rm.entries as unknown[]) {
        if (!isObj(e) || !isStr(e.id) || !isStr(e.key) || !SECTIONS.includes(e.section as string) || (e.value !== 'number' && e.value !== 'string')
            || (e.ops !== undefined && !(isStrList(e.ops) && e.ops.every(op => OPS.includes(op))))) {
            return `requirements_map.entries: bad entry ${JSON.stringify(e)}`;
        }
        if (ids.has(e.id)) {
            return `requirements_map.entries: duplicate id ${e.id}`;
        }
        ids.add(e.id);
    }
    return undefined;
}

/** 解析并校验 dse-kinds.json；kind 的 id 与 stage 都不许重复（点文件按 stage 配对） */
export function parseDseKinds(doc: unknown): { kinds: DseKind[] } | { error: string } {
    if (!isObj(doc) || doc.schema !== 1 || !Array.isArray(doc.kinds)) {
        return { error: 'dse-kinds: expected { schema: 1, kinds[] }' };
    }
    const ids = new Set<string>();
    const stages = new Set<string>();
    for (const [i, k] of (doc.kinds as unknown[]).entries()) {
        const p = kindProblem(k);
        if (p) {
            return { error: `dse-kinds: kinds[${i}]: ${p}` };
        }
        const { id, stage } = k as DseKind;
        if (ids.has(id) || stages.has(stage)) {
            return { error: `dse-kinds: duplicate id / stage at kinds[${i}] (${id} / ${stage})` };
        }
        ids.add(id);
        stages.add(stage);
    }
    return { kinds: doc.kinds as DseKind[] };
}

const parsed = parseDseKinds(snapshot);
if (!('kinds' in parsed)) {
    throw new Error(parsed.error);
}

export const DSE_KINDS: readonly DseKind[] = parsed.kinds;

function required(id: string): DseKind {
    const k = DSE_KINDS.find(x => x.id === id);
    if (k) {
        return k;
    }
    if (DSE_KINDS.length === 0) {
        // 没有快照（公开版）：空壳，id 保留，其余为空；不会出现在 DSE_KINDS 里
        return { id, label: '', stage: '', points_file: '', selected_file: null, objectives: [], handoff: [], tabs: [], requirements_map: { target: '', entries: [] } };
    }
    throw new Error(`dse-kinds snapshot has no kind ${id}`);
}

/** 数字加速器：dse_cnn.py 的 points.json（整张扫描表）、targets.py 的约束键 */
export const DIGITAL_ACCEL: DseKind = required('digital_accel');
/** 光链路：链路 DSE 环节输出的 points.json */
export const PHOTONIC_LINK: DseKind = required('photonic_link');

export function dseKind(id: string | undefined): DseKind | undefined {
    return DSE_KINDS.find(k => k.id === id);
}

/** 点文件头的 kind 是环节 id：按 kind == kinds[x].stage 配对 */
export function kindForStage(stage: string | undefined): DseKind | undefined {
    return stage === undefined ? undefined : DSE_KINDS.find(k => k.stage === stage);
}

/** 约束键（去重，按描述里的顺序） */
export function constraintKeys(kind: DseKind): string[] {
    return [...new Set(kind.requirements_map.entries.filter(m => m.section === 'constraints').map(m => m.key))];
}

/** 某档位提供的目标；没有 tiers 的目标所有档位都有 */
export function objectivesForTier(kind: DseKind, tier: string | undefined): DseObjective[] {
    return kind.objectives.filter(o => !o.tiers || tier === undefined || o.tiers.includes(tier));
}

/** 图表 / 表格的指标（去掉读取适配用的 field / tiers；unit 为 null 的不带 unit） */
export function metricInfos(kind: DseKind, tier?: string): MetricInfo[] {
    return objectivesForTier(kind, tier).map(o => ({ key: o.key, label: o.label, ...(o.unit === null ? {} : { unit: o.unit }), better: o.better }));
}
