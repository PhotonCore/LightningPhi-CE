import { runPath } from './run-path';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { RenderedParams, formatParamErrors, paramsSchemaView, quote, renderParams, sortKeys } from '../common/flow-params';
import { ArtifactKind, EnvClass, FlowRegistry, FlowStage, InputCheck, RUN_ID_RE, awaitedView, commandFor, parseRegistry, producersOf, satisfied, stageKey, FLOW_STAGES_PATH } from '../common/flow-stages';
import {
    FLOW_CANCEL_STAGE_ID, FLOW_CAPABILITIES_ID, FLOW_GET_ARTIFACT_ID, FLOW_GET_STAGE_ID, FLOW_RUN_STAGE_ID, FLOW_TOOL_IDS, FlowApprovalDecision, FlowApprovalReason,
    FLOW_DEFAULT_MAX_WAIT_S, FlowApprovalRequest, FlowLastProposal, FlowStageState, FlowToolDefinition, FlowToolId, FlowToolSchemaExtension, approvalPolicyOf, flowToolDefinitions, isDefaultStage
} from '../common/flow-tools';
import { PlanSubmission } from '../common/flow-plan-submit';
import { LocalStageSpec, MappedStage, PDS_TASK_PLACEHOLDER, PDS_TASK_SNAPSHOT, limitsView, mergeStages } from '../common/flow-local-stages';
import { DIGITAL_ACCEL, constraintKeys } from '../common/dse-kinds';
import { StageRead, StageView, parseStageJson, parseStageRaw, parseUtc } from '../common/run-stage';
import { EndStatus } from './flow-process';
import { LocalStageRuntime } from './flow-local-stages';
import { isolationMode } from './tool-backend/mode';
import { localDisplayCommand } from './local-exec';
import { requireSandboxHooks } from './tool-backend/sandbox-hooks';
import { ToolCall } from './tool-backend/types';
import { workspaceMode } from './workspace-mode';

/** FlowProcesses 的子集：生产里就是那个单例（同 key 单实例、进程组 Stop），测试可换桩 */
export interface FlowProcessPort {
    /** env：在进程环境上追加的变量（只有工具层自己设的，调用方给不了） */
    start(key: string, root: string, command: string, logFile: string, what: string, env?: Record<string, string>, tool?: ToolCall): Promise<void>;
    stop(key: string): boolean;
    isRunning(key: string): boolean;
    get(key: string): { started: number; ended?: { at: number; status: EndStatus; message?: string } } | undefined;
}

/**
 * 一次 run_stage 里由可选钩子参与的部分（商业侧提供，基础侧只在固定位置调用，不知道它在做什么）：
 * 钩子专属字段的解析发生在 FlowToolHook.parseRun，解析出来的对象带着本次运行的状态走完 run_stage 的各个阶段。
 */
export interface FlowHookRun {
    /** 环节选定后立即调用：不适用本环节（如本地环节）或钩子没有接好时抛 ToolError */
    check(stage: FlowStage, local: boolean): void;
    /** 环节的 params 通过校验后调用（没有 params 的环节也调用，params 为 undefined）：该环节的参数不能参与时抛 ToolError */
    paramsChecked(stage: FlowStage, params: unknown): void;
    /** 在一切早退之前的纯本地一致性检查：不一致抛 ToolError */
    verify(stage: FlowStage): void;
    /** 并进幂等指纹的字段（同一个提交与不同钩子参数的提交不能互相命中） */
    inputKey(): Record<string, unknown>;
    /** 环节起进程之前：返回追加到子进程环境的变量，和随提案状态返回的字段；抛 ToolError = 不跑（不占预算、不审批） */
    prepare(root: string, stage: FlowStage): Promise<{ env: Record<string, string>; state: Record<string, unknown> }>;
}

/** DI 符号：FlowToolServiceImpl 可选注入（商业侧绑定，公开版没有） */
export const FlowToolHook = Symbol('FlowToolHook');

/** 钩子自己的工具（定义随注册表的环节枚举生成，调用走同一个 FlowToolCore.call） */
export interface FlowExtraTool {
    readonly id: string;
    definition(stageIds: readonly string[]): FlowToolDefinition;
    call(ctx: FlowToolContext, args: Record<string, unknown>, stages: readonly FlowStage[]): Promise<unknown>;
}

/** FlowToolCore 的可选扩展：所有字段都可缺省，缺省 = 基础行为 */
export interface FlowToolHook {
    /** run_stage 参数 schema 的补充字段 */
    readonly schema?: readonly FlowToolSchemaExtension[];
    /** 解析 run_stage 参数里钩子专属的字段；没带这些字段返回 undefined */
    parseRun?(args: Record<string, unknown>): FlowHookRun | undefined;
    readonly tools?: readonly FlowExtraTool[];
    /** 每次调用补进 FlowToolContext 的字段（落盘 / 通知之类，由宿主按调用给） */
    context?(call: { root: string; session: string; turn?: number }): Partial<FlowToolContext>;
}

export type FlowApprover = (request: FlowApprovalRequest) => Promise<FlowApprovalDecision>;

export interface FlowToolContext {
    /** 工作区根（accel-dse 仓库） */
    root: string;
    /** 预算按会话计 */
    session: string;
    approver: FlowApprover;
    /** 提案在人答复之前就作废（超时 / 被撤回）时通知审批对端，让它关掉还开着的审批框；尽力而为 */
    withdraw?: (request: FlowApprovalRequest, reason: string) => Promise<void>;
    /** 计划提交（FLOW_PLAN_SUBMIT_ID）的对话回合号（从 1 起）；缺省按本会话上一次提交的 turn */
    turn?: number;
    /** 计划提交落盘 / 通知：收到本会话含这次在内的全部提交；抛错 = 这次提交不记录 */
    onPlan?: (submissions: readonly PlanSubmission[]) => Promise<void> | void;
    /** 本进程第一次见到这个会话时读回已落盘的提交历史（后端重启后接着累计）；`warning` = 快照坏了、按空历史处理 */
    loadPlan?: () => Promise<{ submissions: PlanSubmission[]; warning?: string }>;
}

export interface FlowToolOptions {
    /** 每会话最多启动多少次环节 */
    maxRuns: number;
    /** 每会话启动的进程累计墙钟（ms；正在跑的按已跑时间计） */
    maxWallMs: number;
    /** 等人批准的最长时间，超时按 rejected */
    approvalTimeoutMs: number;
    /** get_stage 的 wait_s 上限（秒） */
    maxWaitS: number;
    /** get_stage 等待期间重读状态的间隔（ms） */
    pollMs: number;
    now: () => number;
    sleep: (ms: number) => Promise<void>;
}

export const DEFAULT_FLOW_TOOL_OPTIONS: FlowToolOptions = {
    maxRuns: 20, maxWallMs: 6 * 3600_000, approvalTimeoutMs: 30 * 60_000, maxWaitS: FLOW_DEFAULT_MAX_WAIT_S, pollMs: 1000, now: Date.now,
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

/** 预算与审批超时的配置：环境变量（秒 / 次数），没设或不是正数用缺省 */
export function flowToolOptionsFromEnv(env: NodeJS.ProcessEnv): Partial<FlowToolOptions> {
    const num = (v: string | undefined): number | undefined => {
        const n = Number(v);
        return v !== undefined && Number.isFinite(n) && n > 0 ? n : undefined;
    };
    const runs = num(env.LIGHTNINGAGENT_FLOW_MAX_RUNS);
    const wall = num(env.LIGHTNINGAGENT_FLOW_MAX_WALL_SEC);
    const wait = num(env.LIGHTNINGAGENT_FLOW_APPROVAL_TIMEOUT_SEC);
    const maxWait = num(env.LIGHTNINGAGENT_FLOW_MAX_WAIT_SEC);
    return {
        ...(runs === undefined ? {} : { maxRuns: runs }),
        ...(wall === undefined ? {} : { maxWallMs: wall * 1000 }),
        ...(wait === undefined ? {} : { approvalTimeoutMs: wait * 1000 }),
        ...(maxWait === undefined ? {} : { maxWaitS: maxWait }),
    };
}

/** 与 UI 手动运行同一个进程 key（SimRunServiceImpl.start 在 stageKey 前加 sim:）：同一环节不会被 UI 和 agent 同时各起一份 */
export const processKeyOf = (run: string, stage: string): string => `sim:${stageKey(run, stage)}`;

/** 等 stage.json 出现的最长时间，与 UI（RunStageModel.EXPECT_TIMEOUT_MS）一致 */
const EXPECT_TIMEOUT_MS = 60_000;
const SHA_MAX_BYTES = 32 * 1024 * 1024;
const ARTIFACT_LIST_MAX = 200;
const ARTIFACT_DEFAULT_BYTES = 256 * 1024;
const ARTIFACT_MAX_BYTES = 1024 * 1024;
const TASK_MAX_BYTES = 256 * 1024;
const CONFIG_APPROVAL_SHOWN = 4096;
const LOG_TAIL_BYTES = 600;
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,128}$/;
const REL_PATH_RE = /^[A-Za-z0-9._/@+-]+$/;


export class ToolError extends Error {
    constructor(message: string, readonly extra: Record<string, unknown> = {}) {
        super(message);
    }
}

type Internal = 'proposed' | 'waiting_approval' | 'rejected' | 'started' | 'start_failed';

interface Proposal {
    id: number;
    root: string;
    session: string;
    run: string;
    stage: string;
    dedupe: string;
    state: Internal;
    command: string;
    approval?: FlowApprovalReason;
    /** 等审批期间有值：不等人答复，立即以此决定结束等待（cancel_stage 撤回用） */
    endApproval?: (decision: FlowApprovalDecision) => void;
    /** 本地环节（pds）的运行时；注册表环节没有 */
    local?: LocalStageRuntime;
    /** 本地环节：启动前写进环节目录的任务快照（求解器跑的就是它） */
    snapshot?: { rel: string; text: string };
    /** 没给到、用缺省兜底的可选输入（preflight 的结果，随提案状态一起返回，不静默） */
    inputsDefaulted?: InputCheck['inputs_defaulted'];
    /** 注册表环节的 params被接受时：渲染出的命令行片段与 config 文件摘要，随提案状态一起返回 */
    paramsApplied?: { args: string[]; config?: { path: string; sha256: string } };
    /** 钩子随提案状态返回的字段（describe 原样并入） */
    hookState?: Record<string, unknown>;
    /** 启动时追加到子进程环境的变量（由钩子给） */
    env?: Record<string, string>;
    /** 注册表环节的内联 params 原样（sandbox 模式交给 tools.sock，由平台侧再校验一遍） */
    params?: Record<string, unknown>;
    /** 命令里的 --design / --spec / --force：工作区模式改写命令时用 */
    flowArgs: Pick<ToolCall, 'design' | 'spec' | 'force'>;
    /** 被工具层的墙钟上限结束时的原因 */
    abort?: string;
    /** rejected / start_failed 的原因 */
    reason?: string;
    /** 最近一次进入当前状态的时刻（ms），get_stage 的 last_proposal.ts */
    at: number;
    startedAt?: number;
    /** FlowProcesses 记的启动时刻，用来认出「这一次」的进程（同 key 会被后来的覆盖） */
    proc?: number;
    ended?: { at: number; status: EndStatus; message?: string };
}

const sha256 = (data: crypto.BinaryLike): string => crypto.createHash('sha256').update(data).digest('hex');
/** flow.py 起的环节才认 --design / --spec / --force（注册表的 command 是唯一来源，这里只看它调用的是不是 flow.py） */
const takesFlowArgs = (s: FlowStage): boolean => /(^|[\s/])flow\.py(\s|$)/.test(s.command);

export const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const describeValue = (v: unknown): string => Array.isArray(v) ? 'array' : v === null || typeof v === 'object' ? typeof v
    : typeof v === 'number' ? `number ${v}` : `${typeof v} ${JSON.stringify(v)}`;

const objectArgs = (args: unknown): Record<string, unknown> => {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new ToolError('arguments must be a JSON object');
    }
    return args as Record<string, unknown>;
};

export function textArg(a: Record<string, unknown>, name: string, required = true): string | undefined {
    const v = a[name];
    if (v === undefined || v === null) {
        if (required) {
            throw new ToolError(`${name} is required`);
        }
        return undefined;
    }
    if (typeof v !== 'string' || !v) {
        throw new ToolError(`${name} must be a non-empty string`);
    }
    return v;
}

function runArg(a: Record<string, unknown>): string {
    const run = textArg(a, 'run')!;
    if (!RUN_ID_RE.test(run)) {
        throw new ToolError(`bad run id: ${run}`);
    }
    return run;
}

/** 工作区内的相对路径：拒绝绝对路径、.. 、以 - 开头（会被当成命令行选项）和 shell 不安全字符 */
function relPathArg(a: Record<string, unknown>, name: string): string | undefined {
    const v = textArg(a, name, false);
    if (v !== undefined && (!REL_PATH_RE.test(v) || v.startsWith('-') || v.startsWith('/') || v.split('/').some(seg => seg === '..'))) {
        throw new ToolError(`${name} must be a plain path relative to the workspace (no .., no absolute path)`);
    }
    return v;
}

/** 读注册表（单一来源 scripts/common/flow-stages.json，每次调用重读，改一行立即生效） */
export async function readFlowRegistry(root: string): Promise<{ stages: FlowStage[]; artifacts: Record<string, ArtifactKind>; envs: Record<string, EnvClass> }> {
    let text: string;
    if (isolationMode() === 'sandbox') {
        text = requireSandboxHooks().registryText();
    } else {
        try {
            const mode = workspaceMode(root);
            text = await fs.promises.readFile(path.join(mode ? mode.platform ?? '' : root, FLOW_STAGES_PATH), 'utf8');
        } catch (e) {
            throw new ToolError(`no flow registry in this workspace (${FLOW_STAGES_PATH}): ${(e as NodeJS.ErrnoException).code ?? e}`);
        }
    }
    const reg: FlowRegistry = parseRegistry(text);
    if ('error' in reg) {
        throw new ToolError(`flow registry ${FLOW_STAGES_PATH} is invalid: ${reg.error}`);
    }
    return reg;
}

/** 注册表 + 本地描述符（pds 在本仓库，注册表在 accel-dse）：同一份清单；local 只含真正生效的（注册表已有同 id 的以注册表为准） */
export async function loadStages(root: string, locals: readonly LocalStageRuntime[]): Promise<{ stages: FlowStage[]; artifacts: Record<string, ArtifactKind>; envs: Record<string, EnvClass>; local: Map<string, LocalStageRuntime> }> {
    const reg = await readFlowRegistry(root);
    const merged = mergeStages(reg.stages, locals.map(l => l.spec));
    return { stages: merged.stages, artifacts: reg.artifacts, envs: reg.envs, local: new Map(merged.local.map((spec: LocalStageSpec) => [spec.stage.id, locals.find(l => l.spec === spec)!])) };
}

/** 环节产物（路径相对环节目录）的运行目录相对路径，可直接给 get_artifact；路径不合 get_artifact 的规则（绝对、含 ..）时没有 */
function runPathOf(stage: string, artifactPath: unknown): string | undefined {
    if (typeof artifactPath !== 'string' || !artifactPath || artifactPath.includes('\0') || path.isAbsolute(artifactPath) || artifactPath.split(/[\\/]/).some(seg => seg === '..')) {
        return undefined;
    }
    return path.posix.normalize(`${stage}/${artifactPath}`);
}

/** 工作区当前注册表（+ 本地环节）生成的 5 个 lightningagent_flow_* 工具定义：IDE 后端服务与无头 harness 共用这一处 */
export async function loadFlowToolDefinitions(root: string, locals: readonly LocalStageRuntime[], maxWaitS: number, extensions: readonly FlowToolSchemaExtension[] = []): Promise<FlowToolDefinition[]> {
    const { stages, local } = await loadStages(root, locals);
    const paramStages = stages.filter(s => local.has(s.id) ? local.get(s.id)!.spec.paramsSchema : s.paramsSchema).map(s => s.id);
    return flowToolDefinitions(stages, Object.fromEntries([...local].map(([id, l]) => [id, l.spec.note])), maxWaitS, paramStages, extensions);
}

/** relPath 在 base 里的真实路径（跟随符号链接后仍必须在 base 内）；不在或不存在抛 ToolError */
export async function resolveInside(base: string, relPath: string): Promise<string> {
    if (!relPath || relPath.includes('\0') || path.isAbsolute(relPath) || relPath.split(/[\\/]/).some(seg => seg === '..')) {
        throw new ToolError('path must be relative to the run directory and must not contain ..');
    }
    let realBase: string;
    let real: string;
    try {
        realBase = await fs.promises.realpath(base);
        real = await fs.promises.realpath(path.join(base, relPath));
    } catch {
        throw new ToolError(`not found: ${relPath}`);
    }
    if (real !== realBase && !real.startsWith(realBase + path.sep)) {
        throw new ToolError('path escapes the run directory');
    }
    return real;
}

export class FlowToolCore {

    protected readonly options: FlowToolOptions;
    protected readonly proposals: Proposal[] = [];
    protected seq = 0;
    protected readonly stageLocks = new Map<string, Promise<void>>();

    constructor(protected readonly processes: FlowProcessPort, options: Partial<FlowToolOptions> = {}, protected readonly locals: readonly LocalStageRuntime[] = [], protected readonly hook?: FlowToolHook) {
        this.options = { ...DEFAULT_FLOW_TOOL_OPTIONS, ...options };
    }

    /** 生成工具定义时要写进 get_stage 说明的 wait_s 上限 */
    get maxWaitS(): number {
        return this.options.maxWaitS;
    }

    /** run_stage 参数 schema 的补充字段（钩子给；基础行为为空） */
    get schemaExtensions(): readonly FlowToolSchemaExtension[] {
        return this.hook?.schema ?? [];
    }

    /** 钩子自己的工具定义（环节枚举取自同一份注册表，含本地环节） */
    async extraDefinitions(root: string): Promise<FlowToolDefinition[]> {
        if (!this.hook?.tools?.length) {
            return [];
        }
        const { stages } = await loadStages(root, this.locals);
        return this.hook.tools.map(t => t.definition(stages.map(s => s.id)) as FlowToolDefinition);
    }

    /** 这个工具 id 是不是本核心处理的（5 个 flow 工具与钩子的工具） */
    handles(tool: string): boolean {
        return (FLOW_TOOL_IDS as readonly string[]).includes(tool) || !!this.hook?.tools?.some(t => t.id === tool);
    }

    /** 宿主每次调用补进上下文的字段（钩子给） */
    hostContext(call: { root: string; session: string; turn?: number }): Partial<FlowToolContext> {
        return this.hook?.context?.(call) ?? {};
    }

    async call(ctx: FlowToolContext, tool: FlowToolId, args: unknown): Promise<unknown> {
        try {
            const a = objectArgs(args);
            switch (tool) {
                case FLOW_CAPABILITIES_ID: return await this.capabilities(ctx, a);
                case FLOW_RUN_STAGE_ID: return await this.runStage(ctx, a);
                case FLOW_GET_STAGE_ID: return await this.getStage(ctx, a);
                case FLOW_CANCEL_STAGE_ID: return await this.cancelStage(ctx, a);
                case FLOW_GET_ARTIFACT_ID: return await this.getArtifact(ctx, a);
                default: {
                    const extra = this.hook?.tools?.find(t => t.id === tool);
                    if (!extra) {
                        throw new ToolError(`unknown tool ${String(tool)}`);
                    }
                    return await extra.call(ctx, a, (await loadStages(ctx.root, this.locals)).stages);
                }
            }
        } catch (e) {
            if (e instanceof ToolError) {
                return { error: e.message, ...e.extra };
            }
            throw e;
        }
    }

    // ---- capabilities ------------------------------------------------------

    protected async capabilities(ctx: FlowToolContext, a: Record<string, unknown>): Promise<unknown> {
        const arch = textArg(a, 'arch', false);
        const { stages, artifacts, local } = await loadStages(ctx.root, this.locals);
        const producers = producersOf(stages);
        this.settle(ctx.session);
        const used = this.usage(ctx.session);
        return {
            arch,
            artifacts,
            stages: await Promise.all(stages.map(async s => ({
                id: s.id, domain: s.domain, label: s.label, env: s.env, requires: s.requires, after: s.after, needs_design: s.needsDesign, produces: s.produces,
                inputs: s.inputs.map(i => ({ kind: i.kind, need: i.need, produced_by: (producers.get(i.kind) ?? []).filter(p => p !== s.id),
                    ...i.param === undefined ? {} : { param: i.param }, ...i.defaultDesc === undefined ? {} : { default_desc: i.defaultDesc } })),
                outputs: s.outputs,
                archs: s.archs, default: isDefaultStage(s), approval: approvalPolicyOf(s), ...s.expectedS === undefined ? {} : { expected_s: s.expectedS },
                arch_connected: arch === undefined ? undefined : !s.archs || s.archs.includes(arch),
                ...s.paramsSchema && !local.has(s.id) ? { params_schema: paramsSchemaView(s.paramsSchema) } : {},
                ...local.has(s.id) ? await this.localCapabilities(local.get(s.id)!) : {},
            }))),
            budget: { max_runs: this.options.maxRuns, used_runs: used.runs, max_wall_s: this.options.maxWallMs / 1000, used_wall_s: Math.round(used.wallMs / 1000) },
            note: 'approval=always: a human must approve every submission (its env class requires approval); on_force_rerun: automatic, but force over a stage that is already ok needs approval. '
                + 'expected_s (when present) is the typical duration in seconds; a stage without it has no timing data. '
                + 'inputs / outputs: what each stage consumes and produces, by artifact kind (artifacts says what a kind is and whether the user or a stage provides it). '
                + 'A required input must exist before the stage starts, otherwise run_stage refuses it (code missing_input, missing[] names the kind and produced_by); '
                + 'an input with param can also be given directly through that run_stage param; an optional input that is absent is replaced by its default_desc and reported as inputs_defaulted. '
                + 'The order of stages is yours to plan from these inputs.',
        };
    }

    /** 本地环节多带的：来源、说明、硬上限、求解器 describe 的原样输出（器件范围以它为准，不在这里重述） */
    protected async localCapabilities(l: LocalStageRuntime): Promise<Record<string, unknown>> {
        const lim = l.spec.limits;
        const missing = l.unavailable();
        return {
            source: 'local', note: l.spec.note,
            limits: limitsView(lim),
            ...l.spec.paramsSchema ? { params_schema: l.spec.paramsSchema } : {},
            available: !missing, ...missing ? { unavailable_reason: missing } : {},
            solver: await l.describe(),
        };
    }

    /** design 指向的任务文件：工作区内的真实路径、大小有上限、必须是 JSON；返回原文（快照与校验用同一份） */
    protected async readTask(root: string, rel: string): Promise<{ text: string; task: unknown }> {
        const file = await resolveInside(root, rel);
        const st = await fs.promises.stat(file);
        if (!st.isFile() || st.size > TASK_MAX_BYTES) {
            throw new ToolError(`design ${rel} must be a task file of at most ${TASK_MAX_BYTES} bytes`);
        }
        const text = await fs.promises.readFile(file, 'utf8');
        try {
            return { text, task: JSON.parse(text) };
        } catch (e) {
            throw new ToolError(`design ${rel} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
        }
    }

    // ---- run_stage ---------------------------------------------------------

    /** 同 key 的互斥：按到达顺序排队，返回释放函数（Map 里只留最后一个尾巴，空闲后清掉） */
    protected async lockStage(key: string): Promise<() => void> {
        const prev = this.stageLocks.get(key) ?? Promise.resolve();
        let release!: () => void;
        const tail = new Promise<void>(resolve => {
            release = resolve;
        });
        const mine = prev.then(() => tail);
        this.stageLocks.set(key, mine);
        await prev;
        return () => {
            release();
            if (this.stageLocks.get(key) === mine) {
                this.stageLocks.delete(key);
            }
        };
    }

    protected async runStage(ctx: FlowToolContext, a: Record<string, unknown>): Promise<unknown> {
        const { stages, artifacts, local: locals } = await loadStages(ctx.root, this.locals);
        const run = runArg(a);
        const stageId = textArg(a, 'stage')!;
        const stage = stages.find(s => s.id === stageId);
        if (!stage) {
            throw new ToolError(`unknown stage ${stageId}`, { stages: stages.map(s => s.id) });
        }
        const idemKey = textArg(a, 'idempotency_key')!;
        if (!IDEMPOTENCY_KEY_RE.test(idemKey)) {
            throw new ToolError('idempotency_key must be 1-128 printable characters without spaces');
        }
        if (a.force !== undefined && typeof a.force !== 'boolean') {
            throw new ToolError('force must be a boolean');
        }
        const force = a.force === true;
        const design = relPathArg(a, 'design');
        const spec = relPathArg(a, 'spec');
        const params = a.params === null ? undefined : a.params;
        const hookRun = this.hook?.parseRun?.(a);
        const local = locals.get(stage.id);
        hookRun?.check(stage, !!local);
        let snapshot: Proposal['snapshot'];
        let rendered: RenderedParams | undefined;
        if (params !== undefined && !local?.spec.paramsSchema && !stage.paramsSchema) {
            const takers = [...stages.filter(s => s.paramsSchema && !locals.has(s.id)).map(s => s.id), ...[...locals].filter(([, l]) => l.spec.paramsSchema).map(([id]) => id)];
            throw new ToolError(`stage ${stage.id} takes no params${takers.length ? ` (stages with params: ${takers.join(', ')})` : ''}`);
        }
        if (local) {
            // 本地环节（pds）：任务来自 design（任务文件）或 params（内联）之一。范围和硬上限在这里查，越限直接 error：不起进程、不审批、不占预算
            if (spec) {
                throw new ToolError(`stage ${stage.id} does not take spec; the task goes in params or in a task file given as design`);
            }
            if (design && params !== undefined) {
                throw new ToolError(`stage ${stage.id}: give either design (a task file) or params (the task inline), not both`);
            }
            if (!design && params === undefined) {
                throw new ToolError(`design or params is required for stage ${stage.id}: a task file relative to the workspace (e.g. pic/devices/<device>/task.json), or the task inline as params`);
            }
            const missing = local.unavailable();
            if (missing) {
                throw new ToolError(`stage ${stage.id} is not available here: ${missing}`);
            }
            const snapshotRel = `out/runs/${run}/${stage.id}/${PDS_TASK_SNAPSHOT}`;
            const fromParams = params !== undefined ? local.taskFromParams(params) : undefined;
            if (fromParams && 'error' in fromParams) {
                throw new ToolError(`params rejected: ${fromParams.error}`, { limits: limitsView(local.spec.limits) });
            }
            const { text, task } = fromParams ? { task: fromParams.task, text: `${JSON.stringify(sortKeys(fromParams.task), null, 2)}\n` } : await this.readTask(ctx.root, design!);
            // params 的任务已在 taskFromParams 里过了同一套 validateTask，不重复
            const why = fromParams ? undefined : local.validateTask(task);
            if (why) {
                throw new ToolError(`task rejected: ${why}`, { limits: limitsView(local.spec.limits) });
            }
            snapshot = { rel: snapshotRel, text };
        } else {
            if (design || spec) {
                if (!takesFlowArgs(stage)) {
                    throw new ToolError(`stage ${stage.id} does not take design / spec (its command is not scripts/flow.py)`);
                }
                if (design) {
                    await this.checkDesign(ctx.root, run, stage, design);
                }
                if (spec) {
                    await this.checkSpec(ctx.root, spec);
                }
            }
            if (params !== undefined || stage.paramsSchema?.required.length) {
                // 注册表环节的 params：白名单、类型、范围、互斥在提案前查；越限直接 error，不起进程、不审批、不占预算。
                // 有必填参数的环节即使没给 params 也要查：不然环节带着缺 flag 的命令起进程，白占一次预算再以 argparse 退出码 2 失败
                const r = renderParams(stage.paramsSchema!, params ?? {}, { run, stage: stage.id, design, spec });
                if ('errors' in r) {
                    throw new ToolError(`params rejected: ${formatParamErrors(r.errors)}`, { limits: paramsSchemaView(stage.paramsSchema!) });
                }
                hookRun?.paramsChecked(stage, params);
                if (r.args.length) {
                    rendered = r;
                    if (r.config) {
                        snapshot = { rel: r.config.rel, text: r.config.text };
                    }
                }
            }
        }

        hookRun?.verify(stage);

        const paramsText = rendered ? JSON.stringify({ args: rendered.args, config: rendered.config?.text ?? null }) : local && snapshot && params !== undefined ? snapshot.text : undefined;
        const inputSha = await this.inputSha(ctx.root, run, stage, { design, spec, force, ...hookRun?.inputKey() }, paramsText);
        // 同 (工作区, run, 环节) 的提案串行：取钩子的输入哈希（可能起子进程）与读状态都是 await，不串行的话两个并发调用会各自越过「已在等审批 / 已在跑」的早退检查，双提案
        const release = await this.lockStage([ctx.root, run, stage.id].join('\0'));
        try {
            const dedupe = [ctx.root, run, stage.id, idemKey, inputSha].join('\0');
            const seen = this.proposals.find(p => p.dedupe === dedupe);
            if (seen) {
                return { ...await this.describe(seen), deduplicated: true };
            }

            const key = processKeyOf(run, stage.id);
            this.settle();
            const waiting = this.proposals.find(p => p.root === ctx.root && p.run === run && p.stage === stage.id && p.state === 'waiting_approval');
            if (waiting) {
                return { ...await this.describe(waiting), note: 'another proposal for this stage is already waiting for approval' };
            }
            if (this.processes.isRunning(key)) {
                // 本会话起的进程已写出最终 ok 的 stage.json 但还没退出：get_stage 已说 done，这里同口径，不能说 running
                this.settle();
                const mine = this.latest(ctx.root, run, stage.id);
                if (!force && mine?.state === 'started' && mine.proc !== undefined && mine.proc === this.processes.get(key)?.started
                    && (await this.snapshot(ctx.root, run, stage.id, mine, local)).state === 'done') {
                    return { run, stage: stage.id, state: 'done' satisfies FlowStageState, note: 'the stage is already ok, nothing started (its process is still exiting); pass force=true (needs approval) to re-run it' };
                }
                return { run, stage: stage.id, state: 'running' satisfies FlowStageState, note: 'this stage is already running (started from the IDE or an earlier proposal)' };
            }

            const current = await this.readStage(ctx.root, run, stage.id, local);
            const isOk = this.isOk(current.read);
            if (isOk && !force) {
                return { run, stage: stage.id, state: 'done' satisfies FlowStageState, note: 'the stage is already ok, nothing started; pass force=true (needs approval) to re-run it' };
            }
            // preflight（与 DSE 侧同一口径，缺必选输入：不起进程、不审批、不占预算）；没声明 inputs 的环节（旧注册表、本地环节）跳过，仍只看 requires
            const inputs = await this.preflight(ctx.root, run, stage, { stages, artifacts }, { ...isRecord(params) ? params : {}, ...design ? { design } : {}, ...spec ? { spec } : {} });
            if (!inputs.ok) {
                return { run, stage: stage.id, state: 'not_started' satisfies FlowStageState, code: 'missing_input',
                    error: `missing_input: ${stage.id} cannot start, ${inputs.missing.map(m => m.hint).join('; ')}`,
                    missing: inputs.missing.map(m => ({ kind: m.kind, produced_by: m.produced_by, hint: m.hint })) };
            }
            const reqs = await Promise.all(stage.requires.map(async r => ({ id: r, ok: this.isOk((await this.readStage(ctx.root, run, r, locals.get(r))).read) })));
            const missing = reqs.filter(r => !r.ok).map(r => r.id);
            if (missing.length) {
                return { run, stage: stage.id, state: 'not_started' satisfies FlowStageState, error: `blocked: ${stage.id} requires ${missing.join(', ')} to be ok first`, missing };
            }

            // 钩子：跑环节之前由钩子给环境变量与随提案返回的字段；它抛 ToolError 就不跑（不占预算、不审批）
            let hookState: Proposal['hookState'];
            let env: Proposal['env'];
            if (hookRun) {
                ({ env, state: hookState } = await hookRun.prepare(ctx.root, stage));
                if (!Object.keys(env).length) {
                    env = undefined;
                }
                if (!Object.keys(hookState).length) {
                    hookState = undefined;
                }
            }

            const command = local && snapshot ? this.localCommand(stage, run, local, snapshot.rel) : [commandFor(stage, run), ...takesFlowArgs(stage) ? [
                ...design ? [`--design ${quote(design)}`] : [], ...spec ? [`--spec ${quote(spec)}`] : [], ...force ? ['--force'] : []] : [], ...rendered?.args ?? []].join(' ');
            const p: Proposal = { id: ++this.seq, root: ctx.root, session: ctx.session, run, stage: stage.id, dedupe, state: 'proposed', command, local, snapshot, hookState, env, at: this.options.now(), flowArgs: { design, spec, force },
                ...inputs.inputs_defaulted.length ? { inputsDefaulted: inputs.inputs_defaulted } : {} };
            if (isRecord(params)) {
                p.params = params;
            }
            if (rendered) {
                p.paramsApplied = { args: rendered.args, ...rendered.config ? { config: { path: rendered.config.rel, sha256: sha256(rendered.config.text) } } : {} };
            }
            this.proposals.push(p);

            if (this.overBudget(ctx.session)) {
                this.reject(p, 'budget_exhausted: this session used up its stage runs or wall-clock budget');
                return this.describe(p);
            }
            // 成本类别取自注册表 env，不由调用方声明；force 覆盖已 ok 的结果也要人批
            const approval: FlowApprovalReason | undefined = stage.approval ? 'slurm' : isOk && force ? 'force' : undefined;
            if (!approval) {
                await this.launch(p, stage);
                return this.describe(p);
            }
            p.approval = approval;
            p.state = 'waiting_approval';
            p.at = this.options.now();
            void this.awaitApproval(ctx, p, stage, {
                run, stage: stage.id, label: stage.label, env: stage.env, reason: approval, command: localDisplayCommand(ctx.root, command, stage.id),
                ...rendered?.config ? { config: this.configForApproval(rendered.config) } : {},
            });
            return this.describe(p);
        } finally {
            release();
        }
    }

    /**
     * flow.py 的两条设计点规则提前到提案之前查（它们在 flow.py 里要等进程起来才 sys.exit，白占一次预算）：
     * ① 一个运行目录只属于一个设计点，design 不能与 run.json 记的不同；② design="dse" 要先有 dse/selected.json（dse 环节自己会产出，不查）
     */
    protected async checkDesign(root: string, run: string, stage: FlowStage, design: string): Promise<void> {
        const selectedRel = path.posix.join('out', 'runs', run, 'dse', 'selected.json');
        // "<运行id>/dse" 只有工作区模式的 stage_run.py 认；这里跑的是 out/runs 下的 flow.py，它会把它当文件路径，进程起来才 FileNotFoundError
        if (design !== 'dse' && /(^|\/)dse$/.test(design)) {
            throw new ToolError(`design ${design} is not a design point file: "<run id>/dse" is accepted only by the workspace-mode stage_run, not by this IDE (flow.py on out/runs); give the file out/runs/<run id>/dse/selected.json, or design="dse" for the point selected by the dse stage of this run`);
        }
        if (design === 'dse' && stage.id !== 'dse' && !fs.existsSync(path.join(root, selectedRel))) {
            throw new ToolError(`design="dse" needs the design point selected by the dse stage of this run (${selectedRel}), which does not exist yet; run the dse stage of ${run} first`);
        }
        let recorded: unknown;
        try {
            recorded = (JSON.parse(await fs.promises.readFile(runPath(root, run, 'run.json'), 'utf8')) as { design?: unknown }).design;
        } catch {
            return;
        }
        if (typeof recorded !== 'string' || !recorded) {
            return;
        }
        const real = async (rel: string): Promise<string> => {
            const abs = path.resolve(root, rel);
            return fs.promises.realpath(abs).catch(() => abs);
        };
        // 记下的 "dse" = 只跑过 dse、还没解析选定的设计点（flow.py 里它与显式文件不等价，与 design="dse" 一致）
        const same = design === 'dse' ? recorded === 'dse' || await real(recorded) === await real(selectedRel)
            : recorded !== 'dse' && await real(recorded) === await real(design);
        if (!same) {
            throw new ToolError(`design ${design} conflicts with the design point recorded in out/runs/${run}/run.json (${recorded}): a run directory belongs to one design point; use a new run id for another design point`,
                { recorded_design: recorded });
        }
    }

    /**
     * 规格里的数值约束写成非数（"fast"）时，dse 进程起来后才以 TypeError 失败，白占一次预算（CR-3）。
     * 只查值的类型；文件缺失 / 不是 JSON / 键不认识不挡，以 flow.py 与 targets.py 为准。
     */
    protected async checkSpec(root: string, spec: string): Promise<void> {
        let parsed: unknown;
        try {
            parsed = JSON.parse(await fs.promises.readFile(path.join(root, spec), 'utf8'));
        } catch {
            return;
        }
        const section = (name: string): Record<string, unknown> | undefined => {
            const v = isRecord(parsed) ? parsed[name] : undefined;
            return isRecord(v) ? v : undefined;
        };
        const problems: string[] = [];
        for (const [name, keys] of [['constraints', constraintKeys(DIGITAL_ACCEL)], ['platform', ['ddr_capacity_mib']]] as const) {
            const values = section(name);
            for (const key of keys) {
                const v = values?.[key];
                if (v !== undefined && v !== null && !(typeof v === 'number' && Number.isFinite(v))) {
                    problems.push(`${name}.${key} must be a number or null, got ${describeValue(v)}`);
                }
            }
        }
        if (problems.length) {
            throw new ToolError(`spec ${spec} rejected: ${problems.join('; ')}; fix the spec file (the user hands specs off, you do not edit them) and propose again`);
        }
    }

    /** 本地环节的命令：{run} 渲染后，求解器的 python / 脚本和任务快照路径按占位符填入（都加引号） */
    protected localCommand(stage: FlowStage, run: string, local: LocalStageRuntime, snapshotRel: string): string {
        let cmd = commandFor(stage, run);
        for (const [key, value] of [...Object.entries(local.placeholders()), [PDS_TASK_PLACEHOLDER, snapshotRel]]) {
            cmd = cmd.split(key).join(quote(value));
        }
        return cmd;
    }

    /** (run, stage, 输入) 的指纹：design / spec 文件内容、dse 选定的设计点、force、环节命令 */
    protected async inputSha(root: string, run: string, stage: FlowStage, input: { design?: string; spec?: string; force: boolean; [hookKey: string]: unknown }, paramsText?: string): Promise<string> {
        const fileSha = async (rel: string | undefined): Promise<string | null> => {
            try {
                return rel ? sha256(await fs.promises.readFile(path.join(root, rel))) : null;
            } catch {
                return null;
            }
        };
        return sha256(JSON.stringify({
            command: stage.command, ...input,
            designSha: await fileSha(input.design === 'dse' ? path.join('out', 'runs', run, 'dse', 'selected.json') : input.design),
            specSha: await fileSha(input.spec),
            ...paramsText === undefined ? {} : { paramsSha: sha256(paramsText) },
        }));
    }

    /** 审批框里给人核对的 config：完整内容的 sha256 加内容（过长截断并标注，sha 始终是全文的） */
    protected configForApproval(config: NonNullable<RenderedParams['config']>): NonNullable<FlowApprovalRequest['config']> {
        const shown = config.text.length > CONFIG_APPROVAL_SHOWN;
        return { path: config.rel, sha256: sha256(config.text), content: shown ? config.text.slice(0, CONFIG_APPROVAL_SHOWN) : config.text, ...shown ? { truncated: true } : {} };
    }

    protected async awaitApproval(ctx: FlowToolContext, p: Proposal, stage: FlowStage, request: FlowApprovalRequest): Promise<void> {
        let decision: FlowApprovalDecision;
        let timer: NodeJS.Timeout | undefined;
        let answered = false;
        try {
            const early = new Promise<FlowApprovalDecision>(resolve => {
                timer = setTimeout(() => resolve({ approved: false, reason: 'approval_timeout: nobody approved in time' }), this.options.approvalTimeoutMs);
                timer.unref?.();
                p.endApproval = resolve;
            });
            const asked = ctx.approver(request).then(d => {
                answered = true;
                return d;
            });
            decision = await Promise.race([asked, early]);
        } catch (e) {
            answered = true;
            decision = { approved: false, reason: `approval_unavailable: ${e instanceof Error ? e.message : String(e)}` };
        } finally {
            clearTimeout(timer);
            p.endApproval = undefined;
        }
        if (!answered) {
            ctx.withdraw?.(request, decision.reason || 'withdrawn').catch(() => undefined);
        }
        if (p.state !== 'waiting_approval') {
            return;
        }
        if (!decision.approved) {
            this.reject(p, decision.reason || 'rejected by the user');
            return;
        }
        await this.launch(p, stage);
    }

    protected reject(p: Proposal, reason: string): void {
        p.state = 'rejected';
        p.reason = reason;
        p.at = this.options.now();
    }

    /** 过了闸（自动或人批准）才到这里：再看一次预算与同 key 的进程，然后拉起 */
    protected async launch(p: Proposal, stage: FlowStage): Promise<void> {
        const key = processKeyOf(p.run, p.stage);
        this.settle();
        if (this.overBudget(p.session)) {
            this.reject(p, 'budget_exhausted: this session used up its stage runs or wall-clock budget');
            return;
        }
        try {
            if (p.snapshot) {
                const file = path.join(p.root, p.snapshot.rel);
                await fs.promises.mkdir(path.dirname(file), { recursive: true });
                await fs.promises.writeFile(file, p.snapshot.text);
            }
            await this.processes.start(key, p.root, p.command, runPath(p.root, `.ide-stage-${p.run}-${p.stage}.log`), `Stage ${stage.id} of ${p.run}`, p.env, { name: stage.id, run: p.run, ...p.params ? { params: p.params } : {}, ...p.flowArgs });
        } catch (e) {
            p.state = 'start_failed';
            p.reason = e instanceof Error ? e.message : String(e);
            p.at = this.options.now();
            return;
        }
        p.state = 'started';
        p.startedAt = this.options.now();
        p.proc = this.processes.get(key)?.started;
        if (p.local) {
            this.armWallLimit(p, p.local);
        }
    }

    /**
     * 本地环节的墙钟硬上限：到点（环节自己的上限，或会话墙钟预算剩下的，取小）给进程组发 SIGTERM；
     * pds 求解器收到后做完当前一步、写最终结构并记 stopped，部分结果可读。其余环节（容器 / slurm）不在这里管
     */
    protected armWallLimit(p: Proposal, local: LocalStageRuntime): void {
        const capMs = local.spec.limits.wallSMax * 1000;
        const remainingMs = this.options.maxWallMs - this.usage(p.session).wallMs;
        const budgetBound = remainingMs < capMs;
        const timer = setTimeout(() => {
            const key = processKeyOf(p.run, p.stage);
            if (this.processes.isRunning(key) && this.processes.get(key)?.started === p.proc) {
                p.abort = budgetBound ? 'the session wall-clock budget ran out' : `the wall-clock limit of ${local.spec.limits.wallSMax} s per run was reached`;
                this.processes.stop(key);
            }
        }, Math.max(1, Math.min(capMs, remainingMs)));
        timer.unref?.();
    }

    // ---- 预算 --------------------------------------------------------------

    /** 把已结束进程的结束情况记进 proposal（同 key 的进程会被后来的覆盖，所以每次启动前都要先记） */
    protected settle(session?: string): void {
        for (const p of this.proposals) {
            if (p.state !== 'started' || p.ended || (session !== undefined && p.session !== session)) {
                continue;
            }
            const info = this.processes.get(processKeyOf(p.run, p.stage));
            if (info?.ended && info.started === p.proc) {
                p.ended = info.ended;
            }
        }
    }

    protected usage(session: string): { runs: number; wallMs: number } {
        const started = this.proposals.filter(p => p.session === session && p.startedAt !== undefined);
        const now = this.options.now();
        return { runs: started.length, wallMs: started.reduce((sum, p) => sum + Math.max(0, (p.ended?.at ?? now) - p.startedAt!), 0) };
    }

    protected overBudget(session: string): boolean {
        const u = this.usage(session);
        return u.runs >= this.options.maxRuns || u.wallMs >= this.options.maxWallMs;
    }

    // ---- 状态 --------------------------------------------------------------

    protected stageFile(root: string, run: string, stage: string): string {
        return runPath(root, run, stage, 'stage.json');
    }

    protected async readStage(root: string, run: string, stage: string, local?: LocalStageRuntime): Promise<{ read: StageRead; raw?: ReturnType<typeof parseStageRaw>; mapped?: MappedStage }> {
        if (local) {
            // 本地环节没有 stage.json：运行记录映射成同形的内容，其余判定（新鲜度、等待、超时、依赖）与注册表环节同一套
            const mapped = await local.readStage(path.dirname(this.stageFile(root, run, stage)));
            if (!mapped) {
                return { read: undefined };
            }
            const text = JSON.stringify(mapped.raw);
            return { read: parseStageJson(text), raw: parseStageRaw(text), mapped };
        }
        try {
            const text = await fs.promises.readFile(this.stageFile(root, run, stage), 'utf8');
            return { read: parseStageJson(text), raw: parseStageRaw(text) };
        } catch {
            return { read: undefined };
        }
    }

    /** 同一运行里已有的产物种类：status=ok 且 stage.json 登记了 outputs 的环节（旧夹具没有 outputs，不算；同 DSE 侧 runlog.upstream_outputs） */
    protected async availableKinds(root: string, run: string, stages: readonly FlowStage[], exclude: string): Promise<Set<string>> {
        const kinds = new Set<string>();
        await Promise.all(stages.filter(s => s.id !== exclude && s.outputs.length).map(async s => {
            const { read, raw } = await this.readStage(root, run, s.id);
            const outs = (raw as { outputs?: unknown } | undefined)?.outputs;
            if (this.isOk(read) && Array.isArray(outs)) {
                for (const o of outs) {
                    if (isRecord(o) && typeof o.kind === 'string') {
                        kinds.add(o.kind);
                    }
                }
            }
        }));
        return kinds;
    }

    protected async preflight(root: string, run: string, stage: FlowStage, reg: { stages: readonly FlowStage[]; artifacts: Readonly<Record<string, ArtifactKind>> }, given: Record<string, unknown>): Promise<InputCheck> {
        if (!stage.inputs.length) {
            return { ok: true, missing: [], inputs_defaulted: [] };
        }
        return satisfied(stage, await this.availableKinds(root, run, reg.stages, stage.id), given, reg);
    }

    protected isOk(read: StageRead): boolean {
        return !!read && 'status' in read && read.status === 'ok';
    }

    protected latest(root: string, run: string, stage: string, session?: string): Proposal | undefined {
        return [...this.proposals].reverse().find(p => p.root === root && p.run === run && p.stage === stage && (session === undefined || p.session === session));
    }

    /** get_stage 的 last_proposal：本会话最近一次还没起进程的提案（起了进程的结局就是环节本身的状态） */
    protected lastProposal(p: Proposal): FlowLastProposal {
        return {
            state: p.state as FlowLastProposal['state'], ...p.reason ? { reason: p.reason } : {}, ts: new Date(p.at).toISOString(),
            ...p.state === 'waiting_approval' ? { approval: p.approval, note: 'a human must approve this in the IDE; there is no way to approve it from here. Poll lightningagent_flow_get_stage (last_proposal.state).' } : {},
        };
    }

    /** 一个提交现在的样子：审批闸里的状态直接给；已启动的看进程和 stage.json */
    protected async describe(p: Proposal): Promise<Record<string, unknown>> {
        const base = { run: p.run, stage: p.stage, ...p.paramsApplied ? { params_applied: p.paramsApplied } : {}, ...p.hookState,
            ...p.inputsDefaulted?.length ? { inputs_defaulted: p.inputsDefaulted } : {} };
        switch (p.state) {
            case 'proposed':
                return { ...base, state: 'not_started' satisfies FlowStageState, note: 'the proposal is being submitted' };
            case 'waiting_approval':
                return { ...base, state: 'waiting_approval' satisfies FlowStageState, approval: p.approval,
                    note: 'a human must approve this in the IDE; there is no way to approve it from here. Poll lightningagent_flow_get_stage.' };
            case 'rejected':
                return { ...base, state: 'rejected' satisfies FlowStageState, reason: p.reason };
            case 'start_failed':
                return { ...base, state: 'failed' satisfies FlowStageState, error: p.reason, note: 'the process did not start; retrying is a new proposal with a new idempotency_key' };
            case 'started': {
                const s = await this.snapshot(p.root, p.run, p.stage, p, p.local);
                return { ...base, state: s.state, ...s.state === 'failed' ? { error: s.message } : {}, ...s.note ? { note: s.note } : {} };
            }
        }
    }

    protected async snapshot(root: string, run: string, stage: string, p: Proposal | undefined, local?: LocalStageRuntime): Promise<{ state: FlowStageState; view: StageView; read: StageRead; raw?: ReturnType<typeof parseStageRaw>; mapped?: MappedStage; message?: string; note?: string }> {
        this.settle();
        const { read, raw, mapped } = await this.readStage(root, run, stage, local ?? p?.local);
        const ended = p?.ended;
        const wait = p && p.proc !== undefined ? {
            since: p.proc, timeoutMs: EXPECT_TIMEOUT_MS,
            failure: ended && ended.status !== 'done' ? ended.message ?? ended.status : undefined,
            stopped: ended?.status === 'stopped',
        } : undefined;
        const { read: fresh, view } = awaitedView(read, wait, this.options.now());
        const fileFinal = !!fresh && 'status' in fresh && (fresh.status === 'ok' || fresh.status === 'failed');
        let state: FlowStageState;
        let note = view.message && view.state === 'probing' ? view.message : undefined;
        if (wait?.stopped && !fileFinal) {
            state = 'stopped';
        } else {
            state = view.state === 'ready' ? 'done' : view.state === 'failed' ? 'failed' : view.state === 'probing' ? 'running' : p ? 'running' : 'not_started';
        }
        if (state === 'running' && fresh && 'status' in fresh && fresh.status === 'pending') {
            note = note ?? 'queued on the compute host (stage.json status: pending)';
        }
        if (mapped?.stopped && fileFinal && state === 'failed') {
            // pds 的 stopped：被取消或到墙钟上限，结果记录在、部分结果可读，不是失败
            state = 'stopped';
        }
        if (mapped?.note) {
            note = note ? `${note}; ${mapped.note}` : mapped.note;
        }
        if (state === 'stopped' && p?.abort) {
            note = `${note ?? ''}${note ? '; ' : ''}stopped by the tool layer: ${p.abort}`;
        }
        return { state, view, read: fresh, raw, mapped, message: view.message, note };
    }

    // ---- get_stage ---------------------------------------------------------

    protected async getStage(ctx: FlowToolContext, a: Record<string, unknown>): Promise<unknown> {
        const waitS = this.waitArg(a);
        if (waitS === undefined) {
            return this.readStageOnce(ctx, a);
        }
        // 到终态（不再 running / 等审批）或到时返回当前状态；每轮重读，所以与进程结束、人批准的时刻无关
        const t0 = this.options.now();
        const deadline = t0 + waitS * 1000;
        let out = await this.readStageOnce(ctx, a);
        while (this.stillMoving(out) && this.options.now() < deadline) {
            await this.options.sleep(Math.max(1, Math.min(this.options.pollMs, deadline - this.options.now())));
            out = await this.readStageOnce(ctx, a);
        }
        const waited = (this.options.now() - t0) / 1000;
        return { ...out as Record<string, unknown>, waited_s: Math.round(waited * 10) / 10, ...this.stillMoving(out) ? { wait_timed_out: true } : {} };
    }

    /** wait_s：缺省 / 0 不等；非负有限数；超过上限按上限等（不报错） */
    protected waitArg(a: Record<string, unknown>): number | undefined {
        const v = a.wait_s;
        if (v === undefined || v === null) {
            return undefined;
        }
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
            throw new ToolError('wait_s must be a non-negative number of seconds');
        }
        return v === 0 ? undefined : Math.min(v, this.options.maxWaitS);
    }

    /** 还在变：环节在跑 / 等审批，或本会话有一个提案还在等审批（环节已有结果时 state 不反映它） */
    protected stillMoving(out: unknown): boolean {
        const o = out as { state?: string; last_proposal?: { state?: string }; error?: unknown };
        return !o.error && (o.state === 'running' || o.state === 'waiting_approval' || o.last_proposal?.state === 'waiting_approval' || o.last_proposal?.state === 'proposed');
    }

    protected async readStageOnce(ctx: FlowToolContext, a: Record<string, unknown>): Promise<unknown> {
        const { stages, local: locals } = await loadStages(ctx.root, this.locals);
        const run = runArg(a);
        const stageId = textArg(a, 'stage')!;
        if (!stages.some(s => s.id === stageId)) {
            throw new ToolError(`unknown stage ${stageId}`, { stages: stages.map(s => s.id) });
        }
        const local = locals.get(stageId);
        const latest = this.latest(ctx.root, run, stageId);
        const mine = this.latest(ctx.root, run, stageId, ctx.session);
        const proposal = mine && mine.state !== 'started' ? mine : undefined;
        const s = await this.snapshot(ctx.root, run, stageId, latest?.state === 'started' ? latest : undefined, local);
        // 环节有事实（运行记录或在跑的进程）时 state / stage_status 只反映事实；从未跑过（not_started）才由本会话的提案结局顶上
        const gate = proposal && s.state === 'not_started' ? await this.describe(proposal) : undefined;
        const raw = s.raw;
        const startedMs = (s.read && 'status' in s.read ? parseUtc(s.read.started) : undefined) ?? (latest?.state === 'started' ? latest.proc : undefined);
        const elapsed = raw?.elapsed_s ?? (s.state === 'running' && !gate && startedMs !== undefined ? Math.max(0, Math.round((this.options.now() - startedMs) / 1000)) : undefined);
        const stageDir = runPath(ctx.root, run, stageId);
        const entries = Array.isArray(raw?.artifacts) ? raw!.artifacts.slice(0, ARTIFACT_LIST_MAX) : [];
        const artifacts = await Promise.all(entries.map(async (e: unknown) => {
            const o = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>;
            return { ...o, run_path: runPathOf(stageId, o.path), sha256: typeof o.path === 'string' ? await this.fileSha(stageDir, o.path) : undefined };
        }));
        return {
            run, stage: stageId,
            ...gate ?? { state: s.state },
            ...proposal ? { last_proposal: this.lastProposal(proposal) } : {},
            stage_status: s.read && 'status' in s.read ? s.read.status : undefined,
            ...s.state === 'failed' && !gate ? { error: raw?.error ?? s.message } : {},
            ...s.state === 'failed' && !gate && local && !raw?.error ? { log_tail: await this.logTail(ctx.root, run, stageId) } : {},
            ...s.mapped ? { result_available: s.mapped.resultAvailable } : {},
            ...s.note && !gate ? { note: s.note } : {},
            started: raw?.started, updated: raw?.updated, finished: raw?.finished ?? undefined, elapsed_s: elapsed,
            progress: s.mapped?.progress ?? s.view.progress, params: raw?.params, metrics: raw?.metrics, artifacts,
        };
    }

    /** 进程没写出运行记录就退出（如任务被求解器拒绝）时，原因只在日志里：带回最后一小段 */
    protected async logTail(root: string, run: string, stage: string): Promise<string | undefined> {
        try {
            const fh = await fs.promises.open(runPath(root, `.ide-stage-${run}-${stage}.log`), 'r');
            try {
                const { size } = await fh.stat();
                const buf = Buffer.alloc(Math.min(size, LOG_TAIL_BYTES));
                await fh.read(buf, 0, buf.length, size - buf.length);
                return buf.toString('utf8');
            } finally {
                await fh.close();
            }
        } catch {
            return undefined;
        }
    }

    protected async fileSha(base: string, rel: string): Promise<string | undefined> {
        try {
            const real = await resolveInside(base, rel);
            const st = await fs.promises.stat(real);
            if (!st.isFile() || st.size > SHA_MAX_BYTES) {
                return undefined;
            }
            return sha256(await fs.promises.readFile(real));
        } catch {
            return undefined;
        }
    }

    // ---- cancel_stage ------------------------------------------------------

    protected async cancelStage(ctx: FlowToolContext, a: Record<string, unknown>): Promise<unknown> {
        const { stages, local: locals } = await loadStages(ctx.root, this.locals);
        const run = runArg(a);
        const stageId = textArg(a, 'stage')!;
        if (!stages.some(s => s.id === stageId)) {
            throw new ToolError(`unknown stage ${stageId}`, { stages: stages.map(s => s.id) });
        }
        const mine = this.latest(ctx.root, run, stageId, ctx.session);
        if (mine?.state === 'waiting_approval') {
            this.reject(mine, 'cancelled: the proposal was withdrawn before approval');
            mine.endApproval?.({ approved: false, reason: mine.reason });
            // 与 get_stage 同一语义：环节已有运行记录时 state 只反映环节事实，撤回的结局在 last_proposal；从未跑过则 state 仍是 rejected
            const s = await this.snapshot(ctx.root, run, stageId, undefined, locals.get(stageId));
            const never = s.state === 'not_started';
            return { run, stage: stageId, state: never ? 'rejected' satisfies FlowStageState : s.state, stopped: false,
                ...never ? { reason: mine.reason } : {}, last_proposal: this.lastProposal(mine) };
        }
        const key = processKeyOf(run, stageId);
        if (this.processes.isRunning(key)) {
            // 只停本会话提案起的那一次进程：IDE 里人手动起的（不经闸）、别的会话起的，一律不动
            this.settle();
            const info = this.processes.get(key);
            const own = this.proposals.some(p => p.root === ctx.root && p.run === run && p.stage === stageId && p.session === ctx.session
                && p.state === 'started' && p.proc !== undefined && p.proc === info?.started);
            if (!own) {
                return { run, stage: stageId, state: 'running' satisfies FlowStageState, stopped: false,
                    error: 'not cancelled: this stage is running but was not started by this session (started from the IDE or by another session); only its starter can stop it' };
            }
            this.processes.stop(key);
            return { run, stage: stageId, state: 'stopped' satisfies FlowStageState, stopped: true,
                note: 'the process group was sent SIGTERM; for a stage on a remote compute target the client drops its ssh session and the server cancels (scancel) the job, queued or running' };
        }
        const latest = this.latest(ctx.root, run, stageId);
        const s = await this.snapshot(ctx.root, run, stageId, latest?.state === 'started' ? latest : undefined, locals.get(stageId));
        return { run, stage: stageId, state: s.state, stopped: false, note: 'no process of this stage is running' };
    }

    // ---- get_artifact ------------------------------------------------------

    protected async getArtifact(ctx: FlowToolContext, a: Record<string, unknown>): Promise<unknown> {
        const run = runArg(a);
        const rel = textArg(a, 'path')!;
        let maxBytes = ARTIFACT_DEFAULT_BYTES;
        if (a.max_bytes !== undefined) {
            if (typeof a.max_bytes !== 'number' || !Number.isInteger(a.max_bytes) || a.max_bytes < 1) {
                throw new ToolError('max_bytes must be a positive integer');
            }
            maxBytes = Math.min(a.max_bytes, ARTIFACT_MAX_BYTES);
        }
        const runsDir = runPath(ctx.root);
        const runDir = path.join(runsDir, run);
        // 运行目录本身若是指向别处的符号链接，也算越界
        const realRun = await resolveInside(runsDir, run);
        if (realRun !== path.join(await fs.promises.realpath(runsDir), run)) {
            throw new ToolError('path escapes the run directory');
        }
        const file = await resolveInside(runDir, rel);
        const st = await fs.promises.stat(file);
        if (!st.isFile()) {
            throw new ToolError(`not a file: ${rel}`);
        }
        const fh = await fs.promises.open(file, 'r');
        try {
            const buf = Buffer.alloc(Math.min(st.size, maxBytes));
            const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
            const data = buf.subarray(0, bytesRead);
            const binary = data.includes(0);
            return {
                run, path: rel, size: st.size, truncated: st.size > bytesRead,
                sha256: st.size <= SHA_MAX_BYTES ? sha256(await fs.promises.readFile(file)) : undefined,
                encoding: binary ? 'base64' : 'utf8', content: data.toString(binary ? 'base64' : 'utf8'),
            };
        } finally {
            await fh.close();
        }
    }
}
