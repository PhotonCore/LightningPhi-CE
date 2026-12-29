/**
 * LightningPDS：读 PIC spec 展开成器件设计任务（`pic/spec/` 里进 git 的那份，或某次运行 out/runs/<id>/dse/pic/、out/runs/<id>/pic/ 里的输出），
 * 用 gdsfactory 参数化模板得到器件版图。本文件只含参数化部分；其它方法由扩展点补进（前端 PdsMethodExtension，后端 PdsBackendExtension）。
 *
 * 工作区里的文件（项目产物，进 git）：
 *   pic/spec/<name>.pic.json              输入：PIC spec
 *   pic/devices/<device>/task.json        任务：目标、约束、方法、后端、参数
 *   pic/devices/<device>/result/<device>.gds / .lyp / .json   结果
 */
import type { PicCircuit } from './pic-topology';
import type { FloorplanBuildOptions, FloorplanBuildResult, FloorplanReadResult, FloorplanSpec } from './pds-floorplan';

export const PDS_SERVICE_PATH = '/services/lightningflow/pds';
export const PdsService = Symbol('PdsService');

export const PIC_DIR = 'pic';

/** PIC spec 里的一类器件 */
export interface PicCell {
    type: string;
    /** 设计任务的名字（pic/devices/<device>/）：取 manifest 的目录或 devices 的键，缺省 = type */
    device?: string;
    /** devices.<键>.manifest */
    manifest?: string;
    /** 由 top 展开推出的数量（spec 里不许手写） */
    count?: number;
    /** FOM 目标，键如 il_db_max、imbalance_db_max、vpi_v_max、xt_db_max */
    fom?: Record<string, number>;
}

export interface PicSpec {
    schema: 2;
    name: string;
    source?: string;
    platform?: { stack?: string; band_nm?: [number, number]; min_feature_nm?: number; [k: string]: unknown };
    cells: PicCell[];
    eo_interface?: { ref?: string };
    [k: string]: unknown;
}

export interface PicSpecEntry {
    /** 绝对路径 */
    file: string;
    /** 相对工作区根 */
    rel: string;
    spec?: PicSpec;
    error?: string;
    /** 展开结果里每个设计任务（PicCell.device ?? type）的器件实例数 */
    counts?: Record<string, number>;
    /** 内置 / 导出拓扑的光路（mzi-mesh） */
    circuit?: PicCircuit;
    /** 非致命提示（如缺端口表时不查悬空端口） */
    warnings?: string[];
    /** 显式网表里的组合器件（common/pic-spec.ts foldComposites） */
    composites?: PicCell[];
    /** 来自某次运行 out/runs/<id>/dse/pic/（dse 环节的输出）或 out/runs/<id>/pic/（pic 环节）而不是 pic/spec/ */
    runId?: string;
}

/** 任务的方法；公开版只有 parametric，其余取值由扩展带来 */
export type PdsMethod = 'parametric' | (string & {});

/** 一条目标 / 约束；source = spec 表示从 spec 带来（spec 里的原值记在 specValue，改过就能看出差异） */
export interface PdsObjective {
    id: string;
    label?: string;
    op: '<=' | '>=' | '=';
    value: number | null;
    unit?: string;
    source: 'spec' | 'manual';
    specValue?: number;
}

export interface PdsTask {
    schema: 1;
    device: string;
    /** spec 里的器件类型 */
    cell?: string;
    /** 来自哪份 spec（相对工作区根） */
    spec?: string;
    method: PdsMethod;
    solver: string;
    /** parametric：gdsfactory 模板名与参数；其它方法的配置段由扩展定义（任务对象允许额外的键） */
    template?: string;
    params?: Record<string, unknown>;
    objectives: PdsObjective[];
    constraints?: { min_feature_nm?: number; band_nm?: [number, number]; [k: string]: unknown };
    [k: string]: unknown;
}

export interface PdsPort {
    name: string;
    center: [number, number];
    width: number;
    orientation: number;
}

export interface PdsResult {
    gds: string;
    lyp?: string;
    /** 宽、高（µm） */
    bbox?: [number, number];
    ports?: PdsPort[];
    /** 生成时间 */
    built?: string;
    /** 生成时用的方法 / 模板 / 参数；扩展方法记产生它的运行 id */
    method?: PdsMethod;
    run?: string;
    /** 器件模型文件（<device>.model.json，另有 Touchstone .sNp），由扩展方法导出时写入 */
    model?: string;
    template?: string;
    params?: Record<string, unknown>;
    /** pic 环节（ring_flow）完整流程落的派生几何与其哈希；有它的结果按哈希判过期，不看 template / params */
    geometry?: { solve_hash: string; [k: string]: unknown };
    /** 结果取自这次运行的器件求解环节（按运行加载时由扩展顶替），不是 pic/devices/ 里的那份 */
    fromRun?: string;
    /** `--stage gds` 只重画版图的记录（时间、DRC 违例数） */
    layout_redraw?: { built?: string; drc_violations?: number; [k: string]: unknown };
}

export interface PdsDevice {
    name: string;
    /** 绝对路径 pic/devices/<name> */
    dir: string;
    /** 没有 task.json：spec 里有这类器件，但还没建任务 */
    task?: PdsTask;
    /** spec 给出的缺省任务（还没建任务时显示它） */
    proposed?: PdsTask;
    result?: PdsResult;
    /** 任务的参数比结果新（改了参数还没重新生成） */
    stale?: boolean;
    /** stale 的原因是派生几何过期：Generate 只能重画版图尺寸，要在 pic 环节完整重算 */
    needsFullRerun?: boolean;
    error?: string;
}

export type SolverState = 'ready' | 'unavailable' | 'planned' | 'unsupported';

export interface PdsSolver {
    id: string;
    label: string;
    /** parametric 是公开版的求解器；其它取值由扩展登记 */
    kind: string;
    state: SolverState;
    /** 不可用的原因，或计划在哪个阶段做 */
    detail?: string;
    methods: PdsMethod[];
}

export interface PdsInfo {
    root: string;
    specs: PicSpecEntry[];
    /** 按运行读 spec 时，这次运行的 dse 环节没出 spec 的原因（opu=0 等）；出了 spec 或没记原因的旧运行没有 */
    specSkipped?: { runId: string; reason: string };
    devices: PdsDevice[];
    solvers: PdsSolver[];
}

export interface PdsBuildResult {
    result?: PdsResult;
    error?: string;
    /** error 的原因是派生几何过期，要完整重算 */
    needsFullRerun?: boolean;
}

export interface PdsService {
    /** runId：再读 out/runs/<runId>/dse/pic/*.pic.json（dse 环节）和 out/runs/<runId>/pic/*.pic.json（pic 环节）的输出（stage.json 里 kind = pic_spec）；缺省只读 pic/spec/ */
    load(root: string, runId?: string): Promise<PdsInfo>;
    /** 写 pic/devices/<device>/task.json（没有目录就建） */
    saveTask(root: string, task: PdsTask): Promise<void>;
    /** 参数化方法：按任务的模板和参数生成 GDS 到 pic/devices/<device>/result/ */
    build(root: string, device: string): Promise<PdsBuildResult>;
    /** 光子最小 floorplan：读 <root>/floorplan/<chip>.json（没有就返回空结果，不算错误） */
    floorplanRead(root: string, chip: string): Promise<FloorplanReadResult>;
    /** 按 spec 调后台 floorplan 写 <root>/floorplan/<chip>.{json,gds}；检出违例时返回 violations 而不是抛错 */
    floorplanBuild(root: string, spec: FloorplanSpec, opts?: FloorplanBuildOptions): Promise<FloorplanBuildResult>;
    /** 读 floorplan/<chip>.gds 直接复核框与 GC 位置（与 json 无关） */
    floorplanCheck(root: string, chip: string): Promise<FloorplanBuildResult>;
}

/** spec 里的器件类型 → gdsfactory 通用 PDK 的模板（参数化方法的起点） */
export const CELL_TEMPLATES: Record<string, string> = {
    mmi1x2: 'mmi1x2',
    mmi2x2: 'mmi2x2',
    dc: 'coupler',
    directional_coupler: 'coupler',
    crossing: 'crossing',
    phase_shifter: 'straight_heater_metal',
    grating_coupler: 'grating_coupler_elliptical',
    ring: 'ring_single',
    // spec 的组合器件（4 端口 in / thru / drop / add）
    ring_modulator: 'ring_double_pn',
    ring_filter: 'ring_double',
    mzi: 'mzi',
};

/** FOM 键 → 界面上的名字、比较方向、单位 */
export const FOM_KEYS: Record<string, { label: string; op: '<=' | '>='; unit: string }> = {
    q_loaded: { label: 'Loaded Q', op: '>=', unit: '' },
    il_db_max: { label: 'Insertion loss', op: '<=', unit: 'dB' },
    imbalance_db_max: { label: 'Imbalance', op: '<=', unit: 'dB' },
    xt_db_max: { label: 'Crosstalk', op: '<=', unit: 'dB' },
    reflection_db_max: { label: 'Reflection', op: '<=', unit: 'dB' },
    vpi_v_max: { label: 'Vπ', op: '<=', unit: 'V' },
    bandwidth_ghz_min: { label: 'Bandwidth', op: '>=', unit: 'GHz' },
    power_mw_max: { label: 'Power', op: '<=', unit: 'mW' },
    footprint_um2_max: { label: 'Footprint', op: '<=', unit: 'µm²' },
};

/** spec 的一类器件 → 缺省任务（参数化；没有对应模板时 template 留空，等用户挑） */
export function taskFromSpec(cell: PicCell, spec: PicSpec, specRel: string): PdsTask {
    const template = CELL_TEMPLATES[cell.type];
    return {
        schema: 1,
        device: cell.device ?? cell.type,
        cell: cell.type,
        spec: specRel,
        method: 'parametric',
        solver: 'gdsfactory',
        template,
        params: {},
        // *_paper_ref / *_impl 是记录值，不是目标
        objectives: Object.entries(cell.fom ?? {}).filter(([id]) => !/_(paper_ref|impl)$/.test(id)).map(([id, v]) => ({
            id, label: FOM_KEYS[id]?.label, op: FOM_KEYS[id]?.op ?? (id.endsWith('_min') ? '>=' : '<='),
            value: v, unit: FOM_KEYS[id]?.unit, source: 'spec' as const, specValue: v,
        })),
        constraints: {
            min_feature_nm: spec.platform?.min_feature_nm,
            band_nm: spec.platform?.band_nm,
        },
    };
}
