import { inject, injectable, optional } from '@theia/core/shared/inversify';
import * as fs from 'fs';
import * as path from 'path';
import { FLOW_RUN_STAGE_ID, FlowApprovalPeer, FlowToolCall, FlowToolService } from '../common/flow-tools';
import { FlowProcesses } from './flow-process';
import { pdsRuntime } from './flow-local-stages';
import { PDS_LOCAL_STAGE_AVAILABLE } from '../common/flow-local-stages';
import { isolationMode } from './tool-backend/mode';
import { FlowToolCore, FlowToolHook, flowToolOptionsFromEnv, loadFlowToolDefinitions } from './flow-tools';
import { WorkspaceSessionsServiceImpl } from './workspace-sessions-service';
import { REQUIREMENTS_DIR, REQUIREMENTS_EXT } from '../common/requirements';

/** 聊天里起的环节也归它的需求会话。call.session 可能只是对话 id（没挂需求会话）：那时不记 */
async function recordChatRun(call: FlowToolCall, result: unknown): Promise<void> {
    const { run, state } = result as { run?: unknown; state?: unknown };
    if (typeof run !== 'string' || !state || state === 'not_started' || state === 'rejected' || !/^[\w-][\w.-]*$/.test(call.session)) {
        return;
    }
    if (fs.existsSync(path.join(call.root, REQUIREMENTS_DIR, call.session + REQUIREMENTS_EXT))) {
        await new WorkspaceSessionsServiceImpl().recordRun(call.root, call.session, run);
    }
}

/**
 * lightningagent_flow_* 的后端入口。核心状态（提案、预算）只有一份；每个浏览器连接带自己的审批对端，
 * 审批只会弹给发起调用的那个窗口。调用方是聊天里的 LightningAgent（DesignAgentTools）。
 */
@injectable()
export class FlowToolServiceImpl {

    @inject(FlowProcesses)
    protected readonly processes!: FlowProcesses;

    /** 商业侧的可选钩子（ladder 候选绑定、计划提交）；公开版没有，缺省 = 基础行为 */
    @inject(FlowToolHook) @optional()
    protected readonly hook?: FlowToolHook;

    protected core: FlowToolCore | undefined;
    /** 本仓库自带、不在注册表里的环节（目前只有 pds；伴随求解器在商业侧，公开版没有它的协议文件时不提供该环节） */
    protected readonly locals = isolationMode() === 'sandbox' || !PDS_LOCAL_STAGE_AVAILABLE ? [] : [pdsRuntime()];

    protected getCore(): FlowToolCore {
        return this.core ??= new FlowToolCore(this.processes, flowToolOptionsFromEnv(process.env), this.locals, this.hook);
    }

    forClient(peer: FlowApprovalPeer): FlowToolService {
        return {
            definitions: async root => {
                try {
                    const core = this.getCore();
                    return { tools: [...await loadFlowToolDefinitions(root, this.locals, core.maxWaitS, core.schemaExtensions), ...await core.extraDefinitions(root)] };
                } catch (e) {
                    return { error: e instanceof Error ? e.message : String(e) };
                }
            },
            invoke: async (call: FlowToolCall) => {
                if (!this.getCore().handles(call.tool)) {
                    return JSON.stringify({ error: `unknown tool ${String(call.tool)}` });
                }
                let args: unknown;
                try {
                    args = call.args ? JSON.parse(call.args) : {};
                } catch {
                    return JSON.stringify({ error: 'arguments are not valid JSON' });
                }
                const result = await this.getCore().call({
                    root: call.root, session: call.session, approver: r => peer.approve(r), withdraw: (r, why) => peer.withdraw(r, why),
                    turn: call.turn, ...this.getCore().hostContext(call),
                }, call.tool, args);
                if (call.tool === FLOW_RUN_STAGE_ID) {
                    await recordChatRun(call, result).catch(e => console.warn('could not record the run for the requirements session', e));
                }
                return JSON.stringify(result);
            },
        };
    }
}
