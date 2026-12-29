import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { BaseWidget, Message, WidgetManager, codicon } from '@theia/core/lib/browser';
import { BoxLayout, SplitPanel } from '@theia/core/shared/@lumino/widgets';
import { nls } from '@theia/core/lib/common/nls';

export const AGENT_WORKSPACE_WIDGET_ID = 'lightningflow:agent-workspace';
export const AGENT_CHAT_WIDGET_ID = 'lightningflow:agent-chat';
export const AGENT_REQUIREMENTS_WIDGET_ID = 'lightningflow:agent-requirements';

/**
 * LightningAgent 在主区域只有这一个标签页：里面左 Chat、右 Requirements，中间的分隔条可拖。
 * 不在主区域做分屏：主区域按视图过滤只能藏标签页、藏不掉分屏，切到别的视图时会剩下半边空白和一条分隔线。
 */
@injectable()
export class AgentWorkspaceWidget extends BaseWidget {

    @inject(WidgetManager)
    protected readonly widgetManager!: WidgetManager;

    protected readonly split = new SplitPanel({ orientation: 'horizontal', spacing: 1 });
    protected populated: Promise<void> | undefined;

    @postConstruct()
    protected init(): void {
        this.id = AGENT_WORKSPACE_WIDGET_ID;
        this.title.label = 'LightningAgent™';
        this.title.caption = nls.localize('lightningflow/agent/workspaceCaption', 'Chat with LightningAgent™ and the requirements it helps you capture');
        this.title.iconClass = codicon('comment-discussion');
        this.title.closable = false;
        this.addClass('lf-agent-workspace');
        this.split.addClass('lf-agent-split');
        const layout = new BoxLayout({ direction: 'left-to-right', spacing: 0 });
        BoxLayout.setStretch(this.split, 1);
        layout.addWidget(this.split);
        this.layout = layout;
        this.toDispose.push(this.split);
    }

    /** 把 Chat 和 Requirements 放进来（它们如果还挂在旧布局的主区域里，会被移过来） */
    ensurePopulated(): Promise<void> {
        this.populated ??= (async () => {
            const chat = await this.widgetManager.getOrCreateWidget(AGENT_CHAT_WIDGET_ID);
            const req = await this.widgetManager.getOrCreateWidget(AGENT_REQUIREMENTS_WIDGET_ID);
            this.split.addWidget(chat);
            this.split.addWidget(req);
            this.split.setRelativeSizes([1, 1]);
        })();
        return this.populated;
    }

    protected override onActivateRequest(msg: Message): void {
        super.onActivateRequest(msg);
        this.split.widgets[0]?.activate();
    }
}
