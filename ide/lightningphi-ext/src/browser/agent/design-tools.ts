import { inject, injectable } from '@theia/core/shared/inversify';
import { ChatToolContext } from '@theia/ai-chat/lib/common/chat-tool-request-service';
import { ToolRequest } from '@theia/ai-core';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { backendFsPath } from '../backend-fs-path';
import { FlowToolService } from '../../common/flow-tools';
import { unavailableNote } from '../../common/design-tools';
import { AgentToolGroup, AgentToolLoad } from './agent-tool-group';
import { RequirementsModel } from './requirements-model';

export interface DesignToolsLoad {
    /** 这次请求提供的 flow 工具（5 个，商业侧的钩子还可以多给，如计划提交） */
    tools: ToolRequest[];
    /** 读不出来的原因（写进系统提示词，模型如实告诉用户） */
    flowError?: string;
}

const failure = (e: unknown): string => JSON.stringify({ error: e instanceof Error ? e.message : String(e) });

/** 聊天工具：RPC 断了 / 后端抛异常时给模型一个 {error}，不让工具调用以异常结束整轮对话；审批、预算类的拒绝由后端核心以结构化结果返回 */
export function designTool(def: { id: string; description: string; parameters: unknown }, run: (args: string, ctx: unknown) => Promise<string>): ToolRequest {
    return {
        id: def.id,
        name: def.id,
        providerName: 'lightningphi',
        description: def.description,
        parameters: def.parameters as ToolRequest['parameters'],
        handler: async (args, ctx) => {
            try {
                return await run(args, ctx);
            } catch (e) {
                return failure(e);
            }
        },
    };
}

/** 工作区第一个根的后端路径；没有打开的工作区返回 undefined */
export async function workspaceDir(workspace: WorkspaceService): Promise<string | undefined> {
    const root = (await workspace.roots)[0];
    return root ? backendFsPath(root.resource) : undefined;
}

/**
 * LightningAgent 聊天回路上的 lightningagent_flow_*。
 * 定义取自后端 FlowToolService.definitions（随环节注册表变，也是无头 harness 用的同一份），
 * 所以不能像别的工具那样在启动时静态注册，而是每次请求在 SystemMessageDescription 里返回（不写进单例 agent 的 additionalToolRequests，并发对话互不串）。
 * 调用原样转给 RPC：审批框、会话预算、幂等 key 都在后端核心里，这里没有任何一处放宽；
 * 聊天写文件守卫在更外层按工具 id 包住 run_stage（GuardedChatToolRequestService），对动态工具同样生效。
 */
@injectable()
export class DesignAgentTools {

    @inject(FlowToolService)
    protected readonly flow!: FlowToolService;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    @inject(RequirementsModel)
    protected readonly model!: RequirementsModel;

    async load(): Promise<DesignToolsLoad> {
        const dir = await workspaceDir(this.workspace);
        if (!dir) {
            return { tools: [], flowError: 'no workspace is open' };
        }
        try {
            const defs = await this.flow.definitions(dir);
            if ('error' in defs) {
                return { tools: [], flowError: defs.error };
            }
            return { tools: defs.tools.map(def => this.tool(def, async (args, ctx) => this.flow.invoke({ root: dir, session: this.sessionOf(ctx), tool: def.id, args, turn: this.turnOf(ctx) }))) };
        } catch (e) {
            return { tools: [], flowError: e instanceof Error ? e.message : String(e) };
        }
    }

    /** 预算和审批按需求会话计；对话没有挂需求会话时按对话 id */
    protected sessionOf(ctx: unknown): string {
        const chat = (ctx as ChatToolContext | undefined)?.request?.session?.id;
        return this.model.slugForChat(chat) ?? chat ?? 'default';
    }

    /** 这次请求是对话里第几条用户消息（从 1 起）：计划提交按它记 turn。取不到（旧版本 / 桩）时不传，后端按上一次的 turn */
    protected turnOf(ctx: unknown): number | undefined {
        const request = (ctx as ChatToolContext | undefined)?.request;
        const requests = request?.session?.getRequests?.();
        if (!requests?.length) {
            return undefined;
        }
        const at = requests.findIndex(r => r.id === request?.id);
        return at >= 0 ? at + 1 : requests.length;
    }

    protected tool(def: { id: string; description: string; parameters: unknown }, run: (args: string, ctx: unknown) => Promise<string>): ToolRequest {
        return designTool(def, run);
    }
}

/** flow 工具这一组（基础侧）：工具来自 DesignAgentTools；规则文字在基础提示词模板里，这一组只在读不出来时追加一句 */
@injectable()
export class FlowToolGroup implements AgentToolGroup {
    readonly id = 'flow';
    readonly order = 10;

    @inject(DesignAgentTools)
    protected readonly design!: DesignAgentTools;

    async tools(): Promise<AgentToolLoad> {
        const { tools, flowError } = await this.design.load();
        return { tools, ...flowError ? { error: flowError } : {} };
    }

    promptSection(): string {
        return '';
    }

    unavailableNote(load: AgentToolLoad): string {
        return load.error ? unavailableNote('flow', load.error) : '';
    }
}
