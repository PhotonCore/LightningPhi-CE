/**
 * 阶段一工具层 lightningagent_flow_*（设计 §3 / §4）：环节清单与工具 schema 都从环节注册表
 * scripts/common/flow-stages.json 机械生成（读取器 ./flow-stages），不另写第二份。纯数据 / 纯函数，不依赖 Theia；
 * 后端实现见 node/flow-tools.ts，前端只经 FlowToolService 这一个 RPC 入口调用。
 */
import { FlowStage } from './flow-stages';

export const FLOW_TOOL_SERVICE_PATH = '/services/lightningflow/flow-tools';
export const FlowToolService = Symbol('FlowToolService');

export const FLOW_CAPABILITIES_ID = 'lightningagent_flow_capabilities';
export const FLOW_RUN_STAGE_ID = 'lightningagent_flow_run_stage';
export const FLOW_GET_STAGE_ID = 'lightningagent_flow_get_stage';
export const FLOW_CANCEL_STAGE_ID = 'lightningagent_flow_cancel_stage';
export const FLOW_GET_ARTIFACT_ID = 'lightningagent_flow_get_artifact';
/** 计划提交：只记录、不执行、不判依赖。不在 FLOW_TOOL_IDS 里——后者是聊天与 B 层 harness 共有的 5 个，计划提交只给需求会话与 A 层 */
export const FLOW_PLAN_SUBMIT_ID = 'lightningagent_flow_plan_submit';

export const FLOW_TOOL_IDS = [FLOW_CAPABILITIES_ID, FLOW_RUN_STAGE_ID, FLOW_GET_STAGE_ID, FLOW_CANCEL_STAGE_ID, FLOW_GET_ARTIFACT_ID] as const;
export type FlowToolId = typeof FLOW_TOOL_IDS[number] | typeof FLOW_PLAN_SUBMIT_ID;

/**
 * 环节状态（run_stage / get_stage / cancel_stage 返回）：
 * waiting_approval / rejected 是审批闸的状态；running / done / failed / stopped 是进程与 stage.json 的结果；not_started = 该环节没有 stage.json 也没提交过。
 * get_stage / cancel_stage（撤回提案）里环节已有运行记录（或在跑）时 state 只取后者，提案结局在 last_proposal；没有运行记录时本会话的提案结局仍作为 state 返回（并带 last_proposal）
 */
export type FlowStageState = 'not_started' | 'waiting_approval' | 'rejected' | 'running' | 'done' | 'failed' | 'stopped';

/**
 * get_stage 的 last_proposal：本会话最近一次还没起进程的提案的结局（别的会话的提案不可见）。
 * 与 state 分开：环节有运行记录时 state 只反映环节本身，被拒的 force 提案不会让它变成 rejected
 */
export interface FlowLastProposal {
    state: 'proposed' | 'waiting_approval' | 'rejected' | 'start_failed';
    reason?: string;
    /** 进入该状态的时刻（ISO 8601） */
    ts: string;
    /** state=waiting_approval 时：需要批准的原因与说明 */
    approval?: FlowApprovalReason;
    note?: string;
}

/** 需要人批准的原因：'slurm' = 执行类别要批准（注册表 envs[env].approval，不由调用方声明；值沿用历史名，协议值不动）、force 覆盖已 ok 的环节 */
export type FlowApprovalReason = 'slurm' | 'force';

export interface FlowApprovalRequest {
    run: string;
    stage: string;
    label: string;
    env: string;
    reason: FlowApprovalReason;
    /** 将要执行的完整命令（已渲染 {run}，含 --design / --spec / --force 与 params 的全部命令行片段） */
    command: string;
    /** 带 params 的 config 对象（json_file 型参数）时：工具层将写入运行目录的文件，审批人据此核对内容；路径固定，不由调用方给 */
    config?: { path: string; sha256: string; content: string; truncated?: boolean };
}

export interface FlowApprovalDecision {
    approved: boolean;
    reason?: string;
}

/** 前端（浏览器）实现：弹 IDE 现有的确认框，等人决定。只有这里能批准，agent 的工具里没有任何自批入口 */
export interface FlowApprovalPeer {
    approve(request: FlowApprovalRequest): Promise<FlowApprovalDecision>;
    /** 提案在人答复之前就作废（`approval_timeout` / 被 cancel_stage 撤回）：关掉对应还开着的审批框并告诉用户“未提交”；没有对应审批框时什么也不做 */
    withdraw(request: FlowApprovalRequest, reason: string): Promise<void>;
}

export interface FlowToolDefinition {
    id: FlowToolId;
    description: string;
    parameters: { type: 'object'; properties: Record<string, unknown>; required: string[] };
}

export interface FlowToolCall {
    /** 工作区根（accel-dse 仓库） */
    root: string;
    /** 预算和审批按会话计（LightningAgent 的对话 id） */
    session: string;
    tool: FlowToolId;
    /** 工具参数的 JSON 文本（与 ToolProvider.handler 的 args 同形） */
    args: string;
    /** 当前对话回合号（从 1 起，= 这是会话里第几条用户消息）；只有计划提交用它记 turn，缺省按上一次提交的 turn（首次为 1） */
    turn?: number;
}

export interface FlowToolService {
    /** 当前注册表生成的工具定义（5 个 flow 工具 + 计划提交；环节 id 枚举、说明都随注册表变）；注册表缺失或不合格返回 error */
    definitions(root: string): Promise<{ tools: FlowToolDefinition[] } | { error: string }>;
    /** 调用一个工具，返回 JSON 文本；参数错误等也以 {error} 返回，不抛异常 */
    invoke(call: FlowToolCall): Promise<string>;
}

/** 这个环节的提交是否一定要审批：执行类别要批准（注册表 envs[env].approval）的必须；其余只有 force 覆盖已 ok 的环节才要 */
export const approvalPolicyOf = (s: FlowStage): 'always' | 'on_force_rerun' => s.approval ? 'always' : 'on_force_rerun';

/** 缺省参与运行的环节（注册表写 default: false 的不算，如 power） */
export const isDefaultStage = (s: FlowStage): boolean => s.default !== false;

/** get_stage 的 wait_s 缺省上限（秒）：后端可经环境变量调（LIGHTNINGAGENT_FLOW_MAX_WAIT_SEC），要不超过调用方的工具调用超时 */
export const FLOW_DEFAULT_MAX_WAIT_S = 60;

/** 由可选的扩展给 flow 工具的参数 schema 补字段（基础侧不知道字段的含义）：after 给出时插在该字段之后，缺省追加在最后 */
export interface FlowToolSchemaExtension {
    tool: FlowToolId;
    properties: Record<string, unknown>;
    after?: string;
}

function extendDefinition(def: FlowToolDefinition, extensions: readonly FlowToolSchemaExtension[]): FlowToolDefinition {
    let properties = def.parameters.properties;
    for (const ext of extensions.filter(e => e.tool === def.id)) {
        const entries = Object.entries(properties);
        const at = ext.after === undefined ? -1 : entries.findIndex(([k]) => k === ext.after);
        const added = Object.entries(ext.properties);
        properties = Object.fromEntries(at < 0 ? [...entries, ...added] : [...entries.slice(0, at + 1), ...added, ...entries.slice(at + 1)]);
    }
    return { ...def, parameters: { ...def.parameters, properties } };
}

/**
 * notes：本地环节（pds）的说明，按环节 id 追加到环节目录里，让 agent 在选环节时就看到器件范围和硬上限；
 * paramStages：声明了 params_schema 的环节 id（注册表环节 + pds），写进 run_stage 的说明
 */
export function flowToolDefinitions(stages: readonly FlowStage[], notes: Readonly<Record<string, string>> = {}, maxWaitS: number = FLOW_DEFAULT_MAX_WAIT_S, paramStages: readonly string[] = [], extensions: readonly FlowToolSchemaExtension[] = []): FlowToolDefinition[] {
    const withParams = paramStages.length ? `: ${paramStages.join(', ')}` : '';
    const ids = stages.map(s => s.id);
    const catalog = stages.map(s => `${s.id} (${s.domain}, env=${s.env}${s.approval ? ', needs human approval' : ''}${s.expectedS !== undefined ? `, expected ~${s.expectedS} s` : ''}${notes[s.id] ? `; ${notes[s.id]}` : ''})`).join('; ');
    const run = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$', description: 'Run id: the directory name under out/runs/' };
    const stage = { type: 'string', enum: ids, description: `Stage id from the flow registry: ${catalog}` };
    const defs: FlowToolDefinition[] = [
        {
            id: FLOW_CAPABILITIES_ID,
            description: 'List the flow stages of this workspace (id, domain, env, requires, needs_design, produces, archs, default), '
                + 'which stages need human approval, and whether each is wired for the given arch. '
                + 'Each stage also lists its inputs (artifact kind, required or optional, the stages that produce it, the param that can supply it instead, what an optional one defaults to) and outputs, '
                + 'and artifacts names every kind: plan the order of stages from these inputs. Call it before proposing a stage.',
            parameters: { type: 'object', properties: { arch: { type: 'string', description: 'Architecture to check the stages against (e.g. cnn, tpu)' } }, required: [] },
        },
        {
            id: FLOW_RUN_STAGE_ID,
            description: 'Propose to run one flow stage of a run (asynchronous). Returns {run, stage, state}: running (started), waiting_approval '
                + '(a human must approve: stages whose capabilities approval is always, or force=true over a stage that is already ok), rejected, done (already ok, nothing started), or an error. '
                + 'A stage whose required input is not there yet is refused with code=missing_input and missing [{kind, produced_by, hint}] (no process, no approval, no budget): run a stage in produced_by first, or give the param named in the hint. '
                + 'Optional inputs that fall back to a default come back as inputs_defaulted. '
                + `Stages that declare a params schema (see capabilities: params_schema${withParams}) take structured parameters as params: pds its task inline as params instead of a design file, other stages whitelisted design-point options (a rejected params is an error, nothing started). `
                + 'A failed stage is never retried automatically: a retry is a new proposal with a new idempotency_key. '
                + 'Submitting the same idempotency_key and inputs again returns the existing result. Poll lightningagent_flow_get_stage for the outcome.',
            parameters: {
                type: 'object',
                properties: {
                    run, stage,
                    design: { type: 'string', description: 'Design point file relative to the workspace, or "dse" for the one selected by this run\'s dse stage (flow.py stages only); for the pds stage: its task file (give either this or params)' },
                    spec: { type: 'string', description: 'Exploration spec file relative to the workspace (flow.py stages only)' },
                    params: { type: 'object', description: `Only for stages that declare a params schema (capabilities: params_schema${withParams}): pds takes its task inline instead of a design file (not together with design); other stages take whitelisted options (limits and allowed keys in params_schema; an unlisted key or an out-of-range value is rejected). Validated here before anything is proposed: a rejected params is an error (no process, no approval, no budget). The response of an accepted params has params_applied with the exact command-line fragments` },
                    force: { type: 'boolean', description: 'Re-run a stage that is already ok (needs human approval)' },
                    idempotency_key: { type: 'string', description: 'Caller-chosen key of this proposal (1-128 chars); reuse it to repeat a submission, use a new one to retry' },
                },
                required: ['run', 'stage', 'idempotency_key'],
            },
        },
        {
            id: FLOW_GET_STAGE_ID,
            description: 'Read-only: the state of a stage of a run and its stage.json (status, error, metrics, artifact list with sizes and sha256; each artifact has run_path, '
                + 'the path relative to the run directory that lightningagent_flow_get_artifact takes as is). '
                + 'state / stage_status describe the stage itself (its stage.json or running process); a rejected force proposal does not change them. '
                + 'The outcome of this session\'s latest proposal that did not start a process (waiting_approval / rejected / ...) is in last_proposal {state, reason, ts}; '
                + 'other sessions\' proposals are not shown. A stage that never ran and whose proposal was rejected reports state=rejected (plus last_proposal). '
                + `Pass wait_s (max ${maxWaitS}) instead of polling in a loop: the call returns as soon as the stage is no longer running / waiting for approval, `
                + 'or after wait_s seconds with the current state (not an error); waited_s tells how long it waited. elapsed_s is how long the stage has run; compare it with expected_s from capabilities.',
            parameters: {
                type: 'object',
                properties: {
                    run, stage,
                    wait_s: { type: 'number', minimum: 0, maximum: maxWaitS, description: `Optional: wait up to this many seconds (max ${maxWaitS}) until the stage is no longer running / waiting for approval, then return its state` },
                },
                required: ['run', 'stage'],
            },
        },
        {
            id: FLOW_CANCEL_STAGE_ID,
            description: 'Stop the process of a stage that a proposal of this session started (the whole process group), or withdraw a proposal of this session that is waiting for approval; '
                + 'a process started from the IDE by a human (or by another session) is refused (error) and keeps running '
                + '(then state follows get_stage: it describes the stage itself, the withdrawn proposal is last_proposal {state: rejected, reason, ts}; a stage that never ran reports state=rejected). '
                + 'For a stage on a remote compute target the client then drops its ssh session and the server cancels (scancel) the job, queued or running.',
            parameters: { type: 'object', properties: { run, stage }, required: ['run', 'stage'] },
        },
        {
            id: FLOW_GET_ARTIFACT_ID,
            description: 'Read a file of a run by its path relative to the run directory (out/runs/<run>/), e.g. "pic/spectrum.json"; '
                + 'an artifact listed by get_stage has this path as run_path (its path is relative to the stage directory instead). '
                + 'Paths outside the run directory (.., absolute, symlinks leaving it) are refused. Text comes back as utf8, binary as base64; large files are truncated to max_bytes.',
            parameters: {
                type: 'object',
                properties: { run, path: { type: 'string', description: 'Path relative to out/runs/<run>/' }, max_bytes: { type: 'number', description: 'Truncate the content to this many bytes (default 262144, max 1048576)' } },
                required: ['run', 'path'],
            },
        },
    ];
    return extensions.length ? defs.map(d => extendDefinition(d, extensions)) : defs;
}
