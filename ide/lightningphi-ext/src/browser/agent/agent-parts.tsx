import * as React from 'react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { Message, OpenerService, open } from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common/command';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { REQUIREMENT_GROUPS, formatValue, openCount, requirementGroupLabel } from '../../common/requirements';
import { MainAreaScopeService } from '../main-area-scope';
import { EmptyState, ListRow, Pane, PaneHint } from '../pane/pane';
import { AgentConnections, Health } from './agent-connections';
import { AgentSessions } from './agent-sessions';
import { RequirementsModel } from './requirements-model';
import { nls } from '@theia/core/lib/common/nls';
import { STATUS_ICON, STATUS_TITLE, localizeNodes } from './requirements-widget';

export const AGENT_CONTAINER_ID = 'lightningflow:agent';
export const AGENT_SESSIONS_PART_ID = 'lightningflow:agent-sessions';
export const AGENT_OUTLINE_PART_ID = 'lightningflow:agent-outline';
export const AGENT_CONNECTED_PART_ID = 'lightningflow:agent-connected';
export const AGENT_RUNS_PART_ID = 'lightningflow:agent-runs';
export const AGENT_FLOW_PART_ID = 'lightningflow:agent-flow';

/** 知识源的报错是后端给的英文；目录不存在这一条在装好的工作区里常见，换成界面语言 */
function knowledgeMessage(message: string | undefined): string | undefined {
    const missing = message && /^(.+) does not exist in the workspace$/.exec(message);
    return missing ? nls.localize('lightningflow/agent/knowledgeMissing', '{0} does not exist in the workspace', missing[1]) : message;
}

/**
 * LightningAgent 视图容器里的一个 section（和资源管理器同一机制）。任何一个 section 显示时，
 * 主区域切到 agent 范围并保证 Chat / Requirements 两个标签页在。
 */
export abstract class AgentPart extends ReactWidget {

    @inject(RequirementsModel)
    protected readonly model!: RequirementsModel;

    @inject(AgentSessions)
    protected readonly sessions!: AgentSessions;

    @inject(MainAreaScopeService)
    protected readonly scope!: MainAreaScopeService;

    @inject(OpenerService)
    protected readonly openerService!: OpenerService;

    protected abstract readonly partId: string;
    protected abstract readonly partLabel: string;

    @postConstruct()
    protected init(): void {
        this.id = this.partId;
        this.title.label = this.partLabel;
        this.title.caption = this.partLabel;
        this.addClass('lf-agent-part');
        this.toDispose.push(this.model.onDidChange(() => this.update()));
        this.update();
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        this.scope.enter('agent');
        this.sessions.showMain();
    }

    protected render(): React.ReactNode {
        return <Pane>{this.renderPart()}</Pane>;
    }

    protected abstract renderPart(): React.ReactNode;
}

@injectable()
export class AgentSessionsPart extends AgentPart {
    protected readonly partId = AGENT_SESSIONS_PART_ID;
    protected readonly partLabel = nls.localize('lightningflow/agent/sessions', 'Sessions');

    /** 标题栏的 + 按钮（pane-toolbar.ts） */
    create(): Promise<void> {
        return this.sessions.createInteractive();
    }

    refresh(): Promise<void> {
        return this.model.reload();
    }

    protected renderPart(): React.ReactNode {
        const m = this.model;
        if (!m.loaded) {
            return <PaneHint>{nls.localize('lightningflow/agent/loading', 'Loading…')}</PaneHint>;
        }
        if (!m.sessions.length) {
            return <EmptyState icon='codicon-comment-discussion'
                action={<button className='theia-button' onClick={() => this.sessions.createInteractive()}>{nls.localize('lightningflow/agent/newSession', 'New session')}</button>}>
                {localizeNodes(nls.localize('lightningflow/agent/sessionsEmpty', 'A session collects the requirements of one design ({0}).'), <code>requirements/*.req.json</code>)}</EmptyState>;
        }
        return <div className='lf-list'>
            {m.sessions.map(s => {
                const n = s.doc ? openCount(s.doc) : 0;
                return <ListRow key={s.slug} icon={s.error ? 'codicon-warning' : 'codicon-comment-discussion'}
                    label={s.doc?.name ?? s.slug} selected={s.slug === m.currentSlug}
                    detail={s.doc?.workload} title={s.error ?? s.uri.path.fsPath()}
                    meta={s.doc ? (n ? nls.localize('lightningflow/agent/openCount', '{0} open', n) : `${s.doc.items.length} ✓`) : nls.localize('lightningflow/agent/invalid', 'invalid')}
                    onClick={() => { m.select(s.slug); this.sessions.showMain(); }}
                    actions={<span className='codicon codicon-trash lf-icon-action' title={nls.localize('lightningflow/agent/deleteSession', 'Delete session')}
                        onClick={e => { e.stopPropagation(); this.sessions.removeInteractive(s.slug); }} />} />;
            })}
        </div>;
    }
}

@injectable()
export class AgentOutlinePart extends AgentPart {
    protected readonly partId = AGENT_OUTLINE_PART_ID;
    protected readonly partLabel = nls.localize('lightningflow/agent/requirements', 'Requirements');

    protected renderPart(): React.ReactNode {
        const doc = this.model.current?.doc;
        if (!doc) {
            return <PaneHint>{nls.localize('lightningflow/agent/noSessionSelected', 'No session selected.')}</PaneHint>;
        }
        if (!doc.items.length && !doc.open.length) {
            return <PaneHint>{nls.localize('lightningflow/agent/nothingRecorded', 'Nothing recorded yet. Describe the design to LightningAgent™; the items it proposes appear here once recorded.')}</PaneHint>;
        }
        const reveal = (id?: string) => {
            this.sessions.showMain(true).then(() => {
                if (id) {
                    const row = document.querySelector(`.lf-requirements [data-req="${CSS.escape(id)}"]`);
                    row?.scrollIntoView({ block: 'center' });
                    row?.classList.add('lf-req-flash');
                    setTimeout(() => row?.classList.remove('lf-req-flash'), 1200);
                }
            });
        };
        return <div className='lf-list'>
            {REQUIREMENT_GROUPS.map(g => {
                const items = doc.items.filter(i => i.group === g.id);
                if (!items.length) {
                    return undefined;
                }
                return <React.Fragment key={g.id}>
                    <div className='lf-agent-group'>{requirementGroupLabel(g.id)}</div>
                    {items.map(i => <ListRow key={i.id} icon={STATUS_ICON[i.status]} iconTitle={STATUS_TITLE[i.status]}
                        label={i.label || i.id} meta={formatValue(i)} title={`${i.id}${i.note ? ` — ${i.note}` : ''}`}
                        onClick={() => reveal(i.id)} />)}
                </React.Fragment>;
            })}
            {doc.open.length > 0 && <>
                <div className='lf-agent-group'>{nls.localize('lightningflow/agent/openQuestions', 'Open questions')}</div>
                {doc.open.map((q, n) => <ListRow key={n} icon={q.blocking ? 'codicon-error' : 'codicon-comment'} label={q.question || nls.localize('lightningflow/agent/emptyQuestion', '(empty)')}
                    title={q.question} onClick={() => reveal()} />)}
            </>}
        </div>;
    }
}

const HEALTH_TITLE: Record<Health, string> = {
    ok: nls.localize('lightningflow/agent/healthOk', 'Connected'),
    warn: nls.localize('lightningflow/agent/healthWarn', 'Needs attention'),
    error: nls.localize('lightningflow/agent/healthError', 'Not available'),
    off: nls.localize('lightningflow/agent/healthOff', 'Not running'),
};

@injectable()
export class AgentConnectedPart extends AgentPart {
    protected readonly partId = AGENT_CONNECTED_PART_ID;
    protected readonly partLabel = nls.localize('lightningflow/agent/connected', 'Connected');

    @inject(AgentConnections)
    protected readonly connections!: AgentConnections;

    @inject(CommandService)
    protected readonly commands!: CommandService;

    protected expanded = new Set<string>(['model', 'mcp', 'knowledge']);
    protected designAgent = false;

    @postConstruct()
    protected override init(): void {
        super.init();
        this.toDispose.push(this.connections.onDidChange(() => this.update()));
    }

    /** Design agent（Agent_EPDA）这一行：公开版没有；商业侧的子类（agent-parts-pro.tsx）覆盖 */
    protected renderDesignAgent(): React.ReactNode {
        return undefined;
    }

    refresh(): Promise<void> {
        return this.connections.refresh();
    }

    protected dot(h: Health): React.ReactNode {
        return <span className={`lf-agent-dot lf-agent-${h}`} title={HEALTH_TITLE[h]} />;
    }

    protected group(key: string, icon: string, label: string, summary: React.ReactNode, body: React.ReactNode, action?: React.ReactNode): React.ReactNode {
        const open = this.expanded.has(key);
        return <React.Fragment key={key}>
            <ListRow icon={icon} label={label} meta={summary} expanded={open} actions={action}
                onClick={() => { if (open) { this.expanded.delete(key); } else { this.expanded.add(key); } this.update(); }} />
            {open && body}
        </React.Fragment>;
    }

    protected renderPart(): React.ReactNode {
        const c = this.connections;
        const cfg = (title: string, cmd: string, args?: unknown) => <span className='codicon codicon-gear lf-icon-action' title={title}
            onClick={e => { e.stopPropagation(); this.commands.executeCommand(cmd, args); }} />;
        const running = c.servers.filter(s => s.health === 'ok').length;
        return <div className='lf-list'>
            {this.designAgent && this.renderDesignAgent()}
            {this.group('model', 'codicon-sparkle', nls.localize('lightningflow/agent/model', 'Model'), <>{this.dot(c.model.health)}{c.model.name ?? nls.localize('lightningflow/agent/none', 'none')}</>,
                <ListRow indent={1} icon='codicon-hubot' label={c.model.name ?? nls.localize('lightningflow/agent/noModel', 'No model')} detail={c.model.message}
                    title={c.model.id ?? c.model.message} badge={this.dot(c.model.health)} />,
                cfg(nls.localize('lightningflow/agent/configureModels', 'Configure models (AI settings)'), 'aiConfiguration:open'))}
            {this.group('skills', 'codicon-book', nls.localize('lightningflow/agent/skills', 'Skills'), `${c.skills.length}`,
                c.skills.length ? c.skills.map(s => <ListRow key={s.name} indent={1} icon='codicon-symbol-event' label={s.name}
                    title={`${s.description}\n${s.location}`} detail={s.description}
                    onClick={() => open(this.openerService, FileUri.create(s.location))} />)
                    : <PaneHint>{localizeNodes(nls.localize('lightningflow/agent/noSkills', 'No skills found. Skills are {0} folders (see the AI settings for the skill directories).'), <code>SKILL.md</code>)}</PaneHint>)}
            {this.group('mcp', 'codicon-plug', nls.localize('lightningflow/agent/mcpServers', 'MCP servers'), c.servers.length ? `${running}/${c.servers.length}` : '0',
                c.servers.length ? c.servers.map(s => <ListRow key={s.name} indent={1} icon='codicon-server-process' label={s.name}
                    detail={s.health === 'ok' ? nls.localize('lightningflow/agent/toolsCount', '{0} tools', s.tools) : s.status} title={s.error ?? s.status} badge={this.dot(s.health)}
                    actions={s.health === 'ok'
                        ? <span className='codicon codicon-debug-stop lf-icon-action' title={nls.localize('lightningflow/agent/stop', 'Stop')} onClick={e => { e.stopPropagation(); c.stopServer(s.name); }} />
                        : <span className='codicon codicon-play lf-icon-action' title={nls.localize('lightningflow/agent/start', 'Start')} onClick={e => { e.stopPropagation(); c.startServer(s.name); }} />} />)
                    : <PaneHint>{nls.localize('lightningflow/agent/noMcpServers', 'No MCP servers configured.')}</PaneHint>,
                cfg(nls.localize('lightningflow/agent/configureMcp', 'Configure MCP servers'), 'aiConfiguration:open'))}
            {this.group('knowledge', 'codicon-database', nls.localize('lightningflow/agent/knowledge', 'Knowledge'), `${c.knowledge.length}`,
                c.knowledge.length ? c.knowledge.map(k => <ListRow key={k.name} indent={1} icon={k.type === 'mcp' ? 'codicon-plug' : 'codicon-folder-library'}
                    label={k.name} detail={k.type === 'folder'
                        ? `${k.path}${k.docs !== undefined ? ` · ${nls.localize('lightningflow/agent/docsCount', '{0} docs', k.docs)}` : ''}${k.chunks ? ` · ${nls.localize('lightningflow/agent/passagesCount', '{0} passages', k.chunks)}` : ''}`
                        : `${nls.localize('lightningflow/agent/viaServer', 'via {0}', k.server)}${k.tool ? ` · ${k.tool}` : ''}`}
                    title={[k.description, knowledgeMessage(k.message), k.indexedAt && nls.localize('lightningflow/agent/indexedAt', 'Indexed {0} (keyword search, updated when files change)', new Date(k.indexedAt).toLocaleString())].filter(Boolean).join('\n')}
                    badge={this.dot(k.health)} />)
                    : <PaneHint>{nls.localize('lightningflow/agent/noKnowledge', 'No knowledge sources configured.')}</PaneHint>,
                cfg(nls.localize('lightningflow/agent/configureKnowledge', 'Configure knowledge sources'), 'preferences:open', 'lightningflow.agent.knowledge'))}
            {c.loading && <PaneHint>{nls.localize('lightningflow/agent/checking', 'Checking…')}</PaneHint>}
        </div>;
    }
}
