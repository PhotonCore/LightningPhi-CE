import { inject, injectable } from '@theia/core/shared/inversify';
import { AgentSessions } from './agent-sessions';
import { AbstractViewContribution, FrontendApplicationContribution } from '@theia/core/lib/browser';
import { AGENT_CONTAINER_ID, AgentSessionsPart } from './agent-parts';

/** 导航栏的 LightningAgent 入口（Home 流程第一步，在 LightningDSE 之上） */
@injectable()
export class AgentContribution extends AbstractViewContribution<AgentSessionsPart> implements FrontendApplicationContribution {

    @inject(AgentSessions)
    protected readonly sessions!: AgentSessions;

    constructor() {
        super({
            viewContainerId: AGENT_CONTAINER_ID,
            widgetId: 'lightningflow:agent-sessions',
            widgetName: 'LightningAgent™',
            defaultWidgetOptions: { area: 'left', rank: 53 },
            toggleCommandId: 'lightningflow.agent.toggle',
        });
    }

    /** 首次打开和恢复旧布局时都执行，保证导航栏上始终有 LightningAgent 图标 */
    async onDidInitializeLayout(): Promise<void> {
        this.sessions.adoptLegacyTabs();
        await this.openView({ activate: false, reveal: false });
    }
}
