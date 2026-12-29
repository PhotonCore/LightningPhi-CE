/**
 * 环节注册表 scripts/common/flow-stages.json 的读取与「逐环节运行」的判定（mlir-accel-dse-v2 docs/mlir/03-layout.md §11.6）。
 * 纯函数，不依赖 Theia：解析 / 校验、命令渲染、Run 可否点击、「运行到此环节」的依赖顺序。UI 不改注册表 schema，不自行判断 env。
 */
import { ParamsSchema, parseParamsSchema } from './flow-params';
import { PHOTONIC_STAGE } from './stage-ids';
import { StageRead, StageView, StageWait, parseUtc, stageView } from './run-stage';

export const FLOW_STAGES_PATH = 'scripts/common/flow-stages.json';
export const FLOW_STAGES_SCHEMA = 1;

export type FlowDomain = 'digital' | 'photonic' | 'analog';
/** 执行类别（不是执行位置）：取值与含义都在注册表顶层 envs 表里，UI 不写死哪个类别要批准 */
export type FlowEnv = string;

/** 执行类别别名（别名 -> 归一名）：与 DSE 侧 scripts/common/flow_stages.py 的 ENV_ALIASES 同口径，两种写法长期接受 */
const ENV_ALIASES: Readonly<Record<string, string>> = { cluster: 'slurm' };
const canonEnv = (env: string): string => Object.prototype.hasOwnProperty.call(ENV_ALIASES, env) ? ENV_ALIASES[env] : env;

/** 环节写的 env 在 envs 表里对应的键（两边都认别名，同名优先）；没有返回 undefined */
const envKeyOf = (envs: Record<string, EnvClass>, env: string): string | undefined =>
    Object.prototype.hasOwnProperty.call(envs, env) ? env : Object.keys(envs).find(k => canonEnv(k) === canonEnv(env));

/** 注册表顶层 envs 表的一项：这个执行类别的含义 */
export interface EnvClass {
    label: string;
    /** 是否经执行后端 */
    backend: boolean;
    /** 每次启动是否要人批准 */
    approval: boolean;
    imageRole: 'agent' | 'tool';
}

const DOMAINS: FlowDomain[] = ['digital', 'photonic', 'analog'];
const IMAGE_ROLES: EnvClass['imageRole'][] = ['agent', 'tool'];
const ID_RE = /^[a-z][a-z0-9_]*$/;
const KIND_RE = /^[a-z][a-z0-9_]*$/;
const NEEDS = ['required', 'optional'] as const;
const ORIGINS = ['stage', 'user'] as const;

/** 产物种类（登记表顶层 artifacts）：origin=stage 由环节产出，origin=user 由用户 / AI 提供（需求表、设计文件、外部数据） */
export interface ArtifactKind {
    label: string;
    origin: typeof ORIGINS[number];
}

/** 环节要消费的一类数据：required 缺了环节不启动；optional 缺了用 default_desc 写的缺省兜底（必须如实回报）；param = 也可由 run_stage 的该参数直给 */
export interface FlowInput {
    kind: string;
    need: typeof NEEDS[number];
    param?: string;
    defaultDesc?: string;
}

/** 环节产出的一类数据与它在环节目录里的文件 */
export interface FlowOutput {
    kind: string;
    file: string;
}

export interface FlowStage {
    id: string;
    domain: FlowDomain;
    label: string;
    /** 带 {run} 占位的完整命令（含 photonics-tools.sh exec 等包装），在仓库根目录用 bash 执行 */
    command: string;
    /** 硬依赖：这些环节都 ok 才能跑（由 inputs 派生，登记表里的手写值以 DSE 侧校验为准） */
    requires: string[];
    /** 软序：建议先跑的环节（同样由 inputs 派生）；没写 = [] */
    after: string[];
    /** 输入声明（缺省 []）：preflight 与 capabilities 的依据 */
    inputs: FlowInput[];
    /** 输出声明（缺省 []） */
    outputs: FlowOutput[];
    env: FlowEnv;
    /** 该环节每次启动是否要人批准：取自注册表 envs[env].approval（解析时代入，调用方不再自己比 env 值） */
    approval: boolean;
    needsDesign: boolean;
    /** 产物 kind；Results 能画的是 ArtifactKind 那几种，其余只显示文字 */
    produces: string[];
    /** 仅 digital：接通了该环节的架构 */
    archs?: string[];
    /** 注册表写了 `default: false` 的环节缺省不跑（如 power）；没写不出现 */
    default?: boolean;
    /** 可选：典型耗时（秒，取自实测），agent 用来决定等不等、要不要告诉用户；没写不出现 */
    expectedS?: number;
    /** 可选：run_stage 的 params 白名单（规则见 docs/flow-params-schema.md）；没写 = 该环节不接受 params */
    paramsSchema?: ParamsSchema;
}

export type FlowRegistry = { stages: FlowStage[]; artifacts: Record<string, ArtifactKind>; envs: Record<string, EnvClass> } | { error: string };

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string' && x);

/** 解析并校验注册表；任何一项不合格整体不采用（半可信的依赖会让 Run 的可点判定出错） */
export function parseRegistry(text: string): FlowRegistry {
    let doc: unknown;
    try {
        doc = JSON.parse(text);
    } catch (e) {
        return { error: `not valid JSON: ${e instanceof Error ? e.message : String(e)}` };
    }
    const top = doc as { schema?: unknown; stages?: unknown; artifacts?: unknown; envs?: unknown } | null;
    if (!top || typeof top !== 'object' || top.schema !== FLOW_STAGES_SCHEMA) {
        return { error: `schema must be ${FLOW_STAGES_SCHEMA}` };
    }
    if (!Array.isArray(top.stages) || !top.stages.length) {
        return { error: 'stages must be a non-empty array' };
    }
    const artifacts = parseArtifacts(top.artifacts);
    if ('error' in artifacts) {
        return { error: artifacts.error };
    }
    const envs = parseEnvs(top.envs);
    if ('error' in envs) {
        return { error: envs.error };
    }
    const stages: FlowStage[] = [];
    for (const [i, raw] of top.stages.entries()) {
        const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
        const tag = `stages[${i}]${typeof s.id === 'string' ? ` (${s.id})` : ''}`;
        if (typeof s.id !== 'string' || !ID_RE.test(s.id)) {
            return { error: `${tag}: bad id` };
        }
        if (stages.some(x => x.id === s.id)) {
            return { error: `${tag}: duplicate id` };
        }
        if (!DOMAINS.includes(s.domain as FlowDomain)) {
            return { error: `${tag}: bad domain` };
        }
        const env = typeof s.env === 'string' ? envKeyOf(envs.byName, s.env) : undefined;
        if (env === undefined) {
            return { error: `${tag}: bad env (not a class of envs)` };
        }
        if (typeof s.label !== 'string' || !s.label) {
            return { error: `${tag}: bad label` };
        }
        if (typeof s.command !== 'string' || !s.command.includes('{run}')) {
            return { error: `${tag}: command must be a string containing {run}` };
        }
        if (!isStrings(s.requires) || !isStrings(s.produces) || !s.produces.length) {
            return { error: `${tag}: requires / produces must be string arrays (produces non-empty)` };
        }
        if (typeof s.needs_design !== 'boolean') {
            return { error: `${tag}: needs_design must be a boolean` };
        }
        if (s.after !== undefined && !isStrings(s.after)) {
            return { error: `${tag}: after must be a string array` };
        }
        const inputs = parseInputs(s.inputs, artifacts.kinds, tag);
        if ('error' in inputs) {
            return { error: inputs.error };
        }
        const outputs = parseOutputs(s.outputs, artifacts.kinds, tag);
        if ('error' in outputs) {
            return { error: outputs.error };
        }
        if (s.archs !== undefined && !isStrings(s.archs)) {
            return { error: `${tag}: archs must be a string array` };
        }
        if (s.default !== undefined && typeof s.default !== 'boolean') {
            return { error: `${tag}: default must be a boolean` };
        }
        if (s.expected_s !== undefined && (typeof s.expected_s !== 'number' || !Number.isFinite(s.expected_s) || s.expected_s <= 0)) {
            return { error: `${tag}: expected_s must be a positive number (seconds)` };
        }
        let paramsSchema: ParamsSchema | undefined;
        if (s.params_schema !== undefined) {
            const r = parseParamsSchema(s.params_schema);
            if ('error' in r) {
                return { error: `${tag}: params_schema: ${r.error}` };
            }
            paramsSchema = r.schema;
        }
        stages.push({ id: s.id, domain: s.domain as FlowDomain, label: s.label, command: s.command, requires: s.requires, after: s.after ?? [],
            inputs: inputs.inputs, outputs: outputs.outputs, env, approval: envs.byName[env].approval,
            needsDesign: s.needs_design, produces: s.produces, archs: s.archs, ...(s.default === undefined ? {} : { default: s.default }),
            ...(s.expected_s === undefined ? {} : { expectedS: s.expected_s }), ...(paramsSchema ? { paramsSchema } : {}) });
    }
    for (const s of stages) {
        const unknown = s.requires.find(r => !stages.some(x => x.id === r));
        if (unknown) {
            return { error: `${s.id}: requires unknown stage ${unknown}` };
        }
        const unknownAfter = s.after.find(r => !stages.some(x => x.id === r));
        if (unknownAfter) {
            return { error: `${s.id}: after unknown stage ${unknownAfter}` };
        }
    }
    const cyc = stages.find(s => reaches(stages, s.id, s.id));
    return cyc ? { error: `${cyc.id}: requires form a cycle` } : { stages, artifacts: artifacts.byKind, envs: envs.byName };
}

/** 顶层 envs：必须有且每项合格（只校验 UI 用到的字段，键集与字段全集由 DSE 侧校验）；缺了整份注册表不采用，UI 不自备缺省 */
function parseEnvs(raw: unknown): { byName: Record<string, EnvClass> } | { error: string } {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.keys(raw).length) {
        return { error: 'envs must be a non-empty object' };
    }
    const byName: Record<string, EnvClass> = {};
    for (const [name, e] of Object.entries(raw)) {
        const v = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>;
        if (typeof v.label !== 'string' || !v.label || typeof v.backend !== 'boolean' || typeof v.approval !== 'boolean' || !IMAGE_ROLES.includes(v.image_role as EnvClass['imageRole'])) {
            return { error: `envs.${name}: needs label, boolean backend / approval and image_role ${IMAGE_ROLES.join(' | ')}` };
        }
        byName[name] = { label: v.label, backend: v.backend, approval: v.approval, imageRole: v.image_role as EnvClass['imageRole'] };
    }
    return { byName };
}

/** 顶层 artifacts：缺省 = 没有产物种类（旧注册表）；写了就必须每项合格 */
function parseArtifacts(raw: unknown): { byKind: Record<string, ArtifactKind>; kinds: ReadonlySet<string> } | { error: string } {
    const byKind: Record<string, ArtifactKind> = {};
    if (raw === undefined) {
        return { byKind, kinds: new Set() };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { error: 'artifacts must be an object' };
    }
    for (const [kind, a] of Object.entries(raw)) {
        const v = (a && typeof a === 'object' ? a : {}) as Record<string, unknown>;
        if (!KIND_RE.test(kind) || typeof v.label !== 'string' || !v.label || !ORIGINS.includes(v.origin as ArtifactKind['origin'])) {
            return { error: `artifacts.${kind}: needs a label and origin ${ORIGINS.join(' | ')}` };
        }
        byKind[kind] = { label: v.label, origin: v.origin as ArtifactKind['origin'] };
    }
    return { byKind, kinds: new Set(Object.keys(byKind)) };
}

function parseInputs(raw: unknown, kinds: ReadonlySet<string>, tag: string): { inputs: FlowInput[] } | { error: string } {
    if (raw === undefined) {
        return { inputs: [] };
    }
    if (!Array.isArray(raw)) {
        return { error: `${tag}: inputs must be an array` };
    }
    const inputs: FlowInput[] = [];
    for (const r of raw) {
        const i = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
        const w = `${tag}: inputs[${String(i.kind)}]`;
        if (typeof i.kind !== 'string' || !kinds.has(i.kind)) {
            return { error: `${w} is not a kind of artifacts` };
        }
        if (inputs.some(x => x.kind === i.kind)) {
            return { error: `${w} is duplicated` };
        }
        if (!NEEDS.includes(i.need as FlowInput['need'])) {
            return { error: `${w}: need must be ${NEEDS.join(' | ')}` };
        }
        if (i.param !== undefined && (typeof i.param !== 'string' || !i.param)) {
            return { error: `${w}: param must be a non-empty string` };
        }
        if (i.need === 'optional' && (typeof i.default_desc !== 'string' || !i.default_desc.trim())) {
            return { error: `${w}: an optional input needs default_desc` };
        }
        inputs.push({ kind: i.kind, need: i.need as FlowInput['need'], ...(i.param === undefined ? {} : { param: i.param as string }),
            ...(typeof i.default_desc === 'string' ? { defaultDesc: i.default_desc } : {}) });
    }
    return { inputs };
}

function parseOutputs(raw: unknown, kinds: ReadonlySet<string>, tag: string): { outputs: FlowOutput[] } | { error: string } {
    if (raw === undefined) {
        return { outputs: [] };
    }
    if (!Array.isArray(raw)) {
        return { error: `${tag}: outputs must be an array` };
    }
    const outputs: FlowOutput[] = [];
    for (const r of raw) {
        const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
        if (typeof o.kind !== 'string' || !kinds.has(o.kind) || typeof o.file !== 'string' || !o.file) {
            return { error: `${tag}: outputs needs {kind of artifacts, file}` };
        }
        outputs.push({ kind: o.kind, file: o.file });
    }
    return { outputs };
}

/** kind -> 产出它的环节 id（注册表顺序） */
export function producersOf(stages: readonly FlowStage[]): Map<string, string[]> {
    const m = new Map<string, string[]>();
    for (const s of stages) {
        for (const o of s.outputs) {
            const ids = m.get(o.kind) ?? [];
            if (!ids.includes(s.id)) {
                ids.push(s.id);
            }
            m.set(o.kind, ids);
        }
    }
    return m;
}

export interface MissingInput {
    kind: string;
    produced_by: string[];
    hint: string;
}

export interface InputCheck {
    ok: boolean;
    missing: MissingInput[];
    inputs_defaulted: Array<{ kind: string; default_desc: string }>;
}

/**
 * 环节的输入是否满足：与 DSE 侧 scripts/common/flow_stages.py 的 satisfied 同口径（真值表夹具 flow-preflight-truth.json 两边共用，hint 文字也一致），不另写第二份判断。
 * 一个输入算「给到」：kind 在 available 里，或它声明的 param 在 params 里有值（非 undefined / null / 空串）。
 * 必选没给到 → missing（调用方不得启动）；可选没给到 → inputs_defaulted（缺省兜底，必须如实回报）
 */
export function satisfied(stage: FlowStage, available: Iterable<string>, params: Readonly<Record<string, unknown>>, registry: { stages: readonly FlowStage[]; artifacts: Readonly<Record<string, ArtifactKind>> }): InputCheck {
    const have = new Set(available);
    const producers = producersOf(registry.stages);
    const missing: MissingInput[] = [];
    const defaulted: InputCheck['inputs_defaulted'] = [];
    for (const i of stage.inputs) {
        const pv = i.param === undefined ? undefined : params[i.param];
        if (have.has(i.kind) || (pv !== undefined && pv !== null && pv !== '')) {
            continue;
        }
        if (i.need === 'optional') {
            defaulted.push({ kind: i.kind, default_desc: i.defaultDesc ?? '' });
            continue;
        }
        const by = (producers.get(i.kind) ?? []).filter(p => p !== stage.id);
        const art = registry.artifacts[i.kind];
        let how = art?.origin === 'stage' && by.length ? `先跑环节 ${by.join(' / ')}` : '由用户提供';
        if (i.param !== undefined) {
            how += `，或用参数 ${i.param} 直给`;
        }
        missing.push({ kind: i.kind, produced_by: by, hint: `缺 ${i.kind}（${art?.label ?? i.kind}）：${how}` });
    }
    return { ok: !missing.length, missing, inputs_defaulted: defaulted };
}

/** 已 ok 的环节按注册表声明能提供的产物种类（UI 只读展示用；运行时 preflight 以 stage.json 登记的 outputs 为准） */
export function kindsOfStages(stages: readonly FlowStage[], okIds: ReadonlySet<string>): Set<string> {
    return new Set(stages.filter(s => okIds.has(s.id)).flatMap(s => s.outputs.map(o => o.kind)));
}

/** 流程视图的只读依赖：这个环节此刻缺哪些必选输入、哪些可选输入走缺省；没声明 inputs 或自己已 ok 时为 undefined（不展示） */
export function inputGapsOf(stage: FlowStage, views: ReadonlyMap<string, StageView>, registry: { stages: readonly FlowStage[]; artifacts: Readonly<Record<string, ArtifactKind>> }): InputCheck | undefined {
    if (!stage.inputs.length || views.get(stage.id)?.state === 'ready') {
        return undefined;
    }
    const ok = new Set(registry.stages.filter(s => s.id !== stage.id && views.get(s.id)?.state === 'ready').map(s => s.id));
    return satisfied(stage, kindsOfStages(registry.stages, ok), {}, registry);
}

/** from 经 requires 能否（至少一步）走到 to */
function reaches(stages: FlowStage[], from: string, to: string, seen = new Set<string>()): boolean {
    for (const r of stages.find(s => s.id === from)?.requires ?? []) {
        if (r === to) {
            return true;
        }
        if (!seen.has(r)) {
            seen.add(r);
            if (reaches(stages, r, to, seen)) {
                return true;
            }
        }
    }
    return false;
}

/** 运行 id 要进 shell 命令：只放行目录名里安全的字符 */
export const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 命令里的 {run} 渲染为工作区相对路径 out/runs/<id>；容器内该路径可写由 DSE 的 photonics-tools.sh 保证，UI 不换算、不判断 env */
export function commandFor(stage: FlowStage, runId: string): string {
    if (!RUN_ID_RE.test(runId)) {
        throw new Error(`Bad run id: ${runId}`);
    }
    return stage.command.split('{run}').join(`out/runs/${runId}`);
}

/**
 * 新建运行的 id：`<UTC YYYYmmdd-HHMMSS>-<名字>`（与 accel-dse roots.new_run_id 同规则）。名字缺省 stages，
 * 只留小写字母、数字、连字符（其余换成连字符），最长 48；什么都不剩返回 undefined。
 */
export function newRunId(name: string, now: Date): string | undefined {
    const slug = (name.trim() || 'stages').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 48).replace(/-+$/, '');
    if (!slug) {
        return undefined;
    }
    const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    return `${stamp}-${slug}`;
}

/** IDE 启动的环节进程的 key（SimRunService 的 start / stop / isRunning 按它区分） */
export const stageKey = (runId: string, stageId: string): string => `stage:${runId}:${stageId}`;

/**
 * 环节进程失败退出、没写 stage.json 时，日志最后一行若是 `<环节 id>: <说明>`（环节自己打印的面向用户的失败原因，
 * 如 pnr 没有可用后端时的预检提示），返回说明原文；否则 undefined（界面仍显示“exited with code N”）
 */
export function stageFailureLine(log: string, stage: string): string | undefined {
    const last = log.split(/\r?\n/).map(l => l.trim()).filter(Boolean).pop();
    const prefix = `${stage}: `;
    return last?.startsWith(prefix) && last.length > prefix.length ? last.slice(prefix.length) : undefined;
}

/**
 * 环节在 Layout 里能打开的版图：注册表 outputs 里 kind = layout_gds 的文件（相对环节目录），环节 ok 才给。
 * stage.json 带 artifacts 数组时只给其中确实写出来的（pic_layout 的三个 GDS 不一定都在）；没有数组就按注册表声明
 */
export function layoutGdsOf(stage: Pick<FlowStage, 'outputs'>, read: StageRead, state: StageView['state']): string[] {
    if (state !== 'ready') {
        return [];
    }
    const declared = stage.outputs.filter(o => o.kind === 'layout_gds').map(o => o.file);
    const written = read && 'artifacts' in read ? read.artifacts : undefined;
    return written ? declared.filter(f => written.some(a => a.path === f)) : declared;
}

/**
 * 运行里已有的环节（有 stage.json 的子目录名）决定显示哪几组：没有数字环节的运行显示光子和模拟两组，方便从空运行逐环节起。
 * 链路设计运行（有光链路设计环节）三组都显示：它的下一步就是数字链，不要求事先有数字环节的 stage.json
 */
export function visibleStages(stages: FlowStage[], present: string[], arch?: string): FlowStage[] {
    const known = stages.filter(s => present.includes(s.id));
    const domains = new Set<FlowDomain>(known.map(s => s.domain));
    const link = present.includes(PHOTONIC_STAGE);
    if (link || !domains.has('digital')) {
        domains.add('photonic');
        domains.add('analog');
    }
    if (link) {
        domains.add('digital');
    }
    // 已有环节的下游：别的域的环节只要接在运行里已有的环节后面（requires / after）就显示，不把那一域整组带出来
    // （序列发生器是光子域，接在它后面的 pnr 是数字域：不显示就没法从序列发生器的运行里接着跑）
    const follows = (s: FlowStage) => [...s.requires, ...s.after].some(d => present.includes(d));
    return stages.filter(s => (domains.has(s.domain) || follows(s)) && (present.includes(s.id) || !arch || !s.archs || s.archs.includes(arch)));
}

export type RunGate =
    | { kind: 'ready' }
    | { kind: 'running' }
    /** 前置环节没 ok：缺的环节 id */
    | { kind: 'blocked'; missing: string[] }
    /** 这个运行正在逐环节接力，期间不再手动起环节 */
    | { kind: 'busy' }
    | { kind: 'run' };

export function gateOf(stage: FlowStage, views: ReadonlyMap<string, StageView>, busy: boolean): RunGate {
    const state = views.get(stage.id)?.state;
    if (state === 'ready') {
        return { kind: 'ready' };
    }
    if (state === 'probing') {
        return { kind: 'running' };
    }
    const missing = stage.requires.filter(r => views.get(r)?.state !== 'ready');
    if (missing.length) {
        return { kind: 'blocked', missing };
    }
    return busy ? { kind: 'busy' } : { kind: 'run' };
}

export interface ChainPlan {
    /** 依赖顺序（先决条件在前，目标在最后）；已 ok 的不重跑 */
    plan: string[];
    /** 计划里有环节正在跑 */
    running: boolean;
}

/** 「运行到此环节」：目标的传递依赖里还没 ok 的环节按依赖顺序排好，加上目标自己 */
export function planChain(stages: FlowStage[], target: string, views: ReadonlyMap<string, StageView>): ChainPlan {
    const plan: string[] = [];
    const seen = new Set<string>();
    const visit = (id: string): void => {
        if (seen.has(id)) {
            return;
        }
        seen.add(id);
        if (views.get(id)?.state === 'ready') {
            return;
        }
        for (const r of stages.find(s => s.id === id)?.requires ?? []) {
            visit(r);
        }
        plan.push(id);
    };
    visit(target);
    return { plan, running: plan.some(id => views.get(id)?.state === 'probing') };
}

/** 对 IDE 刚启动的环节，stage.json 的时间早于启动时刻（留 2 s 余量：时间戳按秒、两端时钟有校正误差）就是上一次的，不算这次的结果 */
export const FRESH_SLACK_MS = 2000;

export function isFresh(read: StageRead, sinceMs: number): boolean {
    if (!read || 'unreadable' in read) {
        return !!read;
    }
    const t = parseUtc(read.updated) ?? parseUtc(read.started);
    return t === undefined || t >= sinceMs - FRESH_SLACK_MS;
}

/** IDE 已启动的环节：启动时刻（后端时钟，ms）、等待超时、进程异常结束的原因（正常结束为空） */
export interface Expectation extends StageWait {
    failure?: string;
    /** 进程是被 IDE 的 Stop 结束的（failure 此时是 “Stopped from the IDE.”） */
    stopped?: boolean;
}


/**
 * 一个环节的读取与判定。IDE 启动过它（wait）时：上一次留下的 stage.json 不算这次的结果；还没有新的 stage.json 就等，超时 failed；
 * 进程异常结束而 stage.json 没出现、或还停在 running / pending 时按进程结束的原因显示 failed
 * （含被 Stop 结束而 stage.json 仍是 pending 的环节：Stop 的 SIGTERM 让客户端断开 ssh，服务端 scancel 排队中的作业，故按 Stop 记为结束）；stage.json 已是 ok / failed 的以文件为准
 */
export function awaitedView(raw: StageRead, wait: Expectation | undefined, now: number): { read: StageRead; view: StageView } {
    const read = wait && !isFresh(raw, wait.since) ? undefined : raw;
    if (wait?.failure && (!read || ('status' in read && (read.status === 'running' || read.status === 'pending')))) {
        return { read, view: { state: 'failed', reason: 'error', message: wait.failure } };
    }
    return { read, view: stageView(read, now, wait) };
}

/** 等待超时的时刻（到点需要重画一次）；已有新的 stage.json 或进程已结束则没有 */
export function expectationDeadline(raw: StageRead, wait: Expectation): number | undefined {
    return wait.failure || (raw && isFresh(raw, wait.since)) ? undefined : wait.since + wait.timeoutMs;
}
