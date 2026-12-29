import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { QuickInputService, QuickPickItem } from '@theia/core/lib/browser';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { TabBarToolbarContribution, TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { MessageService } from '@theia/core/lib/common/message-service';
import { nls } from '@theia/core/lib/common/nls';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { ToolRequest } from '@theia/ai-core';
import { MutableChatRequestModel } from '@theia/ai-chat/lib/common/chat-model';
import { FrontendChatToolRequestService } from '@theia/ai-chat/lib/browser/chat-tool-request-service';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { backendFsPath } from '../backend-fs-path';
import {
    AgentSessionService, SESSION_CONTINUE_DEFAULT, SESSION_CONTINUE_PREF, SESSION_FINISH_COMMAND, SESSION_LIST_COMMAND, SESSION_OPEN_COMMAND, SESSION_TARGETS, SESSION_TARGET_DEFAULT, SESSION_TARGET_PREF,
    SessionContinueMode, SessionFinishStatus, SessionInfo, SessionResult, SessionTarget, WRITE_TOOL_IDS, isSessionTarget, parseContinueMode, WriteGuard, WriteGuardChoice, WriteGuardPeer, sessionDescription, sessionWindowUrl,
} from '../../common/agent-session';
import { AgentSessionActivity } from './agent-session-activity';
import { AgentWorkspaceWidget } from './agent-workspace-widget';
import { agentSessionPreferenceSchema, createAgentSessionPreferenceSchema } from '../../common/agent-preference-schema';

export { agentSessionPreferenceSchema, createAgentSessionPreferenceSchema };

const DOMAIN_LABEL: Record<SessionTarget, () => string> = {
    pic: () => nls.localize('lightningflow/session/targetPic', 'Photonic devices'),
    analog: () => nls.localize('lightningflow/session/targetAnalog', 'Analog front-end'),
    epda: () => nls.localize('lightningflow/session/targetEpda', 'EPDA flow (docs, tools, PIC baseline)'),
};

interface TargetItem extends QuickPickItem { target?: SessionTarget }
interface SessionItem extends QuickPickItem { session: SessionInfo }
interface EndItem extends QuickPickItem { status: SessionFinishStatus }

/**
 * 会话工作区入口（设计 accel-dse docs/agent-session-workspace.md §4）：
 * 调 accel-dse 后端（session.py create / list）建 plain 工作区（普通目录 + 最小复制清单），并在新窗口打开；旧窗口不动。
 * 同时是聊天写文件守卫的对端（WriteGuardPeer）。
 */
@injectable()
export class AgentSessionWorkspace implements WriteGuardPeer {

    @inject(AgentSessionService)
    protected readonly service!: AgentSessionService;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    @inject(WindowService)
    protected readonly windows!: WindowService;

    @inject(QuickInputService)
    protected readonly quick!: QuickInputService;

    @inject(MessageService)
    protected readonly messages!: MessageService;

    @inject(PreferenceService)
    protected readonly preferences!: PreferenceService;

    @inject(AgentSessionActivity)
    protected readonly activity!: AgentSessionActivity;

    readonly guard = new WriteGuard(this);

    protected async root(): Promise<string | undefined> {
        const r = (await this.workspace.roots)[0];
        return r && backendFsPath(r.resource);
    }

    mode(): SessionContinueMode {
        return parseContinueMode(this.preferences.get<string>(SESSION_CONTINUE_PREF, SESSION_CONTINUE_DEFAULT));
    }

    defaultTarget(): SessionTarget {
        const v = this.preferences.get<string>(SESSION_TARGET_PREF, SESSION_TARGET_DEFAULT);
        return isSessionTarget(v) ? v : SESSION_TARGET_DEFAULT;
    }

    async isSharedWorkspace(): Promise<boolean> {
        const root = await this.root();
        if (!root) {
            return false;
        }
        const s = await this.service.status(root).catch(() => undefined);
        return !!s?.repo && !s.session;
    }

    async choose(offerStay: boolean): Promise<WriteGuardChoice> {
        const items: TargetItem[] = SESSION_TARGETS.map(target => ({
            label: nls.localize('lightningflow/session/newIn', 'New session workspace: {0}', target),
            description: DOMAIN_LABEL[target](),
            target,
        }));
        if (offerStay) {
            items.push({ label: nls.localize('lightningflow/session/stay', 'Stay in this workspace'), description: nls.localize('lightningflow/session/stayHint', 'shared with other sessions; not asked again in this chat') });
        }
        const picked = await this.quick.showQuickPick(items, {
            title: nls.localize('lightningflow/session/chooseTitle', 'LightningAgent™ is about to write files. Continue in a new workspace?'),
            placeholder: nls.localize('lightningflow/session/choosePlaceholder', 'A new workspace is a plain folder with only the spec files the domain needs, no source code or git history; this window stays as it is.'),
        });
        return picked ? picked.target ?? 'stay' : undefined;
    }

    /** 建会话并在新窗口打开；失败时把后端原因弹给用户（空间不足拒建等） */
    async start(target: SessionTarget): Promise<SessionResult<{ path: string }>> {
        const root = await this.root();
        const r: SessionResult<{ path: string }> = root
            ? await this.service.create(root, target).catch(e => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }))
            : { ok: false, error: nls.localize('lightningflow/session/noWorkspace', 'No workspace is open.') };
        if (r.ok) {
            this.open(r.path);
        } else {
            const text = nls.localize('lightningflow/session/createFailed', 'Could not create a session workspace: {0}', r.error);
            if (r.limit) {
                // 活跃数到上限：直接给出「结束 / 丢弃」入口，名额释放后再建
                const end = nls.localize('lightningflow/session/endAction', 'End or Discard a Session…');
                this.messages.error(text, end).then(a => { if (a === end) { void this.pickExisting('end'); } });
            } else {
                this.messages.error(text);
            }
        }
        return r;
    }

    /** 新窗口打开会话目录。弹窗拦截器可能拦掉非用户手势里的 window.open，所以同时给一条带「Open」按钮的通知（点击是用户手势） */
    open(workspacePath: string): void {
        const url = sessionWindowUrl(window.location.origin, workspacePath);
        this.windows.openNewWindow(url);
        const open = nls.localize('lightningflow/session/openAction', 'Open');
        this.messages.info(nls.localize('lightningflow/session/opened', 'Session workspace {0} opened in a new window.', workspacePath), open)
            .then(a => a === open && this.windows.openNewWindow(url));
    }

    /** lightningflow.session.open：选目标域，建会话，新窗口打开 */
    async openNew(): Promise<void> {
        const root = await this.root();
        const s = root ? await this.service.status(root).catch(() => undefined) : undefined;
        if (!s?.repo) {
            this.messages.warn(nls.localize('lightningflow/session/notRepo', 'Session workspaces need an accel-dse repository (scripts/common/session.py) in the open workspace.'));
            return;
        }
        const target = await this.choose(false);
        if (target && target !== 'stay') {
            await this.start(target);
        }
    }

    /**
     * lightningflow.session.list（mode=open）：列出已有会话（名称 / 状态 / 大小 / 分支 / 最后活动），选中即在新窗口打开；
     * 进行中的会话行上有「结束」「丢弃」两个按钮。lightningflow.session.finish（mode=end）：只列进行中的会话，选中后再选结束 / 丢弃。
     */
    async pickExisting(mode: 'open' | 'end' = 'open'): Promise<void> {
        const root = await this.root();
        if (!root) {
            return;
        }
        const r = await this.service.list(root).catch(e => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }));
        if (!r.ok) {
            this.messages.error(nls.localize('lightningflow/session/listFailed', 'Could not list session workspaces: {0}', r.error));
            return;
        }
        const sessions = mode === 'end' ? r.sessions.filter(s => s.status === 'active') : r.sessions;
        if (!sessions.length) {
            this.messages.info(mode === 'end'
                ? nls.localize('lightningflow/session/noneActive', 'No active session workspaces.')
                : nls.localize('lightningflow/session/none', 'No session workspaces yet. "Continue in New Workspace" creates one.'));
            return;
        }
        const finishButton = { iconClass: 'codicon codicon-check', tooltip: nls.localize('lightningflow/session/finishButton', 'Finish (mark done)'), alwaysVisible: true };
        const discardButton = { iconClass: 'codicon codicon-trash', tooltip: nls.localize('lightningflow/session/discardButton', 'Discard (mark failed)'), alwaysVisible: true };
        const items: SessionItem[] = sessions.map(s => ({
            label: s.name, description: sessionDescription(s), detail: s.path, session: s,
            buttons: mode === 'open' && s.status === 'active' ? [finishButton, discardButton] : undefined,
        }));
        const picked = await this.quick.showQuickPick(items, {
            title: mode === 'end' ? nls.localize('lightningflow/session/endTitle', 'End or discard a session workspace') : nls.localize('lightningflow/session/listTitle', 'Session workspaces'),
            placeholder: mode === 'end' ? nls.localize('lightningflow/session/endPlaceholder', 'Pick the session to end or discard') : nls.localize('lightningflow/session/listPlaceholder', 'Pick one to open it in a new window'),
            matchOnDescription: true,
            matchOnDetail: true,
            onDidTriggerItemButton: async ctx => {
                const status: SessionFinishStatus = ctx.button === discardButton ? 'failed' : 'done';
                if (await this.end(root, (ctx.item as SessionItem).session, status)) {
                    ctx.removeItem();
                }
            },
        });
        if (!picked) {
            return;
        }
        if (mode === 'open') {
            this.open(picked.session.path);
            return;
        }
        const action = await this.quick.showQuickPick<EndItem>([
            { label: nls.localize('lightningflow/session/finishItem', 'Finish'), description: nls.localize('lightningflow/session/finishHint', 'mark done; the workspace is cleaned up after its retention period'), status: 'done' },
            { label: nls.localize('lightningflow/session/discardItem', 'Discard'), description: nls.localize('lightningflow/session/discardHint', 'mark failed; the workspace is cleaned up after its retention period'), status: 'failed' },
        ], { title: nls.localize('lightningflow/session/endWhat', 'End {0}', picked.session.name) });
        if (action) {
            await this.end(root, picked.session, action.status);
        }
    }

    /** 结束（done）/ 丢弃（failed）一个会话；成功返回 true。名额随之释放，目录由后端 gc 按保留期回收 */
    async end(root: string, session: SessionInfo, status: SessionFinishStatus): Promise<boolean> {
        const r = await this.service.finish(root, session.name, status).catch(e => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }));
        if (!r.ok) {
            this.messages.error(nls.localize('lightningflow/session/finishFailed', 'Could not end session workspace {0}: {1}', session.name, r.error));
            return false;
        }
        this.activity.markEnded(session.name);
        this.messages.info(status === 'done'
            ? nls.localize('lightningflow/session/finished', 'Session workspace {0} finished.', session.name)
            : nls.localize('lightningflow/session/discarded', 'Session workspace {0} discarded.', session.name));
        return true;
    }
}

/** 命令与聊天标签页标题栏的「在新工作区中继续」按钮 */
@injectable()
export class AgentSessionContribution implements CommandContribution, TabBarToolbarContribution {

    @inject(AgentSessionWorkspace)
    protected readonly sessions!: AgentSessionWorkspace;

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(
            { id: SESSION_OPEN_COMMAND, category: 'LightningPhi™', label: nls.localize('lightningflow/session/openCommand', 'Continue in New Workspace…') },
            { execute: () => this.sessions.openNew() });
        commands.registerCommand(
            { id: SESSION_LIST_COMMAND, category: 'LightningPhi™', label: nls.localize('lightningflow/session/listCommand', 'Open Session Workspace…') },
            { execute: () => this.sessions.pickExisting('open') });
        commands.registerCommand(
            { id: SESSION_FINISH_COMMAND, category: 'LightningPhi™', label: nls.localize('lightningflow/session/finishCommand', 'End or Discard Session Workspace…') },
            { execute: () => this.sessions.pickExisting('end') });
    }

    registerToolbarItems(registry: TabBarToolbarRegistry): void {
        registry.registerItem({
            id: `${SESSION_OPEN_COMMAND}.toolbar`, command: SESSION_OPEN_COMMAND, icon: 'codicon codicon-multiple-windows', priority: 20,
            tooltip: nls.localize('lightningflow/session/openCommand', 'Continue in New Workspace…'),
            isVisible: (w: unknown) => w instanceof AgentWorkspaceWidget,
        });
    }
}

/** 聊天工具调用的附加守卫（商业侧可选提供，如评分模式下读不到参考答案）：check 返回拒绝文本即不执行；filter 改写工具的返回 */
export interface ChatToolGuard {
    check(toolId: string, args: string): string | undefined;
    filter(toolId: string, result: unknown): unknown;
}

/** DI 符号：商业侧绑定一个能给出当前守卫的来源（可异步读环境）；公开版没有，工具调用只过写文件守卫 */
export const ChatToolGuardSource = Symbol('ChatToolGuardSource');
export interface ChatToolGuardSource {
    guard(): Promise<ChatToolGuard | undefined>;
}

/**
 * 聊天工具的统一包装点：写文件类工具（WRITE_TOOL_IDS）执行前过守卫；有附加守卫（ChatToolGuardSource，可选）时也先过它。
 * 只读问答不经过写文件的提示；写文件守卫的判定逻辑在 common/agent-session.ts。
 */
@injectable()
export class GuardedChatToolRequestService extends FrontendChatToolRequestService {

    @inject(AgentSessionWorkspace)
    protected readonly sessionWorkspace!: AgentSessionWorkspace;

    @inject(AgentSessionActivity)
    protected readonly activity!: AgentSessionActivity;

    @inject(ChatToolGuardSource) @optional()
    protected readonly guards?: ChatToolGuardSource;

    protected override toChatToolRequest(toolRequest: ToolRequest, request: MutableChatRequestModel): ToolRequest {
        const chatSessionId = request.session.rootSessionId ?? request.session.id;
        const isWrite = WRITE_TOOL_IDS.has(toolRequest.id);
        return super.toChatToolRequest({
            ...toolRequest,
            handler: async (args, ctx) => {
                this.activity.note();
                const extra = await this.guards?.guard();
                const refused = extra?.check(toolRequest.id, args);
                if (refused !== undefined) {
                    return refused;
                }
                const blocked = isWrite ? await this.sessionWorkspace.guard.check(chatSessionId, toolRequest.id) : undefined;
                if (blocked !== undefined) {
                    return blocked;
                }
                const result = await toolRequest.handler(args, ctx);
                return extra ? extra.filter(toolRequest.id, result) as typeof result : result;
            },
        }, request);
    }
}
