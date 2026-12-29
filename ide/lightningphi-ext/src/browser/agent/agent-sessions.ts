import { inject, injectable } from '@theia/core/shared/inversify';
import { ApplicationShell, ConfirmDialog, SingleTextInputDialog, WidgetManager } from '@theia/core/lib/browser';
import { MessageService } from '@theia/core/lib/common/message-service';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { RequirementsModel } from './requirements-model';
import { WorkspaceSessions } from '../workspace-sessions';
import { nls } from '@theia/core/lib/common/nls';

import { AGENT_CHAT_WIDGET_ID, AGENT_REQUIREMENTS_WIDGET_ID, AGENT_WORKSPACE_WIDGET_ID, AgentWorkspaceWidget } from './agent-workspace-widget';

export { AGENT_CHAT_WIDGET_ID, AGENT_REQUIREMENTS_WIDGET_ID };

/** LightningAgent 的会话操作（新建 / 删除要弹框）和主区域两个常驻标签页 */
/** 一次 Send to Agent_EPDA 的结果：cancelled 只表示用户自己关掉了预览框 */
export type EpdaSubmitOutcome =
    | { kind: 'submitted'; runId: string }
    | { kind: 'cancelled' }
    | { kind: 'failed'; reason: string };

@injectable()
export class AgentSessions {

    @inject(RequirementsModel)
    protected readonly model!: RequirementsModel;

    @inject(WorkspaceSessions)
    protected readonly wsSessions!: WorkspaceSessions;

    @inject(WidgetManager)
    protected readonly widgetManager!: WidgetManager;

    @inject(ApplicationShell)
    protected readonly shell!: ApplicationShell;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    @inject(MessageService)
    protected readonly messages!: MessageService;

    /** 商业侧的 Agent_EPDA 客户端在不在（公开版没有，恒为 false）；界面据此决定要不要显示 Send to Agent_EPDA。商业侧的子类（agent-sessions-pro.ts）覆盖 */
    get epdaAvailable(): boolean {
        return false;
    }

    /** 商业侧的 LightningDSE 视图在不在（公开版没有，恒为 false）；界面据此决定要不要显示 Send to LightningDSE */
    get dseAvailable(): boolean {
        return false;
    }

    /** Send to Agent_EPDA 按钮入口：只关心有没有提交成功；公开版没有，不做事 */
    async sendToEpda(_slug = this.model.currentSlug): Promise<string | undefined> {
        return undefined;
    }

    /** Send to Agent_EPDA：公开版没有（商业侧的子类覆盖），回 failed */
    async submitToEpda(_slug = this.model.currentSlug): Promise<EpdaSubmitOutcome> {
        return { kind: 'failed', reason: 'This feature is not available in this edition.' };
    }

    /** 打开（或切到）一次设计运行的标签页；公开版没有设计运行，不做事 */
    async openRun(_runId: string): Promise<unknown> {
        return undefined;
    }

    /** Send to LightningDSE：公开版没有，不做事 */
    async sendToDse(): Promise<void> {
        return undefined;
    }

    async createInteractive(): Promise<void> {
        const name = await new SingleTextInputDialog({
            title: nls.localize('lightningflow/agent/newSessionTitle', 'New requirements session'),
            placeholder: nls.localize('lightningflow/agent/newSessionPlaceholder', 'e.g. {0}', 'nn-v1 edge accelerator'),
            initialValue: '',
            validate: v => v.trim() ? '' : nls.localize('lightningflow/agent/enterName', 'Enter a name'),
        }).open();
        if (name?.trim()) {
            await this.model.create(name.trim());
            await this.showMain(true);
        }
    }

    async removeInteractive(slug: string): Promise<void> {
        const s = this.model.sessions.find(x => x.slug === slug);
        const ok = await new ConfirmDialog({
            title: nls.localize('lightningflow/agent/deleteSessionTitle', 'Delete requirements session?'),
            msg: s?.doc
                ? nls.localize('lightningflow/agent/deleteSessionMsgNamed', 'This deletes {0} and its .md ("{1}").', `requirements/${slug}.req.json`, s.doc.name)
                : nls.localize('lightningflow/agent/deleteSessionMsg', 'This deletes {0} and its .md.', `requirements/${slug}.req.json`),
            ok: nls.localize('lightningflow/agent/delete', 'Delete'),
        }).open();
        if (ok) {
            await this.model.remove(slug);
        }
    }

    /** 主区域的 LightningAgent 标签页（里面左 Chat、右 Requirements）；focusRequirements 时再把焦点给需求表 */
    async showMain(focusRequirements = false): Promise<void> {
        this.model.ensureSession();
        const ws = await this.widgetManager.getOrCreateWidget<AgentWorkspaceWidget>(AGENT_WORKSPACE_WIDGET_ID);
        await ws.ensurePopulated();
        if (!ws.isAttached) {
            await this.shell.addWidget(ws, { area: 'main' });
        }
        if (!ws.isVisible) {
            await this.shell.revealWidget(ws.id);
        }
        if (focusRequirements) {
            this.widgetManager.tryGetWidget(AGENT_REQUIREMENTS_WIDGET_ID)?.activate();
        }
    }

    /**
     * 旧布局里 Chat / Requirements 是主区域里两个分屏的标签页：恢复出来就先摘下（下次显示时放进 LightningAgent 标签页），
     * 否则切到别的视图时那个分屏会留下半边空白
     */
    adoptLegacyTabs(): void {
        for (const id of [AGENT_CHAT_WIDGET_ID, AGENT_REQUIREMENTS_WIDGET_ID]) {
            const w = this.widgetManager.tryGetWidget(id);
            if (w && this.shell.getAreaFor(w) === 'main') {
                w.parent = null;
            }
        }
    }
}
