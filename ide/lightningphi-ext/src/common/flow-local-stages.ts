/**
 * 本地环节描述符（设计 / 阶段二设计 CR-7、CR-8）：环节注册表 scripts/common/flow-stages.json 在 accel-dse 仓库，
 * 只放数字 / pic / analog；pds（scripts/pds/fdfd_adjoint.py）在本仓库，所以它的描述符放在这里（字段与注册表同 schema），
 * 由 mergeStages 并进同一份清单。注册表以后自己有了同 id 的环节，以注册表为准，本地描述符让位（单一来源）。
 * 纯数据 / 纯函数，不依赖 Theia 和文件系统；状态映射规则见 docs/flow-pds-stage.md。
 */
import { FlowStage } from './flow-stages';
import { StageRaw, parseUtc } from './run-stage';
import { isMissingModule } from './optional-module';

/**
 * 逆向设计（伴随）求解器的器件范围判定，在商业侧文件 pds-adjoint-protocol.ts 里；公开版没有这个文件，此时本地 pds 环节不可用。
 * 必须是 try 块里直接写的 require("字面量")：esbuild 只对这种写法放行缺失的模块（见 common/optional-module.ts）。
 */
type AdjointSupportFn = (type: string) => { supported: true } | { supported: false; reason: string };
let adjointSupport: AdjointSupportFn | undefined;
try {
    adjointSupport = require('./pds-adjoint-protocol').adjointSupport;
} catch (e) {
    if (!isMissingModule(e, 'pds-adjoint-protocol')) {
        throw e;
    }
}
/** 本地 pds 环节（伴随求解器）是否可用：只有带商业侧 PDS 文件的安装才有 */
export const PDS_LOCAL_STAGE_AVAILABLE = adjointSupport !== undefined;

export const PDS_STAGE_ID = 'pds';
/** 求解器不识别、由工具层在命令里替换的占位符（{run} 仍由 commandFor 渲染） */
export const PDS_PYTHON_PLACEHOLDER = '{pds_python}';
export const PDS_SOLVER_PLACEHOLDER = '{pds_solver}';
export const PDS_TASK_PLACEHOLDER = '{design}';
/** 环节目录里的任务快照：agent 指向的 task.json 在启动时复制到这里，求解器跑的是这份（校验的也是这份） */
export const PDS_TASK_SNAPSHOT = 'task.json';

/** 硬上限：越限由工具层直接报 error，不审批、不占预算（阶段二设计 CR-8；数值是 spike 前的提案值，可调） */
export interface LocalStageLimits {
    /** adjoint.iterations 上限（缺省 80 在内） */
    iterationsMax: number;
    /** adjoint.design_um 每边上限（µm） */
    designUmMax: number;
    /** adjoint.grid_um 下限（µm）：更细的网格单次迭代 > 30 s，且原型没做过网格收敛验证 */
    gridUmMin: number;
    /** adjoint.grid_um 上限（µm）：基线测试里验证过的最粗网格（0.1，波导宽 0.5 µm 时横向 5 格）；更粗的网格没有验证，结果无意义 */
    gridUmMax: number;
    /** adjoint.wavelength_um 下限（µm）：O 波段起点（ITU O 波段 1.26 µm） */
    wavelengthUmMin: number;
    /** adjoint.wavelength_um 上限（µm）：U 波段终点（1.675 µm）；求解器本身不固定波长（缺省 1.55），范围取通信 O～U 波段，覆盖 D08 基线的 1.325 */
    wavelengthUmMax: number;
    /** 单次运行的墙钟上限（s）：到点 SIGTERM，求解器做完当前一步后记 stopped（有可用结果） */
    wallSMax: number;
    /** 内联 params 的 constraints.min_feature_nm 下限（nm）：本环节不读规格，读不到真正的工艺下限，取求解器缺省值作保守下限；只管 params，不管人写的任务文件 */
    minFeatureNmMin: number;
}

/** 上限的对外形状（capabilities 与越限 error 里的 limits） */
export const limitsView = (lim: LocalStageLimits): Record<string, number> => ({
    iterations_max: lim.iterationsMax, design_um_max: lim.designUmMax, grid_um_min: lim.gridUmMin, grid_um_max: lim.gridUmMax, wavelength_um_min: lim.wavelengthUmMin, wavelength_um_max: lim.wavelengthUmMax, wall_s_max: lim.wallSMax, params_min_feature_nm_min: lim.minFeatureNmMin,
});

export interface LocalStageSpec {
    stage: FlowStage;
    /** 写进工具描述和 capabilities 的说明：器件范围如实声明，不宣称更多 */
    note: string;
    limits: LocalStageLimits;
    /** 声明了就接受 run_stage 的内联 params（JSON schema 给 agent 看；字段白名单取自它，校验由 taskFromPdsParams 在工具层做） */
    paramsSchema?: Record<string, unknown>;
}

export const PDS_LIMITS: LocalStageLimits = { iterationsMax: 200, designUmMax: 6, gridUmMin: 0.04, gridUmMax: 0.1, wavelengthUmMin: 1.26, wavelengthUmMax: 1.675, wallSMax: 1800, minFeatureNmMin: 100 };

/** pds 内联 params 的形状（与 pic/devices/<d>/task.json 同形的子集）；不在这里的字段一律拒绝，固定参数另给原因 */
export const PDS_PARAMS_SCHEMA: Record<string, unknown> = {
    type: 'object',
    additionalProperties: false,
    description: 'The pds task inline (same shape as a task.json, restricted to the fields below). Fixed by the stage, not settable: learning_rate, waveguide_width_um.',
    properties: {
        device: { type: 'string', description: 'Device type, must be a splitter / router (device or cell is required)' },
        cell: { type: 'string', description: 'Cell name; its type is checked like device' },
        adjoint: {
            type: 'object', additionalProperties: false,
            properties: {
                outputs: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { y_um: { type: 'number' }, target: { type: 'number', minimum: 0 } }, required: ['y_um'] }, description: 'Output ports: y_um offset and target power fraction' },
                design_um: { type: 'array', items: { type: 'number', exclusiveMinimum: 0, maximum: PDS_LIMITS.designUmMax }, minItems: 2, maxItems: 2, description: '[width, height] of the design region in um' },
                iterations: { type: 'integer', minimum: 1, maximum: PDS_LIMITS.iterationsMax },
                grid_um: { type: 'number', minimum: PDS_LIMITS.gridUmMin, maximum: PDS_LIMITS.gridUmMax, description: 'Grid cell size in um (default 0.04); a finer grid is slower, a coarser one is not validated' },
                wavelength_um: { type: 'number', minimum: PDS_LIMITS.wavelengthUmMin, maximum: PDS_LIMITS.wavelengthUmMax, description: 'Optimization wavelength in um (default 1.55); the solver is single-wavelength, the O to U band is accepted' },
            },
        },
        constraints: {
            type: 'object', additionalProperties: false,
            properties: {
                min_feature_nm: { type: 'number', minimum: PDS_LIMITS.minFeatureNmMin, description: 'Minimum feature size in nm (never below the platform minimum)' },
                band_nm: {
                    type: 'array', items: { type: 'number', exclusiveMinimum: 0 }, minItems: 2, maxItems: 2,
                    description: '[lo, hi] wavelength band in nm, lo < hi. Recorded in the task snapshot only; the optimization is single-wavelength (adjoint.wavelength_um) and ignores it. '
                        + 'Only a later spectrum sweep (the PDS view) uses it as its range',
                },
            },
        },
    },
};

export const PDS_SPEC: LocalStageSpec = {
    stage: {
        id: PDS_STAGE_ID,
        domain: 'photonic',
        label: 'LightningPDS: 2D FDFD adjoint inverse design (research prototype)',
        command: `${PDS_PYTHON_PLACEHOLDER} ${PDS_SOLVER_PLACEHOLDER} run ${PDS_TASK_PLACEHOLDER} {run}/pds`,
        requires: [],
        after: [],
        inputs: [],
        outputs: [],
        env: 'local',
        approval: false,
        needsDesign: true,
        produces: ['json'],
        // 不属于缺省全流程：要有任务文件才能跑
        default: false,
        // spike实测：约 3.2 s/迭代，典型 60 迭代 ≈ 3.2 min；随 adjoint.iterations 线性变化
        expectedS: 200,
    },
    note: 'pds: 2D FDFD adjoint inverse design (research prototype: TE, single wavelength, 40 nm default grid). Devices: splitters / routers only '
        + '(one input, N outputs with target power fractions; see solver.devices in capabilities), NOT microrings or anything else. '
        + 'Input: either design = a task file (e.g. pic/devices/<device>/task.json) or params = the task inline (see params_schema in capabilities; '
        + 'the params are written to the run directory, never to pic/devices/), exactly one of the two; spec is not accepted. '
        + `Limits: iterations <= ${PDS_LIMITS.iterationsMax}, design_um <= ${PDS_LIMITS.designUmMax} per side, grid_um in [${PDS_LIMITS.gridUmMin}, ${PDS_LIMITS.gridUmMax}], wavelength_um in [${PDS_LIMITS.wavelengthUmMin}, ${PDS_LIMITS.wavelengthUmMax}] (default 1.55), `
        + `params.constraints.min_feature_nm >= ${PDS_LIMITS.minFeatureNmMin}, wall clock <= ${PDS_LIMITS.wallSMax / 60} min per run; `
        + 'learning_rate and waveguide_width_um are fixed and cannot be set in params; the optimization is single-wavelength (adjoint.wavelength_um, default 1.55 um, settable 1.26-1.675 um); '
        + 'params.constraints.band_nm [lo, hi] is accepted and recorded in the task snapshot but does NOT enter the optimization or the stage metrics (it is only the sweep range of a later spectrum run); '
        + 'a request over a limit is an error (no approval, no budget). '
        + 'Typical duration (expected_s) is for ~60 iterations, about 3.2 s per iteration. '
        + 'Result metrics (get_stage): split_error, transmission_total, insertion_loss_db, norm_violation (true = invalid result), '
        + 'binarization_last, fom_gain_last20pct; state done does not mean the target split is met, judge by the metrics.',
    limits: PDS_LIMITS,
    paramsSchema: PDS_PARAMS_SCHEMA,
};

export const LOCAL_STAGE_SPECS: readonly LocalStageSpec[] = [PDS_SPEC];

/** 注册表 + 本地描述符：本地的排在注册表后面；注册表已有同 id 的环节时以注册表为准，该本地描述符不生效 */
export function mergeStages(registry: readonly FlowStage[], locals: readonly LocalStageSpec[]): { stages: FlowStage[]; local: LocalStageSpec[] } {
    const extra = locals.filter(l => !registry.some(s => s.id === l.stage.id));
    return { stages: [...registry, ...extra.map(l => l.stage)], local: extra };
}

// ---- 任务校验 ---------------------------------------------------------------

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
type Obj = Record<string, unknown>;
const plainObject = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * agent 指向的 task.json 能不能交给求解器（只管求解器之外的范围与硬上限，字段合法性仍由 fdfd_adjoint.py 的 validate_task 把关）。
 * 返回第一条违规的一行说明；没问题返回 undefined。器件范围按 pds-protocol 的 adjointSupport（与 PDS 视图同一判定）
 */
export function validatePdsTask(task: unknown, limits: LocalStageLimits = PDS_LIMITS): string | undefined {
    if (!task || typeof task !== 'object' || Array.isArray(task)) {
        return 'task: expected a JSON object';
    }
    const t = task as Record<string, unknown>;
    if (t.method !== undefined && t.method !== 'adjoint') {
        return `method: must be "adjoint" (got ${JSON.stringify(t.method)}); this stage only runs the FDFD adjoint solver`;
    }
    if (t.solver !== undefined && t.solver !== 'fdfd-adjoint') {
        return `solver: must be "fdfd-adjoint" (got ${JSON.stringify(t.solver)})`;
    }
    const type = typeof t.cell === 'string' && t.cell ? t.cell : typeof t.device === 'string' && t.device ? t.device : undefined;
    if (!type) {
        return 'cell / device: the device type is required (the stage only runs splitters / routers and the type is checked)';
    }
    if (!adjointSupport) {
        return 'the pds stage is not available in this edition';
    }
    const support = adjointSupport(type);
    if (!support.supported) {
        return `device ${type}: the FDFD adjoint solver cannot express this device (${support.reason}); it only does splitters / routers, not microrings or other devices`;
    }
    const cfg = t.adjoint;
    if (cfg === undefined || cfg === null) {
        return undefined;
    }
    if (typeof cfg !== 'object' || Array.isArray(cfg)) {
        return 'adjoint: expected an object';
    }
    const a = cfg as Record<string, unknown>;
    if (a.iterations !== undefined && a.iterations !== null) {
        if (!isNum(a.iterations) || !Number.isInteger(a.iterations) || a.iterations < 1) {
            return `adjoint.iterations: expected an integer >= 1, got ${JSON.stringify(a.iterations)}`;
        }
        if (a.iterations > limits.iterationsMax) {
            return `adjoint.iterations = ${a.iterations} exceeds the limit ${limits.iterationsMax}`;
        }
    }
    if (a.design_um !== undefined && a.design_um !== null) {
        if (!Array.isArray(a.design_um) || a.design_um.length !== 2 || !a.design_um.every(isNum)) {
            return `adjoint.design_um: expected [width, height], got ${JSON.stringify(a.design_um)}`;
        }
        const over = (a.design_um as number[]).find(v => v > limits.designUmMax);
        if (over !== undefined) {
            return `adjoint.design_um = ${JSON.stringify(a.design_um)} exceeds the limit ${limits.designUmMax} um per side`;
        }
    }
    if (a.grid_um !== undefined && a.grid_um !== null) {
        if (!isNum(a.grid_um) || a.grid_um <= 0) {
            return `adjoint.grid_um: expected a positive number, got ${JSON.stringify(a.grid_um)}`;
        }
        if (a.grid_um < limits.gridUmMin) {
            return `adjoint.grid_um = ${a.grid_um} is finer than the limit ${limits.gridUmMin} um (a finer grid takes over 30 s per iteration)`;
        }
        if (a.grid_um > limits.gridUmMax) {
            return `adjoint.grid_um = ${a.grid_um} is coarser than the limit ${limits.gridUmMax} um (a coarser grid has not been validated)`;
        }
    }
    if (a.wavelength_um !== undefined && a.wavelength_um !== null) {
        if (!isNum(a.wavelength_um)) {
            return `adjoint.wavelength_um: expected a finite number (um), got ${typeof a.wavelength_um === 'number' ? String(a.wavelength_um) : JSON.stringify(a.wavelength_um)}`;
        }
        if (a.wavelength_um < limits.wavelengthUmMin || a.wavelength_um > limits.wavelengthUmMax) {
            return `adjoint.wavelength_um = ${a.wavelength_um} is outside [${limits.wavelengthUmMin}, ${limits.wavelengthUmMax}] um (O to U band)`;
        }
    }
    const band = plainObject(t.constraints) ? t.constraints.band_nm : undefined;
    if (band !== undefined && band !== null) {
        if (!Array.isArray(band) || band.length !== 2 || !band.every(isNum)) {
            return `constraints.band_nm: expected [lo, hi] (two numbers, in nm), got ${JSON.stringify(band)}`;
        }
        if (band[0] <= 0 || band[1] <= 0) {
            return `constraints.band_nm: expected positive wavelengths in nm, got ${JSON.stringify(band)}`;
        }
        if (band[0] >= band[1]) {
            return `constraints.band_nm: expected lo < hi, got ${JSON.stringify(band)}`;
        }
    }
    return undefined;
}

/** 求解器固定、agent 不能改的参数：给出专门的原因，而不是笼统的“不认识” */
const PDS_FIXED_PARAMS = ['learning_rate', 'waveguide_width_um'];

const propsOf = (schema: unknown): Obj => ((schema as { properties?: Obj }).properties ?? {});

/** obj 里有没有不在白名单里的键；返回第一条违规说明。null 视同没写 */
function unknownKey(where: string, obj: Obj, allowed: Obj): string | undefined {
    for (const k of Object.keys(obj)) {
        if (obj[k] === null || k in allowed) {
            continue;
        }
        return PDS_FIXED_PARAMS.includes(k)
            ? `${where}.${k}: fixed by the stage and cannot be set`
            : `${where}.${k}: not accepted (allowed: ${Object.keys(allowed).join(', ')})`;
    }
    return undefined;
}

/**
 * run_stage 的内联 params → 任务（与 task.json 同形，写进运行目录的快照，求解器跑的就是它）。
 * 比人写的任务文件严：只收 PDS_PARAMS_SCHEMA 里的字段（固定参数不可设）、min_feature_nm 不低于下限；
 * 之后仍过 validatePdsTask 的器件范围与硬上限。返回 task 或第一条违规（一行）。字段合法性的其余部分仍由求解器的 validate_task 把关
 */
export function taskFromPdsParams(params: unknown, limits: LocalStageLimits = PDS_LIMITS): { task: Obj } | { error: string } {
    if (!plainObject(params)) {
        return { error: 'params: expected a JSON object' };
    }
    const top = propsOf(PDS_PARAMS_SCHEMA);
    let bad = unknownKey('params', params, top);
    const task: Obj = {};
    for (const k of ['device', 'cell']) {
        const v = params[k];
        if (!bad && v !== undefined && v !== null && (typeof v !== 'string' || !v)) {
            bad = `params.${k}: expected a non-empty string, got ${JSON.stringify(v)}`;
        }
        if (typeof v === 'string' && v) {
            task[k] = v;
        }
    }
    task.method = 'adjoint';
    task.solver = 'fdfd-adjoint';
    const section = (name: 'adjoint' | 'constraints'): Obj | undefined => {
        const v = params[name];
        if (v === undefined || v === null) {
            return undefined;
        }
        if (!plainObject(v)) {
            bad = bad ?? `params.${name}: expected an object, got ${JSON.stringify(v)}`;
            return undefined;
        }
        bad = bad ?? unknownKey(`params.${name}`, v, propsOf(top[name]));
        return v;
    };
    const adjoint = section('adjoint');
    const constraints = section('constraints');
    if (adjoint) {
        task.adjoint = Object.fromEntries(Object.entries(adjoint).filter(([, v]) => v !== null));
        const outs = adjoint.outputs;
        if (!bad && outs !== undefined && outs !== null) {
            const allowed = propsOf((propsOf(top.adjoint).outputs as Obj).items);
            if (!Array.isArray(outs) || !outs.length) {
                bad = `params.adjoint.outputs: expected a non-empty list, got ${JSON.stringify(outs)}`;
            } else {
                for (let k = 0; !bad && k < outs.length; k++) {
                    const o = outs[k];
                    bad = !plainObject(o) ? `params.adjoint.outputs[${k}]: expected an object with y_um / target, got ${JSON.stringify(o)}`
                        : unknownKey(`params.adjoint.outputs[${k}]`, o, allowed)
                        ?? (!isNum(o.y_um) ? `params.adjoint.outputs[${k}].y_um: expected a number, got ${JSON.stringify(o.y_um)}` : undefined)
                        ?? (o.target !== undefined && o.target !== null && (!isNum(o.target) || o.target < 0) ? `params.adjoint.outputs[${k}].target: expected a number >= 0, got ${JSON.stringify(o.target)}` : undefined);
                }
            }
        }
    }
    if (constraints) {
        const v = constraints.min_feature_nm;
        if (!bad && v !== undefined && v !== null) {
            bad = !isNum(v) ? `params.constraints.min_feature_nm: expected a number, got ${JSON.stringify(v)}`
                : v < limits.minFeatureNmMin ? `params.constraints.min_feature_nm = ${v} is below the limit ${limits.minFeatureNmMin} nm` : undefined;
        }
        const kept = Object.fromEntries(Object.entries({ min_feature_nm: v, band_nm: constraints.band_nm }).filter(([, x]) => x !== undefined && x !== null));
        if (Object.keys(kept).length) {
            task.constraints = kept;
        }
    }
    bad = bad ?? validatePdsTask(task, limits);
    return bad ? { error: bad } : { task };
}

// ---- pds-run.json / iterations.jsonl → stage.json 同形 -------------------------

/** 运行目录里读到的原始文件：文本 + mtime（ms）；缺失为 undefined */
export interface PdsRunFiles {
    record?: { text: string; mtimeMs: number };
    iterations?: { text: string; mtimeMs: number };
    /** 环节目录里已有的产物（path 相对环节目录） */
    artifacts: Array<{ path: string; kind: string; mtimeMs: number; size: number }>;
}

export interface MappedStage {
    /** stage.json 同形（status 是 pending/running/ok/failed）；交给 parseStageJson / parseStageRaw 和阶段一的其余逻辑 */
    raw: StageRaw & { metrics?: Record<string, unknown> };
    /** pds 的 stopped（被取消 / 到墙钟上限，有可用结果）在 stage.json 里没有对应状态：raw.status 记 failed（不当 ok、不放行下游），工具层的状态改报 stopped */
    stopped: boolean;
    resultAvailable: boolean;
    note?: string;
    progress?: { done: number; total: number };
}

/** 求解器给 iterations.jsonl 里时间早于本次启动的行（上一次运行留下的）留的时钟余量，与阶段一 FRESH_SLACK_MS 同值 */
const SLACK_MS = 2000;

const iso = (ms: number): string => new Date(ms).toISOString();
const num = (v: unknown): number | undefined => isNum(v) ? v : undefined;
const finite = (v: number | undefined, f: (x: number) => number): number | undefined => v === undefined || !Number.isFinite(f(v)) ? undefined : f(v);

interface Iteration { iter: number; fom: number; beta?: number; binarization?: number; elapsed_s?: number }

function parseIterations(text: string): Iteration[] {
    const out: Iteration[] = [];
    for (const line of text.split('\n')) {
        if (!line.trim()) {
            continue;
        }
        try {
            const o = JSON.parse(line) as Record<string, unknown>;
            if (isNum(o.iter) && isNum(o.fom)) {
                out.push({ iter: o.iter, fom: o.fom, beta: num(o.beta), binarization: num(o.binarization), elapsed_s: num(o.elapsed_s) });
            }
        } catch {
            // 最后一行可能写了一半
        }
    }
    return out;
}

/** 最后 20% 迭代的 fom 增益：fom[末] − fom[末往前 ceil(0.2·n) 步]；不足 5 次迭代不给（太少看不出趋势） */
export function fomGainLast20pct(iterations: readonly Iteration[]): number | undefined {
    const n = iterations.length;
    return n < 5 ? undefined : iterations[n - 1].fom - iterations[n - 1 - Math.ceil(0.2 * n)].fom;
}

/**
 * pds-run.json（+ iterations.jsonl）→ stage.json 同形的状态与摘要指标（阶段二设计 §4.2）。文件不存在返回 undefined（与没有 stage.json 同样处理）。
 * 摘要里不叫 final_fom：求解器的 final_fom 是 Σ final_t（总透射），不是迭代日志里带分配惩罚的 fom。
 */
export function mapPdsRun(files: PdsRunFiles): MappedStage | undefined {
    if (!files.record) {
        return undefined;
    }
    let rec: Record<string, unknown>;
    try {
        const parsed: unknown = JSON.parse(files.record.text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('top level must be an object');
        }
        rec = parsed as Record<string, unknown>;
    } catch (e) {
        return { raw: { status: 'unreadable', error: `pds-run.json: ${e instanceof Error ? e.message : String(e)}` }, stopped: false, resultAvailable: false };
    }
    const status = typeof rec.status === 'string' ? rec.status : undefined;
    const startedMs = parseUtc(typeof rec.started === 'string' ? rec.started : undefined);
    // 上一次运行留下的 iterations.jsonl（求解器还没来得及重写它）不算这次的
    const iterations = files.iterations && (startedMs === undefined || files.iterations.mtimeMs >= startedMs - SLACK_MS) ? parseIterations(files.iterations.text) : [];
    const last = iterations[iterations.length - 1];

    const planned = num(rec.iterations_planned);
    const done = num(rec.iterations_done) ?? last?.iter ?? 0;
    const finalT = Array.isArray(rec.final_t) && rec.final_t.every(isNum) && rec.final_t.length ? rec.final_t as number[] : undefined;
    const sum = finalT?.reduce((a, b) => a + b, 0);
    const outputs = Array.isArray(rec.outputs) ? rec.outputs as Array<Record<string, unknown>> : [];
    const rawTargets = outputs.map(o => num(o?.target) ?? 1 / outputs.length);
    const targetSum = rawTargets.reduce((a, b) => a + b, 0);
    const splitError = finalT && sum && sum > 0 && targetSum > 0 && rawTargets.length === finalT.length
        ? Math.max(...finalT.map((t, k) => Math.abs(t / sum - rawTargets[k] / targetSum))) : undefined;
    const final = status === 'done' || status === 'stopped';
    const resultAvailable = final && !!finalT;
    const foms = iterations.map(i => i.fom);

    const metrics: Record<string, unknown> = {
        iterations_done: done, iterations_planned: planned, elapsed_s: num(rec.elapsed_s) ?? last?.elapsed_s,
        final_t: finalT, targets: outputs.length ? rawTargets : undefined, split_error: splitError,
        transmission_total: sum, insertion_loss_db: finite(sum, s => -10 * Math.log10(s)),
        norm_violation: typeof rec.norm_violation === 'boolean' ? rec.norm_violation : undefined, max_total: num(rec.max_total),
        binarization_last: last?.binarization, beta_last: last?.beta,
        fom_first: foms[0], fom_best: foms.length ? Math.max(...foms) : undefined, fom_last: last?.fom, fom_gain_last20pct: fomGainLast20pct(iterations),
        result_available: resultAvailable,
    };
    for (const k of Object.keys(metrics)) {
        if (metrics[k] === undefined) {
            delete metrics[k];
        }
    }

    const mtime = Math.max(files.record.mtimeMs, iterations.length && files.iterations ? files.iterations.mtimeMs : 0);
    const stageStatus = status === 'running' ? 'running' : status === 'done' ? 'ok' : status === 'failed' || status === 'stopped' ? 'failed' : (status ?? 'unreadable');
    const errorText = typeof rec.error === 'string' && rec.error ? rec.error : undefined;
    const finishedMs = parseUtc(typeof rec.finished === 'string' ? rec.finished : undefined);
    const notes: string[] = [];
    if (status === 'stopped') {
        notes.push(`stopped after ${done}${planned === undefined ? '' : ` of ${planned}`} iterations; the partial result is ${resultAvailable ? 'available' : 'not available'}`);
    }
    if (rec.norm_violation === true) {
        notes.push('norm_violation: the total transmission exceeded 1.05, the normalisation failed and this is not a valid design point');
    }
    return {
        raw: {
            status: stageStatus,
            started: startedMs === undefined ? undefined : iso(startedMs),
            updated: iso(mtime),
            finished: finishedMs === undefined ? null : iso(finishedMs),
            elapsed_s: num(rec.elapsed_s),
            params: {
                device: rec.device, solver: rec.solver, method: rec.method, iterations_planned: planned, grid: rec.grid,
                wavelength_um: rec.wavelength_um, outputs: rec.outputs, min_feature_nm: rec.min_feature_nm,
            },
            metrics,
            // 任务快照在求解器启动前写的、运行记录是这次的；结构 / 场只在跑完（done / stopped）后才是这次的，且不早于本次启动
            artifacts: files.artifacts.filter(a => a.path === 'task.json' || a.path === 'pds-run.json'
                || (startedMs === undefined || a.mtimeMs >= startedMs - SLACK_MS) && (final || a.path === 'iterations.jsonl'))
                .map(a => ({ path: a.path, kind: a.kind, size: a.size })),
            error: status === 'failed' ? errorText ?? 'the solver reported failed' : status === 'stopped' ? notes[0] : undefined,
        },
        stopped: status === 'stopped',
        resultAvailable,
        note: notes.length ? notes.join('; ') : undefined,
        progress: planned !== undefined ? { done, total: planned } : undefined,
    };
}
