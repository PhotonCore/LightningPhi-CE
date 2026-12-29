import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { ChatViewWidget } from '@theia/ai-chat-ui/lib/browser/chat-view-widget';
import { ChatViewTreeWidget } from '@theia/ai-chat-ui/lib/browser/chat-tree-view/chat-view-tree-widget';
import { AIChatInputWidget } from '@theia/ai-chat-ui/lib/browser/chat-input-widget';
import { CHAT_VIEW_LANGUAGE_EXTENSION } from '@theia/ai-chat-ui/lib/browser/chat-view-language-contribution';
import URI from '@theia/core/lib/common/uri';
import { ChatAgentLocation, ChatAgentService, ChatSession } from '@theia/ai-chat/lib/common';
import { Message, codicon } from '@theia/core/lib/browser';
import { Disposable } from '@theia/core/lib/common/disposable';
import { LIGHTNING_AGENT_ID } from './lightning-agent';
import { RequirementsModel } from './requirements-model';
import { nls } from '@theia/core/lib/common/nls';
import { PanelLayout } from '@theia/core/shared/@lumino/widgets';
import { ChipContextModel } from '../pane/chip-context';
import { AgentChipsBar } from './agent-chips-bar';

/**
 * 聊天输入框：Theia 的输入框用固定的内存资源 `ai-chat:/input.<ext>`，第二个实例会撞名；
 * 换一个地址（扩展名不变，补全和语言支持照旧）
 */
@injectable()
export class AgentChatInputWidget extends AIChatInputWidget {
    override getResourceUri(): URI {
        return new URI(`ai-chat:/lightningagent-input.${CHAT_VIEW_LANGUAGE_EXTENSION}`);
    }

    /** 输入框默认 5 行高（CSS 最小高度），编辑器只有内容那么高：点下面的空白处也把光标放进编辑器 */
    protected override onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        const onDown = (e: MouseEvent) => {
            const box = e.target as HTMLElement;
            if (box.classList?.contains('theia-ChatInput-Editor')) {
                e.preventDefault();
                const editor = this.editorRef?.getControl();
                editor?.focus();
                const last = editor?.getModel()?.getLineCount();
                if (editor && last) {
                    editor.setPosition({ lineNumber: last, column: editor.getModel()!.getLineMaxColumn(last) });
                }
            }
        };
        this.node.addEventListener('mousedown', onDown, true);
        this.toDispose.push(Disposable.create(() => this.node.removeEventListener('mousedown', onDown, true)));
    }
}

/**
 * 聊天记录区：还没有消息时不显示 Theia 的欢迎页（Get Started with AI、历史会话列表），
 * 只一句话说明怎么开始；历史会话由左侧 Sessions 管理
 */
@injectable()
export class AgentChatTreeWidget extends ChatViewTreeWidget {
    protected override renderWelcomeMessage(): React.ReactNode {
        return <div className='lf-agent-chat-empty'>
            {nls.localize('lightningflow/agent/chatEmpty', 'Describe the design you want to build: workload, targets and constraints. LightningAgent™ asks follow-up questions and proposes requirements in the table on the right for you to accept.')}
        </div>;
    }
}

/**
 * LightningAgent 视图主区域的 Chat 标签页：复用 Theia AI 的聊天部件（消息渲染、工具调用、输入框），
 * 但不跟随全局的「当前会话」——每个需求会话有自己的聊天会话，固定用 LightningAgent。
 * 顶栏的通用 AI Chat 不受影响：这里建会话时 Theia 会把它设成当前会话，建完立刻切回去。
 */
@injectable()
export class AgentChatWidget extends ChatViewWidget {

    static readonly AGENT_CHAT_ID = 'lightningflow:agent-chat';

    @inject(ChatAgentService)
    protected readonly chatAgents!: ChatAgentService;

    @inject(RequirementsModel)
    protected readonly requirements!: RequirementsModel;

    @inject(ChipContextModel)
    protected readonly chipContext!: ChipContextModel;

    /** 需求会话 → 聊天会话（聊天记录只在这次打开 IDE 期间保留；需求本身在 .req.json 里） */
    protected readonly sessions = new Map<string, ChatSession>();

    @postConstruct()
    protected override init(): void {
        const previous = this.chatService.getActiveSession();
        super.init();
        // 父类 init 建了一个通用会话：不用它
        const scratch = this.chatSession;
        this.id = AgentChatWidget.AGENT_CHAT_ID;
        this.title.label = nls.localize('lightningflow/agent/chat', 'Chat');
        this.title.caption = nls.localize('lightningflow/agent/chatCaption', 'Chat with LightningAgent™');
        this.title.iconClass = codicon('comment-discussion');
        this.title.closable = false;
        this.addClass('lf-agent-chat');
        // 顶部只读行：当前芯片的 PDK 与 Change…（chips.json 由 “Choose Chips and PDK…” 对话框写，这里只读）
        const bar = new AgentChipsBar(this.chipContext);
        this.toDispose.push(bar);
        (this.layout as PanelLayout).insertWidget(0, bar);
        this.bindTo(this.requirements.currentSlug);
        this.requirements.sendToChat = (sessionId, text) => {
            if (this.chatSession.id === sessionId) {
                this.onQuery(text);
            } else {
                this.chatService.sendRequest(sessionId, { text });
            }
        };
        this.chatService.deleteSession(scratch.id).catch(() => undefined);
        this.restoreActive(previous);
        this.toDispose.push(this.requirements.onDidChange(() => this.bindTo(this.requirements.currentSlug)));
    }

    /** 以用户身份往当前需求会话的聊天里发一句话（Home 的 Create new design 用） */
    send(text: string): void {
        this.bindTo(this.requirements.currentSlug);
        this.onQuery(text);
    }

    /** 不跟随全局当前会话；只保留「编辑后重发」 */
    protected override initListeners(): void {
        this.toDispose.push(this.treeWidget.onDidSubmitEdit(request => this.onQuery(request)));
    }

    protected bindTo(slug: string | undefined): void {
        const key = slug ?? '';
        let session = this.sessions.get(key);
        if (session && this.chatSession === session) {
            return;
        }
        if (!session) {
            const previous = this.chatService.getActiveSession();
            session = this.chatService.createSession(ChatAgentLocation.Panel, { focus: false }, this.chatAgents.getAgent(LIGHTNING_AGENT_ID));
            this.sessions.set(key, session);
            this.requirements.linkChat(session.id, slug);
            this.restoreActive(previous);
        }
        this.chatSession = session;
        this.treeWidget.trackChatModel(session.model);
        this.inputWidget.chatModel = session.model;
        this.inputWidget.pinnedAgent = session.pinnedAgent;
        this.update();
    }

    protected restoreActive(previous: ChatSession | undefined): void {
        if (previous && this.chatService.getSession(previous.id)) {
            this.chatService.setActiveSession(previous.id, { focus: false });
        }
    }
}
