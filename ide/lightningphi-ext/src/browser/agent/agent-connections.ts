import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import { Emitter } from '@theia/core/lib/common/event';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { FrontendLanguageModelRegistry, LanguageModelRegistry } from '@theia/ai-core';
import { SkillService } from '@theia/ai-core/lib/browser/skill-service';
import { MCPFrontendNotificationService, MCPFrontendService, MCPServerStatus } from '@theia/ai-mcp/lib/common/mcp-server-manager';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { backendFsPath } from '../backend-fs-path';
import { LIGHTNING_AGENT_ID } from './lightning-agent';
import { nls } from '@theia/core/lib/common/nls';

import { KNOWLEDGE_PREF, KnowledgeService, KnowledgeSource } from '../../common/knowledge-protocol';
import { agentPreferenceSchema, createAgentPreferenceSchema } from '../../common/agent-preference-schema';
export { KNOWLEDGE_PREF, KnowledgeSource };

export { agentPreferenceSchema, createAgentPreferenceSchema };

export type Health = 'ok' | 'warn' | 'error' | 'off';

export interface ModelInfo { id?: string; name?: string; health: Health; message?: string }
export interface SkillInfo { name: string; description: string; location: string }
export interface McpInfo { name: string; status?: string; health: Health; tools: number; error?: string }
export interface KnowledgeInfo extends KnowledgeSource { health: Health; docs?: number; chunks?: number; indexedAt?: string; message?: string }

/**
 * LightningAgent 侧栏 Connected 分节的数据：agent 用的语言模型、skills（SKILL.md）、MCP 服务、知识库。
 * 模型 / skills / MCP 读 Theia AI 自己的服务（状态如实反映），知识库读设置项。
 */
@injectable()
export class AgentConnections {

    @inject(LanguageModelRegistry)
    protected readonly models!: FrontendLanguageModelRegistry;

    @inject(SkillService) @optional()
    protected readonly skillService: SkillService | undefined;

    @inject(MCPFrontendService) @optional()
    protected readonly mcp: MCPFrontendService | undefined;

    @inject(MCPFrontendNotificationService) @optional()
    protected readonly mcpNotifications: MCPFrontendNotificationService | undefined;

    @inject(PreferenceService)
    protected readonly preferences!: PreferenceService;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    @inject(KnowledgeService)
    protected readonly knowledgeService!: KnowledgeService;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange = this.onDidChangeEmitter.event;

    model: ModelInfo = { health: 'off' };
    skills: SkillInfo[] = [];
    servers: McpInfo[] = [];
    knowledge: KnowledgeInfo[] = [];
    loading = false;
    protected timer: number | undefined;

    @postConstruct()
    protected init(): void {
        this.models.onChange(() => this.schedule());
        this.skillService?.onSkillsChanged(() => this.schedule());
        this.mcpNotifications?.onDidUpdateMCPServers(() => this.schedule());
        this.preferences.onPreferenceChanged(e => {
            if (e.preferenceName === KNOWLEDGE_PREF || e.preferenceName.startsWith('ai-features')) {
                this.schedule();
            }
        });
        this.workspace.onWorkspaceChanged(() => this.schedule());
        this.refresh();
    }

    protected schedule(): void {
        window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => this.refresh(), 300);
    }

    async refresh(): Promise<void> {
        this.loading = true;
        this.onDidChangeEmitter.fire();
        await Promise.all([this.readModel(), this.readSkills(), this.readMcp()]);
        await this.readKnowledge();
        this.loading = false;
        this.onDidChangeEmitter.fire();
    }

    async startServer(name: string): Promise<void> {
        await this.mcp?.startServerInteractive(name);
        await this.refresh();
    }

    async stopServer(name: string): Promise<void> {
        await this.mcp?.stopServer(name);
        await this.refresh();
    }

    protected async readModel(): Promise<void> {
        try {
            const m = await this.models.selectLanguageModel({ agent: LIGHTNING_AGENT_ID, purpose: 'chat', identifier: 'default/universal' });
            this.model = !m ? { health: 'error', message: nls.localize('lightningflow/agent/noModelConfigured', 'No language model is configured for LightningAgent™.') }
                : { id: m.id, name: m.name ?? m.id, health: m.status?.status === 'unavailable' ? 'error' : 'ok', message: m.status?.message };
        } catch (e) {
            this.model = { health: 'error', message: e instanceof Error ? e.message : String(e) };
        }
    }

    protected async readSkills(): Promise<void> {
        if (!this.skillService) {
            this.skills = [];
            return;
        }
        await this.skillService.ready.catch(() => undefined);
        this.skills = this.skillService.getSkills().map(s => ({ name: s.qualifiedName ?? s.name, description: s.description, location: s.location }))
            .sort((a, b) => a.name.localeCompare(b.name));
    }

    protected async readMcp(): Promise<void> {
        if (!this.mcp) {
            this.servers = [];
            return;
        }
        try {
            const names = await this.mcp.getServerNames();
            this.servers = await Promise.all(names.map(async name => {
                const d = await this.mcp!.getServerDescription(name);
                const status = d?.status;
                const running = status === MCPServerStatus.Running || status === MCPServerStatus.Connected;
                const health: Health = running ? 'ok' : status === MCPServerStatus.Errored ? 'error'
                    : status === MCPServerStatus.AuthenticationRequired || status === MCPServerStatus.Starting || status === MCPServerStatus.Connecting ? 'warn' : 'off';
                return { name, status, health, tools: d?.tools?.length ?? 0, error: d?.error };
            }));
        } catch (e) {
            this.servers = [];
        }
    }

    protected async readKnowledge(): Promise<void> {
        const sources = this.preferences.get<KnowledgeSource[]>(KNOWLEDGE_PREF, []) ?? [];
        const root = (await this.workspace.roots)[0]?.resource;
        this.knowledge = await Promise.all(sources.filter(s => s && s.name).map(async (s): Promise<KnowledgeInfo> => {
            if (s.type === 'mcp') {
                const server = this.servers.find(x => x.name === s.server);
                return !server ? { ...s, health: 'error', message: nls.localize('lightningflow/agent/mcpServerNotConfigured', 'MCP server "{0}" is not configured', s.server ?? '') }
                    : { ...s, health: server.health, message: server.status };
            }
            if (!root || !s.path) {
                return { ...s, health: 'error', message: nls.localize('lightningflow/agent/noWorkspaceFolder', 'No workspace folder') };
            }
            try {
                // 内置索引（ P4）：建立 / 刷新索引，显示文档数和段落数
                const [st] = await this.knowledgeService.index(backendFsPath(root), [{ name: s.name, path: s.path, extensions: s.extensions }]);
                return st.error ? { ...s, health: 'error', message: st.error }
                    : { ...s, health: st.docs ? 'ok' : 'warn', docs: st.docs, chunks: st.chunks, indexedAt: st.indexedAt,
                        message: st.docs ? undefined : nls.localize('lightningflow/agent/noDocumentsFound', 'No documents found') };
            } catch (e) {
                return { ...s, health: 'error', message: e instanceof Error ? e.message : String(e) };
            }
        }));
    }
}
