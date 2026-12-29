import { inject, injectable, named } from '@theia/core/shared/inversify';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { ApplicationShell, WidgetManager } from '@theia/core/lib/browser';
import { AgentChatWidget } from '../agent/agent-chat-widget';
import { AgentSessions } from '../agent/agent-sessions';
import { RequirementsModel } from '../agent/requirements-model';
import { ViewRegistry } from '../view-registration';
import { FlowGraph, HomeFlowContribution, flowGraphOf } from './home-flow';
import { HomeCard, HomeCardContribution, selectCards } from './home-card';

@injectable()
export class HomeNavigator {

    @inject(ApplicationShell)
    protected readonly shell!: ApplicationShell;

    @inject(WidgetManager)
    protected readonly widgetManager!: WidgetManager;

    /** 流程图上的模块 → 视图：由各视图的登记给出（ViewRegistration.homeModules） */
    @inject(ViewRegistry)
    protected readonly views!: ViewRegistry;

    /** 别的装配模块补进流程图的模块与文字 */
    @inject(ContributionProvider) @named(HomeFlowContribution)
    protected readonly flowContributions!: ContributionProvider<HomeFlowContribution>;

    /** 别的装配模块补进 Home 左列的卡片 */
    @inject(ContributionProvider) @named(HomeCardContribution)
    protected readonly cardContributions!: ContributionProvider<HomeCardContribution>;

    @inject(RequirementsModel)
    protected readonly requirements!: RequirementsModel;

    @inject(AgentSessions)
    protected readonly sessions!: AgentSessions;

    /** 这个模块在当前装配里有没有对应的视图（Home 的卡片和流程步骤据此决定显示与否） */
    isAvailable(module: string): boolean {
        return this.views.homeTarget(module) !== undefined;
    }

    /** 当前装配里有视图的模块 id */
    get availableModules(): string[] {
        return this.views.homeModules;
    }

    /** 按已登记的视图生成当前装配的流程图（没有视图的模块不出现，前后自动接上） */
    flowGraph(): FlowGraph {
        return flowGraphOf(this.flowContributions.getContributions(), id => this.isAvailable(id));
    }

    /** Home 左列里除“创建”和“最近工作区”之外的卡片：只留所属模块有视图登记的 */
    cards(): HomeCard[] {
        return selectCards(this.cardContributions.getContributions(), id => this.isAvailable(id));
    }

    async open(module: string): Promise<void> {
        const target = this.views.homeTarget(module);
        if (target) {
            await this.shell.revealWidget(target);
        }
    }

    /**
     * Home 的 Create new design：不弹框建一个需求会话（名字取描述的开头），
     * 跳到 LightningAgent，把描述作为第一句话发给它
     */
    async createDesign(description: string): Promise<void> {
        const text = description.trim();
        if (!text || !await this.requirements.create(designName(text))) {
            return;
        }
        await this.open('agent');
        await this.sessions.showMain();
        const chat = await this.widgetManager.getOrCreateWidget<AgentChatWidget>(AgentChatWidget.AGENT_CHAT_ID);
        chat.send(text);
    }
}

/** 会话名：描述第一行的前几个词（不超过 40 个字符） */
export function designName(text: string): string {
    const line = text.split('\n')[0].trim();
    let name = '';
    for (const word of line.split(/\s+/)) {
        if (name && (name + ' ' + word).length > 40) {
            break;
        }
        name = name ? `${name} ${word}` : word.slice(0, 40);
    }
    return name.replace(/[.,;:!?，。；：！？]+$/, '') || 'New design';
}
