/**
 * Architect 视图：选 workload / 架构 / 变体，编辑探索规格（DSE 空间），看设计点。
 *
 * 读的是 accel-dse 仓库的布局（docs/mlir/09-config.md）：
 * - workloads/<group>/<name>.onnx | .json
 * - arch/<arch>/<Arch>Config.json            schema：有哪些参数、类型、缺省、合法范围、变体蕴含的键
 * - arch/<arch>/targets/<variant>/<workload>.json   探索规格：fixed 取值 / DSE 搜索范围、基线、平台、约束
 * - arch/<arch>/designs/<variant>/<name>.json       设计点：每个 DSE 维度的取值 + 出处
 */
import { ArchStructure } from './arch-structure';

export const ARCHITECT_SERVICE_PATH = '/services/lightningflow/architect';
export const ArchitectService = Symbol('ArchitectService');

export type ParamValue = number | string | boolean;

/** DSE 搜索范围：列举 / 含两端的整数区间 / 从 lo 逐次乘 2 到 hi */
export type DseRange =
    | { values: ParamValue[] }
    | { range: [number, number] }
    | { pow2: [number, number] };

/** 探索规格里的一个参数：要么固定，要么在 DSE 范围里扫 */
/** fixed：取值固定；dse：搜索范围；same_as：绑定，跟着另一维（fixed 或 dse）取相同的值，不是独立的 DSE 维度 */
export type SpecParam = { fixed: ParamValue } | { dse: DseRange } | { same_as: string };

/** arch/<arch>/targets/<variant>/<workload>.json；其他键（_comment、platform、constraints……）保存时原样保留 */
export interface ExplorationSpec {
    arch: string;
    variant: string;
    workload: string;
    /** 基线设计点名（arch/<arch>/designs/<variant>/ 下） */
    baseline?: string;
    params: Record<string, SpecParam>;
    platform?: Record<string, unknown>;
    constraints?: Record<string, number | null>;
    [key: string]: unknown;
}

/** schema 里一个参数的合法范围 */
export interface SchemaRange {
    min?: number;
    max?: number;
    values?: number[];
    names?: string[];
    pow2?: boolean;
    or_zero?: boolean;
}

export interface SchemaParam {
    key: string;
    type: string;
    default?: ParamValue;
    required?: boolean;
    range?: SchemaRange;
    doc?: string;
}

/** arch/<arch>/<Arch>Config.json */
export interface ArchSchema {
    file: string;
    params: SchemaParam[];
    /** 变体 → 蕴含的键和取值（这些键不能写成别的值，也不能扫） */
    variants: Record<string, Record<string, ParamValue>>;
}

import type { CalibCheck, CalibInfo } from './calibration';

export interface WorkloadInfo {
    /** 绝对路径 */
    file: string;
    /** onnx：带 lightningflow.* 元数据的 ONNX（ 的新格式）；json：旧的形状表 */
    format: 'onnx' | 'json';
    name: string;
    /** workloads/ 下的子目录，如 4-vision-cnn */
    group: string;
    class?: number;
    maxTier?: { perf?: number; func?: number };
    /** notes 第一行 */
    summary?: string;
}

export interface ArchInfo {
    name: string;
    /** 绝对路径 arch/<name> */
    dir: string;
    /** targets/ 和 designs/ 下出现过的变体，加上 schema 里声明的变体 */
    variants: string[];
    schema?: ArchSchema;
    schemaError?: string;
    /** 结构骨架 arch/<arch>/<Arch>Structure.json；没有这个文件时 undefined */
    structure?: ArchStructure;
    structureFile?: string;
    /** 读不了、或校验出错（找不到块、表达式写错、参数不在 schema 里） */
    structureErrors?: string[];
    /** 面积 / fmax 标定 arch/<arch>/calib/*.json；没有 calib/ 目录时 undefined */
    calibs?: CalibInfo[];
    /** calib/index.json 的绝对路径 */
    calibIndex?: string;
    calibError?: string;
}

export interface SpecEntry {
    /** 绝对路径 */
    file: string;
    arch: string;
    variant: string;
    workload: string;
    /** 文件名就是 <workload>.json（DSE 的 --target 找的那份）；false 是另外的规格，比如某个需求会话的 */
    canonical?: boolean;
    spec?: ExplorationSpec;
    /** 解析或校验失败 */
    error?: string;
}

/** arch/<arch>/designs/<variant>/<name>.json */
export interface DesignEntry {
    file: string;
    arch: string;
    variant: string;
    /** 文件名（不带 .json），探索规格的 baseline 引用它 */
    name: string;
    workload?: string;
    params: Record<string, ParamValue>;
    /** manual / dse / derived */
    source?: string;
    note?: string;
    /** DSE 选出来的设计点：来自哪次运行 */
    run?: string;
    error?: string;
}

export interface ArchitectInfo {
    root: string;
    workloads: WorkloadInfo[];
    arches: ArchInfo[];
    specs: SpecEntry[];
    designs: DesignEntry[];
}

/** 探索规格文件的路径 */
export function specFile(root: string, arch: string, variant: string, workload: string): string {
    return `${root}/arch/${arch}/targets/${variant}/${workload}.json`;
}

/** workload 的一条问题：还没有 ONNX、没有连接关系、来源没写清楚…… */
export interface WorkloadProblem {
    severity: 'error' | 'warning';
    message: string;
}

/**
 * workload 的类别（DSE 仓库  的 `lightningflow.kind`）：
 * network：连接关系有意义；ops：一组故意互不相连的算子样本（合成 / 重复算子），节点顺序就是评估顺序
 */
export type WorkloadKind = 'network' | 'ops';

/** workload 对应的模型文件（Workload 页用 Netron 打开） */
export interface WorkloadModel {
    kind?: WorkloadKind;
    /** kind 是从元数据读的（true），还是按旧格式 json 推测的 */
    kindDeclared?: boolean;
    /** 旧格式 json：层数、带 in 连接的层数 */
    layers?: number;
    connected?: number;
    /** 层表里不是任何层输出的输入：由 host 摆进来的图输入（input、nn-v1 的 fc_in……） */
    graphInputs?: string[];
    /** 找模型时看过的位置（相对仓库根） */
    searched?: string[];
    /** 按 #136 该怎么生成它 */
    fix?: string;
    problems?: WorkloadProblem[];
    /** 绝对路径；没有时 undefined */
    file?: string;
    format?: 'onnx' | 'tflite';
    irVersion?: number;
    producer?: string;
    opsets?: Array<{ domain: string; version: number }>;
    /** ONNX 模型级 metadata_props；TFLite 没有 */
    metadata?: Record<string, string>;
    /** 生成物的来源（`lightningflow.source`，路径已解析成绝对路径；不存在的文件列在 missing 里） */
    source?: WorkloadSource;
    error?: string;
}

/**
 * 无权重 ONNX 是生成物，来源二选一：
 * - 自定义网络：Python 网络定义 `definition`
 * - 标准网络：上游模型 `model`（sha256 锁定）+ 标注 json `annotations`
 */
export interface WorkloadSource {
    definition?: string;
    model?: string;
    sha256?: string;
    annotations?: string;
    /** 演示数据的说明（不是真正从来源生成的） */
    demo?: string;
    /** 来源里写了、但文件不存在的路径 */
    missing: string[];
}

/** workload 格式的落地 issue（DSE 仓库） */
export const WORKLOAD_FORMAT_ISSUE = 136;

/** ONNX 元数据里 DSE 用的键前缀 */
export const LF_META_PREFIX = 'lightningflow.';

export interface ArchitectService {
    /** 在工作区根目录里找带 workloads/ 或 arch/ 的 DSE 仓库；没有时返回 undefined */
    load(roots: string[]): Promise<ArchitectInfo | undefined>;
    /** 写探索规格文件（先校验是合法 JSON），必要时创建目录 */
    saveSpec(file: string, text: string): Promise<void>;
    /** 切换生效的标定：改 arch/<arch>/calib/index.json 的 active（保留其他字段）。DSE 要重编才用上 */
    setActiveCalib(archDir: string, fileName: string): Promise<void>;
    /** 各份标定的预测 vs 实测：拟合点残差、flow.py 综合过的设计点（ui/scripts/calib_check.py） */
    calibrationCheck(root: string, arch: string): Promise<CalibCheck>;
    /**
     * workload 的模型：ONNX workload 就是它自己；旧格式 json 依次找 source.model、同目录同名 .onnx、
     * 同名子目录里的 .onnx / .tflite
     */
    workloadModel(workloadFile: string): Promise<WorkloadModel>;
}

/** DSE 范围里的候选值个数 */
export function candidateCount(range: DseRange): number {
    if ('values' in range) {
        return range.values.length;
    }
    if ('range' in range) {
        const [lo, hi] = range.range;
        return hi >= lo ? hi - lo + 1 : 0;
    }
    return candidates(range).length;
}

/** DSE 范围展开成候选值（区间最多列 4096 个） */
export function candidates(range: DseRange): ParamValue[] {
    if ('values' in range) {
        return range.values;
    }
    const out: number[] = [];
    if ('range' in range) {
        for (let v = range.range[0]; v <= range.range[1] && out.length < 4096; v++) {
            out.push(v);
        }
    } else {
        const [lo, hi] = range.pow2;
        for (let v = Math.max(1, lo); v <= hi && out.length < 64; v *= 2) {
            out.push(v);
        }
    }
    return out;
}

/** 参数在这个探索问题里可能取的值：fixed 一个，dse 展开，same_as 取被引用那一维的（设计点里不写被绑定的键） */
export function specValues(params: Record<string, SpecParam>, name: string, seen: Set<string> = new Set()): ParamValue[] {
    const p = params[name];
    if (!p || seen.has(name)) {
        return [];
    }
    if ('fixed' in p) {
        return [p.fixed];
    }
    if ('dse' in p) {
        return candidates(p.dse);
    }
    seen.add(name);
    return specValues(params, p.same_as, seen);
}

/** 参数在这个探索问题里的候选个数：fixed 和 same_as（不是独立维度）是 1 */
export function paramCount(p: SpecParam): number {
    return 'dse' in p ? candidateCount(p.dse) : 1;
}

/** 单行 JSON，逗号和冒号后带空格：{"dse": {"values": [8, 16, 32]}} */
function inline(v: unknown): string {
    if (Array.isArray(v)) {
        return `[${v.map(inline).join(', ')}]`;
    }
    if (v && typeof v === 'object') {
        return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${inline(x)}`).join(', ')}}`;
    }
    return JSON.stringify(v);
}

/**
 * 和仓库里手写的探索规格同一个风格：顶层键按原顺序、一个一行，params 一个参数一行、值对齐，
 * platform / constraints 这类小对象写成一行
 */
export function formatSpec(spec: ExplorationSpec): string {
    const lines = Object.entries(spec).map(([key, value]) => {
        if (key === 'params' && value && typeof value === 'object') {
            const names = Object.keys(value as object);
            const width = Math.max(0, ...names.map(n => n.length + 3));
            const params = names.map(n => `    ${`${JSON.stringify(n)}:`.padEnd(width)} ${inline((value as Record<string, unknown>)[n])}`);
            return `  "params": {\n${params.join(',\n')}\n  }`;
        }
        return `  ${JSON.stringify(key)}: ${inline(value)}`;
    });
    return `{\n${lines.join(',\n')}\n}\n`;
}
