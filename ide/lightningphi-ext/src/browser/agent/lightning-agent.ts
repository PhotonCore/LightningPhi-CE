import { inject, injectable, named } from '@theia/core/shared/inversify';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { AbstractStreamParsingChatAgent } from '@theia/ai-chat/lib/common';
import { AIVariableContext, LanguageModelRequirement, LanguageModelStreamResponse, LanguageModelStreamResponsePart, PromptVariantSet } from '@theia/ai-core';
import { MutableChatRequestModel } from '@theia/ai-chat/lib/common';
import { CE_AGENT_PROMPT_TEMPLATE, CE_WORKSPACE_FILE_TOOL_IDS } from '../../common/lightningagent-prompts';
import { AgentToolGroup, applyToolGroups, groupFunctions, groupTemplate } from './agent-tool-group';

export const LIGHTNING_AGENT_ID = 'LightningAgent';

const promptSet = (template: string): PromptVariantSet => ({
    id: 'lightningagent-system',
    defaultVariant: { id: 'lightningagent-system-default', template },
});

/**
 * 有的 OpenAI 兼容服务（方舟）在流式 tool_calls 块里同时带 `"content":""`。Theia 按 `content` 是字符串就当文本块，tool_calls 被丢掉，
 * 随后工具执行时报 "Tool call content for tool X not found in the response"。content 为空串或 null 时按“无正文”处理：去掉该字段，tool_calls 照常入内容。
 */
export async function* dropEmptyContentBesideToolCalls(stream: AsyncIterable<LanguageModelStreamResponsePart>): AsyncIterable<LanguageModelStreamResponsePart> {
    for await (const part of stream) {
        const p = part as unknown as Record<string, unknown>;
        if (p && typeof p === 'object' && Array.isArray(p.tool_calls) && 'content' in p && (p.content === '' || p.content === null)) {
            const { content: _empty, ...rest } = p;
            yield rest as unknown as LanguageModelStreamResponsePart;
        } else {
            yield part;
        }
    }
}

/**
 * LightningAgent：Agent 视图里的对话 agent。顶栏的通用 AI Chat（LightningPhi agent）保留作 IDE 助手；这个 agent 固定在 Agent 视图的会话里用。
 *
 * 工具面与提示词都来自 AgentToolGroup 贡献（见 agent-tool-group.ts）：flow 工具这一组在基础侧，其余各组由商业侧绑定。
 * 没有任何贡献给角色模板时用基础模板（common/lightningagent-prompts.ts：通用规则与三个最小示例）和 Theia 的通用工作区文件工具。
 */
@injectable()
export class LightningAgent extends AbstractStreamParsingChatAgent {
    id = LIGHTNING_AGENT_ID;
    name = LIGHTNING_AGENT_ID;
    description = 'Runs the registered flow stages of the workspace through conversation and reports what the tools return (LightningPhi).';
    iconClass = 'codicon codicon-comment-discussion';
    languageModelRequirements: LanguageModelRequirement[] = [{ purpose: 'chat', identifier: 'default/universal' }];
    protected defaultLanguageModelPurpose = 'chat';
    prompts = [promptSet(CE_AGENT_PROMPT_TEMPLATE)];
    functions: string[] = [];
    protected systemPromptId = 'lightningagent-system';

    @inject(ContributionProvider) @named(AgentToolGroup)
    protected readonly toolGroups!: ContributionProvider<AgentToolGroup>;

    protected override addStreamResponse(response: LanguageModelStreamResponse, request: MutableChatRequestModel): Promise<void> {
        return super.addStreamResponse({ ...response, stream: dropEmptyContentBesideToolCalls(response.stream) }, request);
    }

    override init(): void {
        super.init();
        this.configureFromGroups();
    }

    /** 由贡献定出静态工具清单与系统提示词模板；init 调用，测试里无 DI 时也可手动调 */
    configureFromGroups(): void {
        const groups = this.toolGroups.getContributions();
        const template = groupTemplate(groups);
        this.prompts = [promptSet(template ?? CE_AGENT_PROMPT_TEMPLATE)];
        this.functions = [...groupFunctions(groups), ...template === undefined ? CE_WORKSPACE_FILE_TOOL_IDS : []];
    }

    /**
     * 每次请求现取各组的工具定义（随环节注册表变），随 SystemMessageDescription 返回，不写进单例的 additionalToolRequests
     * （并发对话互不串，一次读失败不会留下半套工具）。`functions` 只列启动时静态注册的工具。
     */
    protected override async getSystemMessageDescription(context: AIVariableContext): Promise<Awaited<ReturnType<AbstractStreamParsingChatAgent['getSystemMessageDescription']>>> {
        const base = await super.getSystemMessageDescription(context);
        if (!base) {
            return base;
        }
        const { text, functionDescriptions } = await applyToolGroups(this.toolGroups.getContributions(), { text: base.text, functionDescriptions: new Map(base.functionDescriptions) });
        return { ...base, text, functionDescriptions };
    }
}
