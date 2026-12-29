import * as React from 'react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { MessageService } from '@theia/core/lib/common/message-service';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { Message } from '@theia/core/lib/browser';
import { nls } from '@theia/core/lib/common/nls';
import { MainAreaScopeService } from '../main-area-scope';
import { ListRow, Pane, PaneHint } from '../pane/pane';
import { SimRunsModel } from './sim-runs-model';
import { FLOW_STATUS_ICON, TIER_ICON, checkLabel, fmtCycles, fmtMeasure, inputLabel, inputTitle, rowStatusLabel, runTitle, runVerdict, tierLabel, tierStateLabel } from './sim-run-format';
import { SimRunTabs } from './sim-run-widget';
import { STAGE_STATE_ICON, stageViewReason, stageViewText } from './run-stage-badge';
import { BUILTIN_SIM_STAGES, SIM_DIALOG_STAGE_IDS, SimLaunchDialog } from './sim-launch-dialog';
import { StageRunModel } from './stage-run-model';
import { SimRunExtensions } from './sim-run-extension';
import { WorkspaceSessions } from '../workspace-sessions';

export const SIM_RUNS_ID = 'lightningflow:simulation-runs';

/**
 * Simulation 视图的 Runs 分节：accel-dse 运行目录里的整网仿真，每次运行一行（设计点、输入来源、状态），
 * 展开后每层一行（拍数、和参照层的比对）；模拟电路的 ngspice 运行展开后每个 .meas 一行。
 * 点击在主区域打开 Run 标签页；标题栏 + 启动一次仿真。
 */
@injectable()
export class SimRunsWidget extends ReactWidget {

    @inject(SimRunsModel)
    protected readonly model!: SimRunsModel;

    @inject(MainAreaScopeService)
    protected readonly scope!: MainAreaScopeService;

    @inject(StageRunModel)
    protected readonly runner!: StageRunModel;

    @inject(SimRunExtensions)
    protected readonly extensions!: SimRunExtensions;

    @inject(SimRunTabs)
    protected readonly tabs!: SimRunTabs;

    @inject(WorkspaceSessions)
    protected readonly wsSessions!: WorkspaceSessions;

    protected expanded = new Set<string>();
    protected resultDirsOpen = false;

    @postConstruct()
    protected init(): void {
        this.id = SIM_RUNS_ID;
        this.title.label = nls.localize('lightningflow/simulation/runs', 'Runs');
        this.title.caption = nls.localize('lightningflow/simulation/runsCaption', 'Whole-network simulation runs (tiers 1–5) and SPICE testbench runs');
        this.addClass('lf-simulation');
        this.toDispose.push(this.model.onDidChange(() => this.update()));
        this.toDispose.push(this.wsSessions.onDidChange(() => this.update()));
        this.update();
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        this.model.ensureLoaded();
        this.scope.enter('simulation');
    }

    /** 标题栏的刷新按钮（pane-toolbar.ts） */
    async refresh(): Promise<void> {
        await Promise.all([this.model.refresh(), this.model.artifacts.reload()]);
    }

    @inject(MessageService)
    protected readonly messages!: MessageService;

    /**
     * 标题栏的 +：启动一次仿真。给了设计点（DSE 的 Simulate selected、LightningAgent™ 的 Flow）就选它，不在列表里时读文件加进来；
     * 没给时缺省活跃会话最新的设计点
     */
    async create(design?: string): Promise<void> {
        const [designs, testbenches, sources] = await Promise.all([this.model.designs(), this.model.testbenches(), this.extensions.stageRunSources()]);
        const chain = this.wsSessions.activeChain;
        design ??= chain?.dseRuns.find(r => r.selected)?.selected ?? chain?.designs[0]?.file;
        if (design && !designs.some(d => d.rel === design)) {
            const extra = await this.model.designEntry(design);
            if (extra) {
                designs.unshift(extra);
            }
        }
        // Run Simulation 的环节清单取环节注册表（没有注册表或没有这两个环节时用内置的 sim / rtl）；注册表里有光子 / 模拟环节才提供 Stage run
        await this.runner.reloadRegistry();
        const fromRegistry = SIM_DIALOG_STAGE_IDS.flatMap(id => this.runner.all.filter(s => s.domain === 'digital' && s.id === id).map(s => ({ id, env: s.env })));
        const loose = this.runner.all.filter(s => s.domain !== 'digital').map(s => s.id);
        const pick = await new SimLaunchDialog(designs, testbenches, design, fromRegistry.length ? fromRegistry : BUILTIN_SIM_STAGES, loose.length ? loose : undefined, sources, this.extensions.dseSimulation()).open();
        if (pick?.kind === 'flow') {
            try {
                await this.model.start(pick.design, pick.stages);
            } catch (e) {
                // 同一设计点已有运行在跑时后端拒绝
                this.messages.error(e instanceof Error ? e.message : String(e));
            }
        } else if (pick?.kind === 'stages') {
            if (this.runner.createRun(pick.name, pick.origin)) {
                this.tabs.show();
            }
        } else if (pick?.kind === 'spice') {
            try {
                await this.model.startSpice(pick.testbench);
                this.tabs.show();
            } catch (e) {
                // 比如原理图测试平台生成网表失败
                this.messages.error(e instanceof Error ? e.message : String(e));
            }
        }
    }

    protected render(): React.ReactNode {
        const m = this.model;
        if (m.error) {
            return <Pane><div className='lf-pane-error'>{m.error}</div></Pane>;
        }
        if (!m.loaded) {
            return <Pane><PaneHint>{nls.localize('lightningflow/simulation/readingRuns', 'Reading simulation runs…')}</PaneHint></Pane>;
        }
        if (!m.root) {
            return <Pane><PaneHint>{nls.localize('lightningflow/simulation/noRepo', 'Open an accel-dse repository to see its simulation runs.')}</PaneHint></Pane>;
        }
        if (!m.runs.length && !m.otherRuns.length && !m.resultDirs.length) {
            return <Pane><PaneHint>{nls.localize('lightningflow/simulation/noRuns', 'No simulation runs in out/runs/ yet. Use + to simulate a design point or run a SPICE testbench.')}</PaneHint></Pane>;
        }
        // 属于活跃会话的运行：行上带会话标记
        const active = this.wsSessions.activeChain;
        const mine = new Set([...active?.simRuns.map(r => r.id) ?? [], ...active?.dseRuns.map(r => r.id) ?? [], ...active?.stageRuns.map(r => r.id) ?? []]);
        const others = m.otherRuns;
        return <Pane><div className='lf-list'>{m.runs.map(r => {
            const open = this.expanded.has(r.id);
            const verdict = runVerdict(r);
            const shown = m.rowStatus(r);
            const reason = shown.overlay && stageViewReason(shown.overlay);
            const toggle = () => { open ? this.expanded.delete(r.id) : this.expanded.add(r.id); this.update(); };
            const design = runTitle(r);
            const detail = r.kind === 'spice' ? [r.spice?.pdk ?? 'SPICE', r.spice?.chip, r.id].filter(Boolean).join(' · ') : `${r.workload ?? '?'} · ${inputLabel(r.input)} · ${r.id}`;
            return <React.Fragment key={r.id}>
                <ListRow icon={FLOW_STATUS_ICON[shown.status]} iconTitle={[rowStatusLabel(shown), reason].filter(Boolean).join(' — ')} expanded={open} stacked
                    badge={mine.has(r.id) ? <span className='codicon codicon-account lf-row-badge' title={nls.localize('lightningflow/simulation/activeSessionRun', 'From the active requirements session {0}', active!.session)} /> : undefined}
                    label={design} detail={detail}
                    meta={verdict.ok === false ? <span className='lf-error codicon codicon-error' /> : verdict.ok ? <span className='lf-ok codicon codicon-check' /> : undefined}
                    selected={m.selectedId === r.id}
                    title={[r.id, r.design ?? r.spice?.testbench, `${rowStatusLabel(shown)}${reason ? ` — ${reason}` : verdict.text ? ` — ${verdict.text}` : ''}`, inputTitle(r.input)].filter(Boolean).join('\n')}
                    onClick={() => { if (m.selectedId !== r.id || !open) { toggle(); } m.select(r.id); this.tabs.show(); }} />
                {open && r.tiers.filter(t => t.state !== 'absent').map(t => <ListRow key={t.tier} indent={1} icon={TIER_ICON[t.state]} iconTitle={tierStateLabel(t)}
                    label={tierLabel(t.tier)}
                    detail={t.state === 'skipped' || t.state === 'pending' || t.state === 'running' ? tierStateLabel(t)
                        : [fmtCycles(t.cycles), ...t.checks.map(checkLabel)].join(' · ')}
                    title={[tierLabel(t.tier), tierStateLabel(t), t.note, ...t.checks.map(c => `${checkLabel(c)}: ${c.ok === undefined ? '—' : c.ok ? '✓' : '✗'}`)].filter(Boolean).join('\n')}
                    onClick={() => { m.select(r.id); this.tabs.show(); }} />)}
                {open && r.spice?.measures.map(x => <ListRow key={x.name} indent={1} icon={x.value === null ? 'codicon-error' : 'codicon-symbol-number'}
                    label={x.name} meta={<span className={x.value === null ? 'lf-error' : 'lf-muted'}>{fmtMeasure(x.value)}</span>}
                    onClick={() => { m.select(r.id); this.tabs.show(); }} />)}
            </React.Fragment>;
        })}
        {others.length > 0 && m.runs.length > 0 && <div className='lf-run-other-head lf-muted'
            title={nls.localize('lightningflow/simulation/otherRunsTitle', 'Run directories with stage.json files but no sim / rtl / spice stage')}>
            {nls.localize('lightningflow/simulation/otherRuns', 'Other runs')}</div>}
        {others.map(id => this.renderOther(id))}
        {this.renderResultDirs()}
        </div></Pane>;
    }

    /** 后端不认识的运行（环节里没有 sim / rtl / spice）：图标取各环节的汇总，展开后每个环节一行 */
    protected renderOther(id: string): React.ReactNode {
        const m = this.model;
        const now = m.stages.now();
        const entries = m.stages.entries(id, now);
        const summary = m.stages.runSummary(id, now);
        const open = this.expanded.has(id);
        const toggle = () => { open ? this.expanded.delete(id) : this.expanded.add(id); this.update(); };
        const unsaved = m.isUnsavedDraft(id);
        const unsavedNote = nls.localize('lightningflow/simulation/unsavedRun', 'Not saved: refreshing before a stage writes its files loses this run');
        return <React.Fragment key={id}>
            <ListRow icon={STAGE_STATE_ICON[summary.state]} iconTitle={stageViewText(summary)} expanded={open} stacked
                label={id} detail={unsaved ? unsavedNote : entries.map(e => e.id).join(' · ')}
                selected={m.selectedId === id}
                title={[id, unsaved ? unsavedNote : undefined, stageViewText(summary), stageViewReason(summary)].filter(Boolean).join('\n')}
                onClick={() => { if (m.selectedId !== id || !open) { toggle(); } m.select(id); this.tabs.show(); }} />
            {open && entries.map(e => <ListRow key={e.id} indent={1} icon={STAGE_STATE_ICON[e.view.state]} iconTitle={stageViewText(e.view)}
                label={e.id} detail={stageViewText(e.view)}
                title={[`${e.id}/stage.json`, stageViewText(e.view), stageViewReason(e.view)].filter(Boolean).join('\n')}
                onClick={() => { m.select(id); this.tabs.show(); }} />)}
        </React.Fragment>;
    }

    /** 不在 out/runs/<run>/ 下的结果目录（有 manifest.json）：折叠成一组，每个目录一行，点开在 Run 标签页看曲线 / 图片 */
    protected renderResultDirs(): React.ReactNode {
        const m = this.model;
        const dirs = m.artifacts.resultDirs;
        if (!dirs.length) {
            return undefined;
        }
        return <React.Fragment key='result-dirs'>
            <ListRow icon='codicon-graph' expanded={this.resultDirsOpen} label={nls.localize('lightningflow/simulation/resultDirs', 'Result folders')} meta={<span className='lf-muted'>{dirs.length}</span>}
                title={nls.localize('lightningflow/simulation/resultDirsTitle', 'Directories outside out/runs/ that hold a manifest.json (pic/devices/<device>/result, out/link, analog/afe/*/results)')}
                onClick={() => { this.resultDirsOpen = !this.resultDirsOpen; this.update(); }} />
            {this.resultDirsOpen && dirs.map(d => <ListRow key={d.id} indent={1} stacked icon={d.error ? 'codicon-error' : 'codicon-graph'}
                label={d.id} detail={d.manifest ? [d.manifest.runId, d.manifest.device, d.manifest.generated].filter(Boolean).join(' · ') : d.error}
                selected={m.selectedId === d.id} title={[d.id, d.error].filter(Boolean).join('\n')}
                onClick={() => { m.select(d.id); this.tabs.show(); }} />)}
        </React.Fragment>;
    }
}
