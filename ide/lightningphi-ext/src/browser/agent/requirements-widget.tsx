import * as React from 'react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { OpenerService, open } from '@theia/core/lib/browser';
import {
    REQUIREMENT_GROUPS, REQUIREMENT_OPS, requirementGroupLabel, RequirementGroup, RequirementItem, RequirementStatus, RequirementsDoc, formatValue, openCount,
} from '../../common/requirements';
import { FlowPlan, MissingInput, StepDiagnosis, UsesMismatch, diagnosePlan } from '../../common/flow-plan';
import { ReqIssue, ReqKey, canConfirm, confirmIssues, itemFromKey, itemProblems, lookupKey, searchKeys, validateItem } from '../../common/requirement-vocab';
import { ProcessPlanChip, confirmBlockers } from '../../common/process-plan';
import { ChipContextModel } from '../pane/chip-context';
import { contextLine } from '../../common/chip-process-view';
import { UserQuote } from './user-quote';
import { RequirementsModel, RequirementsSession } from './requirements-model';
import { designAgentAvailable } from '../ai/platform-model-info';
import { AgentSessions } from './agent-sessions';
import { nls } from '@theia/core/lib/common/nls';
import { fitsUiLanguage } from '../../common/ui-text';

/**
 * 把翻译后的句子里的 {0}、{1}… 换成 React 节点（句子里夹着 <code> 等元素时用，整句一起翻译、语序由译文决定）
 */
export function localizeNodes(text: string, ...nodes: React.ReactNode[]): React.ReactNode[] {
    return text.split(/(\{\d+\})/).map((part, i) => {
        const m = /^\{(\d+)\}$/.exec(part);
        return <React.Fragment key={i}>{m ? nodes[Number(m[1])] : part}</React.Fragment>;
    });
}

const STATUS_NEXT: Record<RequirementStatus, RequirementStatus> = { open: 'proposed', proposed: 'confirmed', confirmed: 'open' };
export const STATUS_ICON: Record<RequirementStatus, string> = { confirmed: 'codicon-pass-filled', proposed: 'codicon-question', open: 'codicon-circle-large-outline' };
/** 筛选按钮上的状态名（英文即状态值本身） */
const statusChip = (st: RequirementStatus): string => ({
    confirmed: nls.localize('lightningflow/agent/chipConfirmed', 'confirmed'),
    proposed: nls.localize('lightningflow/agent/chipProposed', 'proposed'),
    open: nls.localize('lightningflow/agent/chipOpen', 'open')
})[st];
export const STATUS_TITLE: Record<RequirementStatus, string> = {
    confirmed: nls.localize('lightningflow/agent/statusConfirmed', 'Confirmed'),
    proposed: nls.localize('lightningflow/agent/statusProposed', 'Proposed, not confirmed yet'),
    open: nls.localize('lightningflow/agent/statusOpen', 'Open: needed, value not decided'),
};

/**
 * LightningAgent 主区域的 Requirements 标签页：当前需求会话的结构化表，按组；每格直接改，失焦即写回 .req.json。
 * 状态图标点一下轮换 open → proposed → confirmed。
 */
@injectable()
export class RequirementsWidget extends ReactWidget {

    static readonly ID = 'lightningflow:agent-requirements';

    @inject(RequirementsModel)
    protected readonly model!: RequirementsModel;

    @inject(OpenerService)
    protected readonly openerService!: OpenerService;

    @inject(AgentSessions)
    protected readonly sessions!: AgentSessions;

    /** 改过 key 的行：旧 key → 新 key */
    protected readonly renamed = new Map<string, string>();
    /** 刚加的行：渲染后聚焦它的名字格 */
    protected focusId: string | undefined;

    @inject(ChipContextModel)
    protected readonly chipContext!: ChipContextModel;

    protected designAgent = false;
    /** 手工添加：组标题旁 + 打开的键选择器（组 + 搜索词） */
    protected picker: { group: RequirementGroup; query: string } | undefined;
    /** 按状态过滤：空 = 全部 */
    protected statusFilter = new Set<RequirementStatus>();
    /** 用户手动折叠 / 展开过的组；没动过的组条目多时默认折叠 */
    protected readonly folded = new Map<RequirementGroup, boolean>();
    /** 想置为 confirmed 但有错的行 */
    protected blocked = new Set<string>();
    /** 工艺确认失败的原因（按芯片名；成功或重新提议后清掉） */
    protected processErrors = new Map<string, string>();
    protected processBusy = new Set<string>();

    @postConstruct()
    protected init(): void {
        designAgentAvailable().then(v => { this.designAgent = v; this.update(); });
        this.id = RequirementsWidget.ID;
        this.title.label = nls.localize('lightningflow/agent/requirements', 'Requirements');
        this.title.caption = nls.localize('lightningflow/agent/requirementsCaption', 'Design requirements and constraints of the current session');
        this.title.iconClass = 'codicon codicon-checklist';
        this.title.closable = false;
        this.addClass('lf-requirements');
        this.toDispose.push(this.model.onDidChange(() => this.update()));
        this.toDispose.push(this.chipContext.onDidChange(() => this.update()));
        this.update();
    }

    protected override onUpdateRequest(msg: import('@theia/core/shared/@lumino/messaging').Message): void {
        super.onUpdateRequest(msg);
        if (this.focusId) {
            const id = this.focusId;
            this.focusId = undefined;
            requestAnimationFrame(() => (this.node.querySelector(`[data-req="${CSS.escape(id)}"] input`) as HTMLInputElement | null)?.focus());
        }
    }

    protected render(): React.ReactNode {
        if (!this.model.loaded) {
            return <div className='lf-dse-empty'>{nls.localize('lightningflow/agent/loading', 'Loading…')}</div>;
        }
        const s = this.model.current;
        if (!s) {
            return <div className='lf-req-empty'>
                <h3><span className='codicon codicon-checklist' /> {nls.localize('lightningflow/agent/noSession', 'No requirements session')}</h3>
                <p>{localizeNodes(nls.localize('lightningflow/agent/noSessionHint', 'A session collects the requirements and constraints of one design, in {0}. Describe the design to LightningAgent™ in the chat on the left; the items it proposes appear here for you to accept.'), <code>requirements/&lt;name&gt;.req.json</code>)}</p>
                <button className='theia-button' onClick={() => this.sessions.createInteractive()}>
                    <span className='codicon codicon-add' /> {nls.localize('lightningflow/agent/newSession', 'New session')}</button>
            </div>;
        }
        if (!s.doc) {
            return <div className='lf-req-empty'><p className='lf-error'>{s.uri.path.base}: {s.error}</p>
                <button className='theia-button secondary' onClick={() => open(this.openerService, s.uri)}>{nls.localize('lightningflow/agent/openFile', 'Open file')}</button></div>;
        }
        const doc = s.doc;
        const lastRun = doc.runs?.[doc.runs.length - 1];
        return <div className='lf-req-page'>
            <div className='lf-req-header'>
                <input className='theia-input lf-req-name' defaultValue={doc.name} key={`name-${s.slug}`} title={nls.localize('lightningflow/agent/sessionName', 'Session name')}
                    onBlur={e => { const v = e.currentTarget.value.trim(); if (v && v !== doc.name) { this.model.edit(d => { d.name = v; }); } }} />
                {this.sessions.dseAvailable && <label className='lf-req-workload'>{nls.localize('lightningflow/agent/workloadField', 'workload')}
                    <input className='theia-input' defaultValue={doc.workload ?? ''} key={`wl-${s.slug}-${doc.workload ?? ''}`} placeholder={nls.localize('lightningflow/agent/newSessionPlaceholder', 'e.g. {0}', 'nn-v1')}
                        onBlur={e => { const v = e.currentTarget.value.trim() || undefined; if (v !== doc.workload) { this.model.edit(d => { d.workload = v; }); } }} />
                </label>}
                <span className='lf-muted'>{nls.localize('lightningflow/agent/itemsOpenCount', '{0} items · {1} open', doc.items.length, openCount(doc))}</span>
                <span className='lf-grow' />
                <a className='lf-link' title={s.uri.path.fsPath()} onClick={() => open(this.openerService, s.uri)}>{s.uri.path.base}</a>
                <a className='lf-link' onClick={() => open(this.openerService, s.uri.parent.resolve(`${s.slug}.md`))}>.md</a>
            </div>
            {this.renderProblems(s)}
            {this.renderFilter(doc)}
            <div className='lf-req-body'>
                {REQUIREMENT_GROUPS.map(g => this.renderGroup(doc, g.id, requirementGroupLabel(g.id)))}
                {this.renderProcess(doc, s.slug)}
                {this.renderOpen(doc)}
                {this.renderPlan(s.plan)}
            </div>
            {this.sessions.dseAvailable && <div className='lf-req-footer'>
                <button className='theia-button' disabled={!doc.items.some(i => i.status === 'confirmed')} onClick={() => this.sessions.sendToDse()}
                    title={nls.localize('lightningflow/agent/sendToDseTooltip2', 'Preview and write the confirmed constraints / platform items into the DSE exploration spec')}>
                    {nls.localize('lightningflow/agent/sendToDse', 'Send to LightningDSE™')} <span className='codicon codicon-arrow-right' /></button>
                <span className='lf-muted'>{doc.handoff
                    ? nls.localize('lightningflow/agent/handoffLast', 'Last sent to {0} · {1}', doc.handoff.spec, new Date(doc.handoff.at).toLocaleString())
                    : nls.localize('lightningflow/agent/sendToDseHint', 'Confirmed items go to the DSE exploration spec: constraints, platform, workload.')}</span>
            </div>}
            {this.designAgent && this.sessions.epdaAvailable && <div className='lf-req-footer'>
                <button className='theia-button' disabled={!doc.items.some(i => i.status === 'confirmed')} onClick={() => this.sessions.sendToEpda(s.slug)}
                    title={nls.localize('lightningflow/epda/sendTooltip', 'Preview and start a multi-agent design run (Agent_EPDA) from the confirmed requirements')}>
                    {nls.localize('lightningflow/epda/send', 'Send to Agent_EPDA')} <span className='codicon codicon-rocket' /></button>
                {lastRun
                    ? <a className='lf-link' onClick={() => this.sessions.openRun(lastRun.run_id)}>{nls.localize('lightningflow/epda/lastRun', 'Last design run · {0}{1}', new Date(lastRun.at).toLocaleString(), lastRun.status ? ` · ${lastRun.status}` : '')}</a>
                    : <span className='lf-muted'>{nls.localize('lightningflow/epda/sendHint', 'Photonic / electro-optic design: confirmed items go to a design run.')}</span>}
            </div>}
        </div>;
    }

    protected renderProblems(s: RequirementsSession): React.ReactNode {
        const problems = s.problems ?? itemProblems(s.doc!.items);
        if (!problems.length) {
            return undefined;
        }
        return <div className='lf-req-problems' data-req-problems={problems.length} role='alert'>
            <div className='lf-error'><span className='codicon codicon-warning' /> {nls.localize('lightningflow/agent/fileProblems', '{0} problems in this requirements file; items with a problem are not used by the flow until fixed.', problems.length)}</div>
            <ul>{problems.map((p, n) => <li key={n} data-req-problem={p.id ?? ''}>{p.id && <code>{p.id}</code>} {p.message}</li>)}</ul>
        </div>;
    }

    protected renderFilter(doc: RequirementsDoc): React.ReactNode {
        const statuses: RequirementStatus[] = ['confirmed', 'proposed', 'open'];
        return <div className='lf-req-filter' data-req-filter>
            <span className='lf-muted'>{nls.localize('lightningflow/agent/filterStatus', 'Show')}</span>
            {statuses.map(st => <button key={st} data-req-filter-status={st} className={`theia-button secondary lf-req-chip${this.statusFilter.has(st) ? ' lf-active' : ''}`}
                aria-pressed={this.statusFilter.has(st)} title={STATUS_TITLE[st]}
                onClick={() => { this.statusFilter.has(st) ? this.statusFilter.delete(st) : this.statusFilter.add(st); this.update(); }}>
                <span className={`codicon ${STATUS_ICON[st]}`} /> {statusChip(st)} {doc.items.filter(i => i.status === st).length}</button>)}
        </div>;
    }

    protected renderGroup(doc: RequirementsDoc, group: RequirementGroup, label: string): React.ReactNode {
        const all = doc.items.filter(i => i.group === group);
        const items = this.statusFilter.size ? all.filter(i => this.statusFilter.has(i.status)) : all;
        const isFolded = this.folded.get(group) ?? all.length > 8;
        const filtered = this.statusFilter.size > 0;
        return <section key={group} className='lf-req-group' data-req-group={group}>
            <div className='lf-req-group-head'>
                <span className={`codicon ${isFolded ? 'codicon-chevron-right' : 'codicon-chevron-down'} lf-icon-action`} data-req-fold={group}
                    title={isFolded ? nls.localize('lightningflow/agent/expandGroup', 'Expand') : nls.localize('lightningflow/agent/collapseGroup', 'Collapse')}
                    onClick={() => { this.folded.set(group, !isFolded); this.update(); }} />
                <span>{label}</span>
                <span className='lf-muted'>{filtered && items.length !== all.length ? `${items.length} / ${all.length}` : all.length || ''}</span>
                <span className='codicon codicon-add lf-icon-action' data-req-add={group} title={nls.localize('lightningflow/agent/addRequirement', 'Add a {0} requirement', label.toLowerCase())}
                    onClick={() => { this.picker = this.picker?.group === group ? undefined : { group, query: '' }; this.folded.set(group, false); this.update(); }} />
            </div>
            {this.picker?.group === group && this.renderPicker(doc, group)}
            {!isFolded && items.length > 0 && <table className='lf-req-table'>
                <tbody>{items.map(i => this.renderItem(i))}</tbody>
            </table>}
        </section>;
    }

    /** 选键：可搜索的词表列表；也可以自定义键（标出不会被任何环节使用） */
    protected renderPicker(doc: RequirementsDoc, group: RequirementGroup): React.ReactNode {
        const query = this.picker!.query;
        const keys = searchKeys(query, group).filter(k => !doc.items.some(i => i.id === k.id));
        const custom = query.trim();
        const customTaken = custom && (lookupKey(custom) !== undefined || doc.items.some(i => i.id === custom));
        return <div className='lf-req-picker' data-req-picker={group}>
            <input className='theia-input' autoFocus placeholder={(fitsUiLanguage('中') ? nls.localize('lightningflow/agent/searchKeys', 'Search keys by name, id or Chinese name') : nls.localize('lightningflow/agent/searchKeysEn', 'Search keys by name or id'))} value={query}
                data-req-picker-search onChange={e => { this.picker = { group, query: e.currentTarget.value }; this.update(); }}
                onKeyDown={e => { if (e.key === 'Escape') { this.picker = undefined; this.update(); } }} />
            <ul role='listbox'>
                {keys.map(k => <li key={k.id} role='option' data-req-key-option={k.id} title={k.labelZh} onClick={() => this.pickKey(doc, k)}>
                    <b>{k.label}</b> <code>{k.id}</code>{k.labelZh && fitsUiLanguage(k.labelZh) && <span className='lf-muted'> {k.labelZh}</span>}
                    <span className='lf-muted'> {[k.unit, k.type === 'enum' ? (k.values ?? []).join(' | ') : k.type, k.flow ? `→ ${k.flow.param} (${k.flow.stage})` : undefined].filter(Boolean).join(' · ')}</span>
                </li>)}
                {!keys.length && <li className='lf-muted'>{nls.localize('lightningflow/agent/noKeyMatch', 'No listed key matches.')}</li>}
                <li role='option' data-req-key-option='__custom__' className={customTaken ? 'lf-disabled' : ''} onClick={() => !customTaken && this.pickCustom(doc, group, custom)}>
                    <span className='codicon codicon-edit' /> {custom && !customTaken
                        ? nls.localize('lightningflow/agent/useCustomKey', 'Use "{0}" as a custom key — not used by any stage', custom)
                        : nls.localize('lightningflow/agent/customKey', 'Custom key… (type a new key above) — not used by any stage')}
                </li>
            </ul>
        </div>;
    }

    protected pickKey(doc: RequirementsDoc, k: ReqKey): void {
        this.picker = undefined;
        this.focusId = k.id;
        this.model.upsertItem({ ...itemFromKey(k), status: 'open', source: { kind: 'manual', at: new Date().toISOString() } });
    }

    protected pickCustom(doc: RequirementsDoc, group: RequirementGroup, key: string): void {
        this.picker = undefined;
        let id = key;
        if (!id) {
            id = `${group}_${doc.items.filter(i => i.group === group).length + 1}`;
            while (doc.items.some(i => i.id === id)) {
                id += '_';
            }
        }
        this.focusId = id;
        this.model.upsertItem({ id, group, status: 'open', op: '=', source: { kind: 'manual', at: new Date().toISOString() } });
    }

    protected renderItem(i: RequirementItem): React.ReactNode {
        // 连着改几格时，这一行渲染时的 i 已经旧了：每次都在模型里最新的那一行上改（key 改过名就跟着新名字找）
        const save = (patch: Partial<RequirementItem>) => {
            let id = i.id;
            while (this.renamed.has(id)) {
                id = this.renamed.get(id)!;
            }
            const cur = this.model.current?.doc?.items.find(x => x.id === id);
            if (!cur) {
                return;
            }
            const next: RequirementItem = { ...cur, ...patch, source: { kind: 'manual', at: new Date().toISOString() } };
            delete next.quote_unverified;
            // 换成词表里的键：名称、单位、比较符缺什么补什么（已有的不动）
            const known = patch.id !== undefined ? lookupKey(patch.id) : undefined;
            if (known) {
                const f = itemFromKey(known);
                next.label = next.label || f.label;
                next.unit = next.unit || f.unit;
                if (!cur.op || cur.op === '=') {
                    next.op = f.op;
                }
            }
            if (patch.status === 'confirmed' && !canConfirm(next)) {
                this.blocked.add(cur.id);
                this.update();
                return;
            }
            this.blocked.delete(cur.id);
            if (next.id !== id) {
                this.renamed.set(id, next.id);
            }
            this.model.upsertItem(next, id);
        };
        const text = (field: 'id' | 'label' | 'unit' | 'note', placeholder: string, cls = '') =>
            <input className={`theia-input ${cls}`} defaultValue={i[field] ?? ''} placeholder={placeholder}
                onBlur={e => {
                    const v = e.currentTarget.value.trim();
                    if (v !== (i[field] ?? '') && (field !== 'id' || v)) {
                        save({ [field]: v || undefined });
                    }
                }} />;
        const issues = validateItem(i);
        const errs = (field: ReqIssue['field']) => issues.filter(x => x.field === field).map((x, n) => <div key={n} className='lf-req-err' data-req-error={field} role='alert'>{x.message}</div>);
        const k = lookupKey(i.id);
        const flow = k?.flow;
        const blockedNow = this.blocked.has(i.id) && i.status !== 'confirmed';
        const confirmProblems = blockedNow ? confirmIssues(i).filter(x => !issues.includes(x)) : [];
        const valueText = i.value === undefined || i.value === null ? '' : String(i.value);
        const valueControl = k?.type === 'enum' && !issues.some(x => x.field === 'value' && valueText !== '')
            ? <select className='theia-select' value={valueText} data-req-value-select
                onChange={e => save({ value: e.currentTarget.value || undefined })}>
                <option value=''>—</option>
                {(k.values ?? []).map(v => <option key={v} value={v}>{v}</option>)}
            </select>
            : <input className='theia-input' defaultValue={valueText} key={`v-${i.id}-${valueText}`} placeholder={nls.localize('lightningflow/agent/valuePlaceholder', 'value')}
                inputMode={k && (k.type === 'int' || k.type === 'float') ? 'decimal' : undefined} aria-invalid={issues.some(x => x.field === 'value')}
                onBlur={e => {
                    const raw = e.currentTarget.value.trim();
                    const v = raw === '' ? undefined : /^-?\d+(\.\d+)?(e-?\d+)?$/i.test(raw) ? Number(raw) : raw;
                    if (v !== i.value) {
                        save({ value: v });
                    }
                }} />;
        return <tr key={i.id} data-req={i.id} className={`lf-req-${i.status}${issues.length ? ' lf-req-invalid' : ''}`}>
            <td className='lf-req-status'>
                <span className={`codicon ${STATUS_ICON[i.status]}`} title={nls.localize('lightningflow/agent/statusClickToChange', '{0} — click to change', STATUS_TITLE[i.status])}
                    onClick={() => save({ status: STATUS_NEXT[i.status] })} />
            </td>
            <td className='lf-req-key'>{text('label', nls.localize('lightningflow/agent/requirementPlaceholder', 'Requirement'))}{text('id', nls.localize('lightningflow/agent/keyPlaceholder', 'key'), 'lf-req-id')}
                {errs('id')}
                <div className={`lf-req-map lf-muted${flow ? '' : ' lf-req-unmapped'}`} data-req-map={flow ? `${flow.param}@${flow.stage}` : 'none'}>
                    {flow ? `→ ${flow.param} (${flow.stage})`
                        : k ? nls.localize('lightningflow/agent/notUsed', 'Not used by any stage')
                            : nls.localize('lightningflow/agent/customNotUsed', 'Custom key, not used by any stage')}
                </div>
                {blockedNow && <div className='lf-req-err' data-req-error='confirm' role='alert'>
                    {nls.localize('lightningflow/agent/cannotConfirm', 'Cannot confirm: fix the errors first.')} {confirmProblems.map(x => x.message).join(' ')}</div>}
            </td>
            <td className='lf-req-op'>
                <select className='theia-select' value={i.op ?? '='} onChange={e => save({ op: e.currentTarget.value as RequirementItem['op'] })}>
                    {REQUIREMENT_OPS.map(o => <option key={o} value={o}>{o}</option>)}
                </select>
                {errs('op')}
            </td>
            <td className='lf-req-value'>
                {valueControl}
                {errs('value')}
                {i.previous && <div className='lf-req-was' title={nls.localize('lightningflow/agent/wasTooltip', 'Value before the agent proposed this change')}>{nls.localize('lightningflow/agent/was', 'was {0}', formatValue(i.previous))}</div>}
            </td>
            <td className='lf-req-unit'>{text('unit', nls.localize('lightningflow/agent/unitPlaceholder', 'unit'))}{errs('unit')}</td>
            <td className='lf-req-quote'>{i.source?.kind === 'chat' && i.source.message ? <UserQuote item={i} /> : undefined}</td>
            <td className='lf-req-note'>{text('note', nls.localize('lightningflow/agent/notePlaceholder', 'note'))}</td>
            <td className='lf-req-src lf-muted' title={i.source?.at ? `${i.source.kind} · ${new Date(i.source.at).toLocaleString()}` : ''}>
                {i.source?.kind === 'chat' ? <span className='codicon codicon-hubot' /> : i.source?.kind === 'manual' ? <span className='codicon codicon-person' /> : undefined}
            </td>
            <td className='lf-req-del'>
                {i.status === 'proposed' && <>
                    <span className={`codicon codicon-check lf-icon-action${canConfirm(i) ? '' : ' lf-disabled'}`} data-req-accept
                        title={canConfirm(i) ? nls.localize('lightningflow/agent/acceptProposal', 'Accept the proposal') : nls.localize('lightningflow/agent/cannotAccept', 'Cannot accept: fix the errors first')}
                        onClick={async () => { if (!await this.model.accept(this.model.currentSlug!, i.id)) { this.blocked.add(i.id); this.update(); } }} />
                    <span className='codicon codicon-close lf-icon-action' title={i.previous ? nls.localize('lightningflow/agent/rejectRestore', 'Reject: restore {0}', formatValue(i.previous)) : nls.localize('lightningflow/agent/rejectRemove', 'Reject: remove this proposal')}
                        onClick={() => this.model.reject(this.model.currentSlug!, i.id)} />
                </>}
                <span className='codicon codicon-trash lf-icon-action' title={nls.localize('lightningflow/agent/remove', 'Remove')} onClick={() => this.model.removeItem(i.id)} />
            </td>
        </tr>;
    }

    /**
     * 工艺选择：当前选择（取自 chips.json，含来源）、Agent 的提议行（待确认 / 已确认）、界面选择入口。
     * 两个入口写同一份 chips.json；冲突时以最近一次用户动作为准，行上并排显示（override）。
     */
    protected renderProcess(doc: RequirementsDoc, slug: string): React.ReactNode {
        const rows = doc.process_plan?.chips ?? [];
        const current = this.chipContext.report?.chips ?? [];
        return <section className='lf-req-group lf-process' data-process-plan>
            <div className='lf-req-group-head'>
                <span>{nls.localize('lightningflow/agent/processSelection', 'Process selection')}</span>
                <span className='lf-muted'>{rows.length}</span>
                <span className='lf-grow' />
                <button className='theia-button secondary' data-process-choose
                    title={nls.localize('lightningflow/agent/processChooseTip', 'Choose the PDK of each chip yourself (installed, registered PDKs only); the Agent can still propose')}
                    onClick={() => this.chipContext.openSelect()}>{nls.localize('lightningflow/agent/processChoose', 'Choose PDKs…')}</button>
            </div>
            {current.length > 0 && <div className='lf-process-current' data-process-current>
                <span className='lf-muted'>{nls.localize('lightningflow/agent/processCurrent', 'In use (chips.json)')}</span>
                {current.map(c => <div key={c.chip} data-process-current-chip={c.chip} data-process-current-source={c.source}><strong>{c.chip}</strong> {contextLine(c)}</div>)}
            </div>}
            {rows.map(r => this.renderProcessRow(r, slug))}
        </section>;
    }

    protected renderProcessRow(r: ProcessPlanChip, slug: string): React.ReactNode {
        const pdk = `${r.proposal.pdk}${r.proposal.variant ? `:${r.proposal.variant}` : ''}`;
        const gaps = r.feasibility.filter(f => f.result === 'gap').length;
        const unknowns = r.feasibility.filter(f => f.result === 'unknown').length;
        const blockers = confirmBlockers(r);
        const err = this.processErrors.get(r.chip);
        const busy = this.processBusy.has(r.chip);
        const confirmed = r.status === 'confirmed';
        return <div key={r.chip} className={`lf-process-row lf-process-${r.status}`} data-process-chip={r.chip} data-process-status={r.status}>
            <div className='lf-process-head'>
                <span className={`codicon ${confirmed ? 'codicon-pass-filled' : 'codicon-question'}`} />
                <strong>{r.chip}</strong>
                <span className='lf-muted'>{r.kind}</span>
                <span data-process-pdk>{pdk}</span>
                {gaps > 0 && <span className='lf-process-flag lf-plan-bad' data-process-gaps>{nls.localize('lightningflow/agent/processGaps', '{0} gap(s)', gaps)}</span>}
                {unknowns > 0 && <span className='lf-process-flag' data-process-unknowns>{nls.localize('lightningflow/agent/processUnknowns', '{0} unknown', unknowns)}</span>}
                <span className='lf-grow' />
                {r.override && <>
                    <span className='lf-muted' data-process-overridden>{nls.localize('lightningflow/agent/processOverridden', 'Replaced by your selection {0} ({1}, {2})',
                        `${r.override.pdk}${r.override.variant ? `:${r.override.variant}` : ''}`, r.override.by, new Date(r.override.at).toLocaleString())}</span>
                    <button className='theia-button' data-process-confirm disabled={busy || blockers.length > 0}
                        title={nls.localize('lightningflow/agent/processUseProposalTip', 'Switch back to this proposal: writes it into chips.json')}
                        onClick={() => this.confirmProcess(slug, r.chip)}>{nls.localize('lightningflow/agent/processUseProposal', 'Use this proposal')}</button>
                </>}
                {!r.override && confirmed
                    ? <span className='lf-muted' data-process-confirmed>{nls.localize('lightningflow/agent/processConfirmedBy', 'Confirmed by {0} · {1}', r.confirmed_by ?? '', r.confirmed_at ? new Date(r.confirmed_at).toLocaleString() : '')}</span>
                    : !r.override && <>
                        <span className='lf-muted' data-process-waiting>{nls.localize('lightningflow/agent/processWaiting', 'Waiting for confirmation')}</span>
                        <button className='theia-button' data-process-confirm disabled={busy || blockers.length > 0}
                            title={blockers.length ? blockers.join(' ') : nls.localize('lightningflow/agent/processConfirmTip', 'Confirm this process: writes it into chips.json')}
                            onClick={() => this.confirmProcess(slug, r.chip)}>{nls.localize('lightningflow/agent/processConfirm', 'Confirm')}</button>
                        <span className='codicon codicon-close lf-icon-action' data-process-reject title={nls.localize('lightningflow/agent/processReject', 'Reject: remove this proposal')}
                            onClick={() => { this.processErrors.delete(r.chip); this.model.rejectProcess(slug, r.chip); }} />
                    </>}
            </div>
            {err && <p className='lf-error' data-process-error>{err}</p>}
            <details className='lf-process-detail'>
                <summary>{nls.localize('lightningflow/agent/processWhy', 'Basis, feasibility and alternatives')}</summary>
                {r.basis.length > 0 && <div><span className='lf-muted'>{nls.localize('lightningflow/agent/processBasis', 'Basis')}: </span>{r.basis.map(b => `${b.need} = ${String(b.value)}`).join('; ')}</div>}
                {r.feasibility.length > 0 && <table className='lf-plan-table'><tbody>{r.feasibility.map((f, n) =>
                    <tr key={n} data-process-feasibility={f.result}>
                        <td>{f.check}{f.need ? ` · ${f.need}` : ''}</td>
                        <td><span className={f.result === 'pass' ? 'lf-plan-good' : f.result === 'unknown' ? 'lf-muted' : 'lf-plan-bad'}>{f.result}</span></td>
                        <td>{f.detail}{f.missing ? ` — ${nls.localize('lightningflow/agent/processMissing', 'missing: {0}', f.missing)}` : ''}</td>
                    </tr>)}</tbody></table>}
                {r.alternatives.length > 0 && <div><span className='lf-muted'>{nls.localize('lightningflow/agent/processAlternatives', 'Alternatives')}: </span>
                    {r.alternatives.map(a => `${a.pdk}${a.rejected_because ? ` (${a.rejected_because})` : ''}`).join('; ')}</div>}
            </details>
        </div>;
    }

    protected async confirmProcess(slug: string, chip: string): Promise<void> {
        this.processBusy.add(chip);
        this.processErrors.delete(chip);
        this.update();
        try {
            const r = await this.model.confirmProcess(slug, chip);
            if (!r.ok) {
                this.processErrors.set(chip, r.error);
            }
        } catch (e) {
            this.processErrors.set(chip, e instanceof Error ? e.message : String(e));
        } finally {
            this.processBusy.delete(chip);
            this.update();
        }
    }

    protected renderOpen(doc: RequirementsDoc): React.ReactNode {
        return <section className='lf-req-group'>
            <div className='lf-req-group-head'>
                <span>{nls.localize('lightningflow/agent/openQuestions', 'Open questions')}</span>
                <span className='lf-muted'>{doc.open.length || ''}</span>
                <span className='codicon codicon-add lf-icon-action' title={nls.localize('lightningflow/agent/addOpenQuestion', 'Add an open question')}
                    onClick={() => this.model.edit(d => { d.open.push({ question: '' }); })} />
            </div>
            {doc.open.map((q, n) => <div key={`${n}-${q.question}`} className='lf-req-question'>
                <span className={`codicon ${q.blocking ? 'codicon-error' : 'codicon-comment'}`}
                    title={q.blocking ? nls.localize('lightningflow/agent/blockingToggle', 'Blocking — click to make non-blocking') : nls.localize('lightningflow/agent/nonBlockingToggle', 'Non-blocking — click to mark blocking')}
                    onClick={() => this.model.edit(d => { d.open[n].blocking = !q.blocking; })} />
                <input className='theia-input' defaultValue={q.question} placeholder={nls.localize('lightningflow/agent/questionPlaceholder', 'Question to settle')}
                    onBlur={e => { const v = e.currentTarget.value.trim(); if (v !== q.question) { this.model.edit(d => { d.open[n].question = v; }); } }} />
                <span className='codicon codicon-trash lf-icon-action' title={nls.localize('lightningflow/agent/remove', 'Remove')} onClick={() => this.model.edit(d => { d.open.splice(n, 1); })} />
            </div>)}
        </section>;
    }

    /** AI 提交的流程计划（只读）：每步标出缺哪个输入；检查用注册表的 inputs / outputs，结果只给人看，不回给模型 */
    protected renderPlan(load: RequirementsSession['plan']): React.ReactNode {
        const head = (count?: string) => <div className='lf-req-group-head'>
            <span>{nls.localize('lightningflow/agent/flowPlan', 'Flow plan')}</span>
            <span className='lf-muted'>{count ?? ''}</span>
        </div>;
        if (!load) {
            return <section className='lf-req-group lf-plan' data-plan='empty'>
                {head()}
                <div className='lf-muted'>{nls.localize('lightningflow/agent/flowPlanEmpty', 'No plan submitted yet. When the AI submits a flow plan for this session it appears here.')}</div>
            </section>;
        }
        if ('error' in load) {
            return <section className='lf-req-group lf-plan' data-plan='error'>
                {head()}
                <p className='lf-error'>{nls.localize('lightningflow/agent/flowPlanError', 'The plan file cannot be read: {0}', load.error)}</p>
            </section>;
        }
        const plan: FlowPlan = load.plan;
        const reg = this.model.planRegistry;
        const registry = reg && 'registry' in reg ? reg.registry : undefined;
        const steps = diagnosePlan(plan.steps, registry);
        const lacking = steps.filter(d => d.state === 'missing').length;
        const mismatched = steps.filter(d => d.usesMismatch.length).length;
        const notice = !reg ? nls.localize('lightningflow/agent/flowPlanNoRegistry', 'This workspace has no flow registry, so the inputs of the steps are not checked.')
            : 'error' in reg ? nls.localize('lightningflow/agent/flowPlanBadRegistry', 'The flow registry cannot be read ({0}), so the inputs of the steps are not checked.', reg.error)
                : !registry ? nls.localize('lightningflow/agent/flowPlanUndeclared', 'The flow registry does not declare stage inputs and outputs yet, so the inputs of the steps are not checked.')
                    : undefined;
        return <section className='lf-req-group lf-plan' data-plan={lacking ? 'incomplete' : 'complete'}>
            {head(nls.localize('lightningflow/agent/flowPlanSteps', '{0} steps', plan.steps.length))}
            <div className='lf-muted lf-plan-note'>
                {nls.localize('lightningflow/agent/flowPlanReadonly', 'Read-only: the plan records the order the AI intends; nothing is run from here.')}
                {plan.submissions > 1 && ` ${nls.localize('lightningflow/agent/flowPlanSubmissions', 'Showing the latest of {0} submissions.', plan.submissions)}`}
            </div>
            {notice && <div className='lf-muted lf-plan-note' data-plan-notice>{notice}</div>}
            {registry && <div className={lacking ? 'lf-plan-summary lf-plan-bad' : 'lf-plan-summary lf-plan-good'} data-plan-summary>
                {lacking ? nls.localize('lightningflow/agent/flowPlanLacking', '{0} of {1} steps lack a required input.', lacking, steps.length)
                    : nls.localize('lightningflow/agent/flowPlanComplete', 'Every step has its required inputs.')}
            </div>}
            {registry && mismatched > 0 && <div className='lf-muted lf-plan-note' data-plan-uses-summary>
                {nls.localize('lightningflow/agent/flowPlanUsesSummary', '{0} steps declare an input source that differs from the flow registry. The checks above follow the registry only.', mismatched)}
            </div>}
            {steps.length === 0 ? <div className='lf-muted'>{nls.localize('lightningflow/agent/flowPlanNoSteps', 'The submitted plan has no steps.')}</div>
                : <table className='lf-plan-table'><tbody>{steps.map(d => this.renderPlanStep(d, plan))}</tbody></table>}
        </section>;
    }

    protected renderPlanStep(d: StepDiagnosis, plan: FlowPlan): React.ReactNode {
        const uses = plan.steps[d.index].uses;
        const icon: Record<StepDiagnosis['state'], string> = { ok: 'codicon-pass-filled', missing: 'codicon-error', unknown_stage: 'codicon-question', unchecked: 'codicon-circle-large-outline' };
        const title: Record<StepDiagnosis['state'], string> = {
            ok: nls.localize('lightningflow/agent/flowPlanOk', 'All required inputs are available'),
            missing: nls.localize('lightningflow/agent/flowPlanMissing', 'A required input is missing'),
            unknown_stage: nls.localize('lightningflow/agent/flowPlanUnknown', 'This stage is not in the flow registry'),
            unchecked: nls.localize('lightningflow/agent/flowPlanUnchecked', 'Inputs not checked'),
        };
        return <tr key={d.index} data-plan-step={d.index + 1} data-plan-stage={d.stage} data-plan-state={d.state} className={`lf-plan-${d.state}`}>
            <td className='lf-plan-n'>{d.index + 1}</td>
            <td className='lf-req-status'><span className={`codicon ${icon[d.state]}`} title={title[d.state]} /></td>
            <td className='lf-plan-stage'>
                <div>{d.label}{d.label !== d.stage && <span className='lf-req-id'> {d.stage}</span>}</div>
                {uses.length > 0 && <div className='lf-muted lf-plan-uses'>{uses.map(u => `${u.kind} ← ${u.from}`).join(', ')}</div>}
                {d.state === 'unknown_stage' && <div className='lf-plan-problem'>{title.unknown_stage}</div>}
                {d.missing.map(m => <div key={m.kind} className='lf-plan-problem' data-plan-missing={m.kind}>{this.missingText(m)}</div>)}
                {d.usesMismatch.map(m => <div key={`${m.kind}:${m.from}`} className='lf-plan-problem' data-plan-uses-mismatch={m.kind} data-plan-uses-reason={m.reason}>{this.mismatchText(m, d.stage)}</div>)}
                {d.defaulted.map(m => <div key={m.kind} className='lf-muted lf-plan-default' data-plan-default={m.kind}>
                    {nls.localize('lightningflow/agent/flowPlanDefault', 'Not given, default used: {0}', m.label)}{m.defaultDesc ? ` — ${m.defaultDesc}` : ''}</div>)}
            </td>
        </tr>;
    }

    protected missingText(m: MissingInput): string {
        const what = `${m.label} (${m.kind})`;
        const param = m.param ? nls.localize('lightningflow/agent/flowPlanOrParam', ' Or give it in params.{0}.', m.param) : '';
        if (m.laterInPlan.length) {
            return nls.localize('lightningflow/agent/flowPlanMissingLater', 'Missing input: {0}. {1} produces it but is planned after this step.', what, m.laterInPlan.join(', ')) + param;
        }
        if (m.userProvided) {
            return nls.localize('lightningflow/agent/flowPlanMissingUser', 'Missing input: {0}. The user provides it.', what) + param;
        }
        return (m.producedBy.length
            ? nls.localize('lightningflow/agent/flowPlanMissingBy', 'Missing input: {0}. Produced by {1}, which is not in the plan before this step.', what, m.producedBy.join(', '))
            : nls.localize('lightningflow/agent/flowPlanMissingNone', 'Missing input: {0}. No stage produces it.', what)) + param;
    }

    protected mismatchText(m: UsesMismatch, stage: string): string {
        const head = nls.localize('lightningflow/agent/flowPlanUsesHead', 'Declared source differs from the registry: {0} ← {1}.', m.kind, m.from);
        switch (m.reason) {
            case 'not_an_input': return `${head} ${nls.localize('lightningflow/agent/flowPlanUsesNotInput', 'Stage {0} has no input of this kind.', stage)}`;
            case 'unknown_stage': return `${head} ${nls.localize('lightningflow/agent/flowPlanUsesUnknown', '{0} is not a stage in the registry.', m.from)}`;
            case 'not_output': return `${head} ${nls.localize('lightningflow/agent/flowPlanUsesNotOutput', 'Stage {0} does not produce it.', m.from)}`;
            case 'not_before': return `${head} ${nls.localize('lightningflow/agent/flowPlanUsesNotBefore', 'Stage {0} is not planned before this step.', m.from)}`;
            case 'param_not_given': return `${head} ${m.param
                ? nls.localize('lightningflow/agent/flowPlanUsesParam', 'params.{0} is not set in this step.', m.param)
                : nls.localize('lightningflow/agent/flowPlanUsesNoParam', 'This input cannot be given through params.')}`;
            case 'user_but_stage_output': return `${head} ${nls.localize('lightningflow/agent/flowPlanUsesStageOutput', 'The registry says it is produced by {0}.', m.producedBy.join(', ') || '?')}`;
        }
    }
}
