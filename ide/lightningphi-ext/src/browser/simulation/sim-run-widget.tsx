import * as React from 'react';
import '../../../src/browser/style/simulation.css';
import { InfoTip } from '../pane/pane';
import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { LayoutManager } from '../layout/layout-manager';
import { TimingIo, TimingPanel } from './timing-panel';
import { fileServiceRunFs } from './run-fs';
import { ApplicationShell, ConfirmDialog, OpenerService, WidgetManager, open } from '@theia/core/lib/browser';
import { MessageService } from '@theia/core/lib/common/message-service';
import { CommandService } from '@theia/core/lib/common/command';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { nls } from '@theia/core/lib/common/nls';
import { ModelCompare, ModelDraft, OutputCompare, SimRun, SimRunService } from '../../common/sim-run-protocol';
import { PDKS } from '../../common/chips';
import { analogSetup } from '../../common/waveform-protocol';
import { WaveformOpenerOptions } from './simulation-contribution';
import { PaneTabs } from '../pane/pane';
import { SimRunsModel } from './sim-runs-model';
import { RunResults, SiepicSparamsChart } from './run-results';
import { HybridMark, RunStageBadge, stageViewReason } from './run-stage-badge';
import { StageRead, StageView } from '../../common/run-stage';
import { FlowStage, RUN_ID_RE, layoutGdsOf, planChain, visibleStages } from '../../common/flow-stages';
import { StageRunModel } from './stage-run-model';
import { envLabel } from './ui-labels';
import { ExecBackendService } from '../../common/exec-backend';
import { StageParamsDialog } from './stage-params-dialog';
import { ProcessStaleModel } from './process-stale-model';
import { ProcessStaleBadge } from './process-stale-badge';
import { StaleInfo } from '../../common/process-stale';
import { SIEPIC_SIM_STAGE, SiepicSummary, siepicSummary } from '../../common/siepic-result';
import { SimRunExtensions } from './sim-run-extension';
import {
    FLOW_STATUS_ICON, TIER_ICON, checkLabel, fmtCycles, fmtMeasure, fmtSeconds, formatDelta, inputLabel, inputTitle, rowStatusLabel, runTitle, runVerdict, tierLabel, tierStateLabel,
} from './sim-run-format';

export const SIM_RUN_WIDGET_ID = 'lightningflow:sim-run';

type Page = 'summary' | 'cross' | 'log' | 'artifacts';

/**
 * Simulation 主区域的 Run 标签页：Runs 分节里选中的那次运行。
 * Summary 是各层对照表，Cross-check 从 npy 展开输出比对，Log 追读环节日志（运行中实时），Artifacts 列产物。
 * ngspice 运行：Summary 是 .meas 测量值和波形入口，没有 Cross-check。
 */
@injectable()
export class SimRunWidget extends ReactWidget {

    @inject(SimRunsModel)
    protected readonly model!: SimRunsModel;

    /** 执行后端设置（只有带它的发行版绑定；CE 没绑时没有这项）：env=slurm 的环节行显示所选目标的显示名 */
    @inject(ExecBackendService) @optional()
    protected readonly execBackend?: ExecBackendService;

    @inject(SimRunService)
    protected readonly service!: SimRunService;

    @inject(ProcessStaleModel)
    protected readonly stale!: ProcessStaleModel;

    @inject(StageRunModel)
    protected readonly runner!: StageRunModel;

    @inject(SimRunExtensions)
    protected readonly extensions!: SimRunExtensions;

    @inject(ApplicationShell)
    protected readonly shell!: ApplicationShell;

    @inject(OpenerService)
    protected readonly openerService!: OpenerService;

    @inject(MessageService)
    protected readonly messages!: MessageService;

    @inject(CommandService)
    protected readonly commands!: CommandService;

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(LayoutManager)
    protected readonly layoutManager!: LayoutManager;

    protected timingIoCache: TimingIo | undefined;

    protected page: Page = 'summary';
    protected compare: { run: string; rows?: OutputCompare[]; loading?: boolean } | undefined;
    protected logFile: string | undefined;
    protected log: { file: string; text: string; size: number } | undefined;
    protected logTimer: number | undefined;
    /** 正在生成行为模型初稿的运行 */
    protected drafting: string | undefined;
    /** 正在做模型对晶体管级对比的运行 */
    protected comparing: string | undefined;

    @postConstruct()
    protected init(): void {
        this.id = SIM_RUN_WIDGET_ID;
        this.title.label = nls.localize('lightningflow/simulation/runTab', 'Run');
        this.title.iconClass = 'codicon codicon-pulse';
        this.title.closable = true;
        this.addClass('lf-sim-run');
        this.toDispose.push(this.model.onDidChange(() => this.onModel()));
        this.toDispose.push(this.runner.onDidChange(() => this.update()));
        this.toDispose.push(this.stale.onDidChange(() => this.update()));
        this.toDispose.push(this.extensions.onDidChange(() => this.update()));
        this.toDispose.push({ dispose: () => window.clearTimeout(this.logTimer) });
        this.onModel();
        void this.loadExecTarget();
    }

    /** 当前生效的远程目标显示名（本地 / 取不到 / 没有设置服务时为空，环节行回到类别文字） */
    protected execTarget: string | undefined;
    protected execLoaded = false;

    protected async loadExecTarget(): Promise<void> {
        const root = this.model.root;
        if (!this.execBackend || !root || this.execLoaded) {
            return;
        }
        this.execLoaded = true;
        try {
            const eff = (await this.execBackend.getState(root)).effective;
            this.execTarget = eff?.kind === 'remote' ? eff.displayName : undefined;
            this.update();
        } catch {
            this.execTarget = undefined;
        }
    }

    protected onModel(): void {
        void this.loadExecTarget();
        const r = this.model.selected;
        const other = this.model.selectedOther;
        this.title.label = r || other ? `${nls.localize('lightningflow/simulation/runTab', 'Run')}: ${r ? runTitle(r) : other}`
            : nls.localize('lightningflow/simulation/runTab', 'Run');
        this.title.caption = r?.dir ?? (other && this.model.runDir(other)) ?? '';
        if (other) {
            this.extensions.otherRunSelected(other);
        }
        if (this.compare && this.compare.run !== r?.id) {
            this.compare = undefined;
        }
        if (this.page === 'cross' && r && !this.compare) {
            this.loadCompare(r);
        }
        if (this.page === 'log') {
            this.pollLog();
        }
        this.update();
    }

    protected async loadCompare(r: SimRun): Promise<void> {
        this.compare = { run: r.id, loading: true };
        this.update();
        const rows = await this.service.compareOutputs(r.dir);
        if (this.compare?.run === r.id) {
            this.compare = { run: r.id, rows };
            this.update();
        }
    }

    /** 这次运行能看的日志：各环节的 stage.log、第 5 层的 verilator / sim 日志、IDE 启动时的输出 */
    protected logFiles(r: SimRun): Array<{ file: string; label: string }> {
        const out: Array<{ file: string; label: string }> = [];
        if (r.stages.spice) {
            out.push({ file: `${r.dir}/spice/ngspice.log`, label: 'spice/ngspice.log' }, { file: `${r.dir}/spice/launch.log`, label: 'spice/launch.log' });
        }
        for (const st of [r.stages.sim, r.stages.rtl]) {
            if (st) {
                out.push({ file: `${r.dir}/${st.name}/${st.log ?? 'stage.log'}`, label: `${st.name}/${st.log ?? 'stage.log'}` });
            }
        }
        for (const a of r.stages.rtl?.artifacts ?? []) {
            if (a.path.endsWith('.log')) {
                out.push({ file: `${r.dir}/rtl/${a.path}`, label: `rtl/${a.path}` });
            }
        }
        const launch = r.design && this.model.launchLogs.get(r.design);
        if (launch) {
            out.push({ file: launch, label: nls.localize('lightningflow/simulation/ideLog', 'IDE launch output') });
        }
        out.push({ file: `${r.dir}/events.jsonl`, label: 'events.jsonl' });
        return out;
    }

    /** 读日志尾部；运行还在跑时每 2 秒追读新增的部分 */
    protected async pollLog(): Promise<void> {
        window.clearTimeout(this.logTimer);
        const r = this.model.selected;
        if (!r || this.page !== 'log' || !this.isVisible) {
            return;
        }
        const file = this.logFile && this.logFiles(r).some(f => f.file === this.logFile) ? this.logFile : this.logFiles(r)[0]?.file;
        this.logFile = file;
        if (!file) {
            return;
        }
        const prev = this.log?.file === file ? this.log : undefined;
        const chunk = await this.model.readText(file, prev?.size ?? 0);
        this.log = chunk.size < (prev?.size ?? 0) || !prev ? { file, text: chunk.text, size: chunk.size }
            : { file, text: (prev.text + chunk.text).slice(-512 * 1024), size: chunk.size };
        this.update();
        const live = r.status === 'running' || r.status === 'pending' || this.model.isLaunched(r);
        if (live) {
            this.logTimer = window.setTimeout(() => this.pollLog(), 2000);
        }
    }

    protected override onAfterShow(msg: import('@theia/core/shared/@lumino/messaging').Message): void {
        super.onAfterShow(msg);
        this.model.ensureLoaded();
        if (this.page === 'log') {
            this.pollLog();
        }
    }

    protected setPage(p: Page): void {
        this.page = p;
        const r = this.model.selected;
        if (p === 'cross' && r && !this.compare) {
            this.loadCompare(r);
        }
        if (p === 'log') {
            this.log = undefined;
            this.pollLog();
        }
        this.update();
    }

    protected openFile(file: string): void {
        open(this.openerService, FileUri.create(file));
    }

    /** Timing 区读写运行目录、在 Layout 里带标记库打开版图的入口 */
    protected get timingIo(): TimingIo {
        return this.timingIoCache ??= {
            readText: fileServiceRunFs(this.fileService).readText,
            writeText: async (path, text) => { await this.fileService.write(FileUri.create(path), text); },
            openLayout: async (gds, rdb) => {
                const lyp = gds.replace(/\.(gds2?|gdsii|gds\.gz|oas|oasis)$/i, '.lyp');
                await this.layoutManager.open({ file: gds, layerProps: await this.fileService.exists(FileUri.create(lyp)) ? lyp : undefined, rdb });
            },
        };
    }

    /** 声明了 sta.json 的环节、ok 后显示 Timing 区（摘要、关键路径表、Layout 高亮）；环节没跑完或失败不显示 */
    protected renderTiming(dir: string, stages: FlowStage[], entries: Array<{ id: string; view: StageView; read: StageRead }>, stale: ReadonlyMap<string, StaleInfo>): React.ReactNode {
        return stages.filter(st => st.outputs.some(o => o.file === 'sta.json')).map(st => {
            const e = entries.find(x => x.id === st.id);
            if (!e || e.view.state !== 'ready') {
                return undefined;
            }
            const read = e.read && 'status' in e.read ? e.read : undefined;
            return <TimingPanel key={st.id} stage={st.id} dir={`${dir}/${st.id}`} gds={layoutGdsOf(st, e.read, e.view.state)[0]}
                version={`${read?.updated ?? ''}|${read?.started ?? ''}`} io={this.timingIo} stale={stale.get(st.id)} />;
        });
    }

    /** SPICE 波形：信号都加上、画成模拟曲线、时间单位按仿真时长 */
    protected openWaveform(r: SimRun): void {
        const sp = r.spice;
        if (sp?.waveform) {
            const options: WaveformOpenerOptions = { surfer: sp.signals ? analogSetup('spice', sp.signals, sp.span) : undefined };
            open(this.openerService, FileUri.create(sp.waveform), options);
        }
    }

    /** 从这次运行生成被测电路的行为模型初稿；文件已存在时先确认 */
    protected async draftModel(r: SimRun): Promise<void> {
        const root = this.model.root;
        if (!root || this.drafting) {
            return;
        }
        this.drafting = r.id;
        this.update();
        try {
            let res = await this.service.modelDraft(root, r.id);
            if (res.exists) {
                const ok = await new ConfirmDialog({
                    title: nls.localize('lightningflow/simulation/draftOverwriteTitle', 'Overwrite the model files?'),
                    msg: nls.localize('lightningflow/simulation/draftOverwrite', 'These files already exist and will be replaced: {0}', res.exists.join(', ')),
                    ok: nls.localize('lightningflow/simulation/draftOverwriteOk', 'Overwrite'),
                }).open();
                if (!ok) {
                    return;
                }
                res = await this.service.modelDraft(root, r.id, true);
            }
            if (res.error || !res.draft) {
                this.messages.error(nls.localize('lightningflow/simulation/draftFailed', 'Could not generate the model draft: {0}', res.error ?? '?'));
                return;
            }
            await this.model.refresh();
            this.page = 'summary';
        } finally {
            this.drafting = undefined;
            this.update();
        }
    }

    /** 模型初稿换进同一个测试平台跑 ngspice，和晶体管级比（#30 P2） */
    protected async compareModel(r: SimRun): Promise<void> {
        if (this.comparing) {
            return;
        }
        this.comparing = r.id;
        this.update();
        try {
            const res = await this.model.compareModel(r.id);
            if (res.error) {
                this.messages.error(nls.localize('lightningflow/simulation/compareFailed', 'Model comparison failed: {0}', res.error));
            }
        } catch (e) {
            this.messages.error(e instanceof Error ? e.message : String(e));
        } finally {
            this.comparing = undefined;
            this.update();
        }
    }

    protected openCompare(c: ModelCompare): void {
        if (c.waveform && c.vcdSignals) {
            const options: WaveformOpenerOptions = { surfer: analogSetup('spice', c.vcdSignals, c.span) };
            open(this.openerService, FileUri.create(c.waveform), options);
        }
    }

    protected async stop(r: SimRun): Promise<void> {
        const key = this.model.runKey(r);
        if (key && !await this.model.stop(key).catch(e => (this.failMessage(e), true))) {
            this.messages.info(nls.localize('lightningflow/simulation/notRunning', 'The IDE is not running a simulation for this design point.'));
        }
    }

    protected render(): React.ReactNode {
        const r = this.model.selected;
        const other = this.model.selectedOther;
        if (!r && other) {
            return this.renderOther(other);
        }
        if (!r) {
            return <div className='lf-dse-empty'>{nls.localize('lightningflow/simulation/pickRun', 'Pick a run in the Runs section of the Simulation view.')}</div>;
        }
        const verdict = runVerdict(r);
        const shown = this.model.rowStatus(r);
        const spice = r.kind === 'spice' ? r.spice : undefined;
        if (spice && this.page === 'cross') {
            this.page = 'summary';
        }
        return <div className='lf-pds-page'>
            <div className='lf-pds-header'>
                <span className='lf-dse-name'>{runTitle(r)}</span>
                <span className={`lf-status lf-status-${shown.status}`} title={shown.overlay && stageViewReason(shown.overlay)}><span className={`codicon ${FLOW_STATUS_ICON[shown.status]}`} /> {rowStatusLabel(shown)}</span>
                {!spice && r.workload && <span className='lf-muted'>{r.workload}</span>}
                {!spice && <span className={`lf-sim-input lf-sim-input-${r.input.kind}`} title={inputTitle(r.input)}>{inputLabel(r.input)}{!r.input.recorded && ' *'}</span>}
                {spice && <a className='lf-link' title={this.model.root ? `${this.model.root}/${spice.testbench}` : spice.testbench}
                    onClick={() => this.model.root && this.openFile(`${this.model.root}/${spice.testbench}`)}>{spice.testbench}</a>}
                {spice && <span className='lf-muted' title={spice.pdk ? PDKS[spice.pdk]?.label : undefined}>
                    {[spice.chip, spice.pdk ?? nls.localize('lightningflow/simulation/noPdkShort', 'no PDK')].filter(Boolean).join(' · ')}</span>}
                <span className='lf-grow' />
                {spice?.waveform && <button className='theia-button secondary lf-small' onClick={() => this.openWaveform(r)}>
                    <span className='codicon codicon-pulse' /> {nls.localize('lightningflow/simulation/openWaveform', 'Open waveform')}</button>}
                {spice && r.status === 'done' && <button className='theia-button secondary lf-small' disabled={!!this.drafting}
                    title={nls.localize('lightningflow/simulation/draftTitle', 'Generate a behavioral model draft (Verilog-A and real-number SystemVerilog) of the circuit under test from this run')}
                    onClick={() => this.draftModel(r)}>
                    <span className={`codicon ${this.drafting === r.id ? 'codicon-loading codicon-modifier-spin' : 'codicon-symbol-class'}`} /> {nls.localize('lightningflow/simulation/draftButton', 'Model draft')}</button>}
                {this.model.isLaunched(r) && <button className='theia-button secondary lf-small' onClick={() => this.stop(r)}>
                    <span className='codicon codicon-debug-stop' /> {nls.localize('lightningflow/simulation/stop', 'Stop')}</button>}
                {r.rtl && <a className='lf-link' title={nls.localize('lightningflow/simulation/rtlSchematicTitle', 'Hierarchy diagram of the RTL this run exported ({0})', 'export/core.sv')}
                    onClick={() => this.commands.executeCommand('lightningflow.schematic.open', FileUri.create(r.rtl!))}>
                    <span className='codicon codicon-circuit-board' /> {nls.localize('lightningflow/simulation/rtlSchematic', 'RTL schematic')}</a>}
                <a className='lf-link' title={`${r.dir}/run.json`} onClick={() => this.openFile(`${r.dir}/run.json`)}>{r.id}</a>
            </div>
            {verdict.text && <div className={`lf-sim-verdict ${verdict.ok === false ? 'lf-bad' : verdict.ok ? 'lf-good' : ''}`}>
                <span className={`codicon ${verdict.ok === false ? 'codicon-error' : verdict.ok ? 'codicon-pass-filled' : 'codicon-info'}`} /> {verdict.text}</div>}
            <div className='lf-sim-tabs'>
                <PaneTabs<Page> tabs={[
                    { id: 'summary', label: nls.localize('lightningflow/simulation/pageSummary', 'Summary') },
                    ...(spice ? [] : [{ id: 'cross' as const, label: nls.localize('lightningflow/simulation/pageCross', 'Cross-check') }]),
                    { id: 'log', label: nls.localize('lightningflow/simulation/pageLog', 'Log') },
                    { id: 'artifacts', label: nls.localize('lightningflow/simulation/pageArtifacts', 'Artifacts') },
                ]} active={this.page} onChange={p => this.setPage(p)} />
            </div>
            <div className='lf-pds-body'>
                {this.page === 'summary' && (spice ? this.renderSpice(r) : this.renderSummary(r))}
                {this.page === 'cross' && this.renderCross(r)}
                {this.page === 'log' && this.renderLog(r)}
                {this.page === 'artifacts' && this.renderArtifacts(r)}
            </div>
        </div>;
    }

    protected failMessage(e: unknown): void {
        this.messages.error(e instanceof Error ? e.message : String(e));
    }

    /**
     * Run / Run to here 的入口：声明了 params_schema 的环节先弹参数表单（取消 = 什么都不做、不落文件），其余环节直接启动，行为与原来一致。
     * 启动前先问扩展有没有接手（比如把环节转到别的视图去填）；表单的预填、Run to here 前置环节的参数也由扩展给出，没有扩展意见时表单用缺省、前置环节不带参数。
     */
    protected async launchStage(stage: FlowStage, run: string, to: boolean): Promise<void> {
        let params: Record<string, unknown> | undefined;
        if (await this.extensions.beforeLaunch(stage, run, to)) {
            return;
        }
        if (stage.paramsSchema) {
            const { prefill, gap } = await this.extensions.prefill(stage, run, this.model.stages.entries(run));
            params = await new StageParamsDialog(stage, run, to ? nls.localize('lightningflow/simulation/runTo', 'Run to here') : nls.localize('lightningflow/simulation/stageRun', 'Run'),
                nls.localize('lightningflow/simulation/paramsTitle', 'Parameters: {0}', stage.id), prefill, gap).open();
            if (!params) {
                return;
            }
        }
        await (to ? this.runner.runTo(stage, run, params, await this.extensions.priorParams(stage, run, this.priorStages(stage, run))) : this.runner.run(stage, run, params));
    }

    /** Run to here 里排在目标前面的环节 */
    protected priorStages(target: FlowStage, run: string): FlowStage[] {
        const { plan } = planChain(this.runner.all, target.id, this.runner.viewsOf(run));
        return plan.filter(x => x !== target.id).map(id => this.runner.stage(id)!);
    }

    /** 产物 kind 的链接：这个环节的 manifest 里有这种产物就链到 Results 里它那一组（版图 gds 不在 Results 里画） */
    protected renderProduces(id: string, stage: FlowStage, ready: boolean): React.ReactNode {
        const results = this.model.artifacts.resultsOf(id) ?? [];
        return stage.produces.map(kind => {
            const shown = ready && kind !== 'gds' && results.some(r => r.stage === stage.id && r.manifest?.artifacts.some(a => a.kind === kind));
            return shown
                ? <a key={kind} className='lf-link lf-run-kind' title={nls.localize('lightningflow/simulation/showInResults', 'Show in Results')}
                    onClick={() => this.showResults(stage.id)}>{kind}</a>
                : <span key={kind} className='lf-muted lf-run-kind'>{kind}</span>;
        });
    }

    /** SiEPIC EBeam 四个环节的结果摘要（stage.json metrics 原样，只读）；工艺外器件明示用理论模型 */
    protected renderSiepicResult(id: string, read: StageRead): React.ReactNode {
        const r: SiepicSummary | undefined = siepicSummary(id, read);
        if (!r) {
            return undefined;
        }
        let text: string;
        switch (r.stage) {
            case 'siepic_drc':
                text = r.violations ? nls.localize('lightningflow/simulation/siepicDrc', 'EBeam rule check: {0} violations{1}', r.violations, r.rules.length ? ` (${r.rules.join(', ')})` : '')
                    : nls.localize('lightningflow/simulation/siepicDrcClean', 'EBeam rule check: no violations');
                break;
            case 'siepic_verify':
                text = nls.localize('lightningflow/simulation/siepicVerify', 'Layout verification: {0} errors, {1} components, {2}', r.errors, r.components,
                    r.connected ? nls.localize('lightningflow/simulation/siepicConnected', 'connected') : nls.localize('lightningflow/simulation/siepicNotConnected', 'not fully connected'));
                break;
            case 'siepic_netlist':
                text = nls.localize('lightningflow/simulation/siepicNetlist', 'Netlist: {0} components, {1} nets, waveguide {2} µm', r.components, r.nets, r.wgLengthUm)
                    + (r.offProcess.length ? ` · ${nls.localize('lightningflow/simulation/siepicOffProcess', 'not in the EBeam process (theory model): {0}', r.offProcess.join(', '))}` : '');
                break;
            default:
                text = nls.localize('lightningflow/simulation/siepicSim', 'S-parameters: {0} points{1}, {2} ports', r.points,
                    r.rangeNm ? `, ${r.rangeNm[0]}–${r.rangeNm[1]} nm` : '', r.ports);
        }
        return <div className='lf-run-stage-result' data-testid='siepic-result' data-stage={r.stage} data-tone={r.tone}>
            <div className={r.tone === 'good' ? 'lf-good' : r.tone === 'bad' ? 'lf-bad' : ''}>{text}</div>
        </div>;
    }

    /** siepic_sim 跑完后的 S 参数曲线（环节表下面，表宽） */
    protected renderSiepicCurves(run: string, entries: Array<{ id: string; read: StageRead }>, dir: string): React.ReactNode {
        const e = entries.find(x => x.id === SIEPIC_SIM_STAGE);
        if (!siepicSummary(SIEPIC_SIM_STAGE, e?.read)) {
            return undefined;
        }
        return <div className='lf-run-siepic-curves' data-testid='siepic-sparams'>
            <div className='lf-run-stages-title'>{nls.localize('lightningflow/simulation/siepicCurves', 'Transmission (siepic_sim)')}</div>
            <SiepicSparamsChart key={run} model={this.model.artifacts} dir={`${dir}/${SIEPIC_SIM_STAGE}`} />
        </div>;
    }

    /** 环节依赖的只读说明：缺哪些必选输入（原因取自注册表）、哪些可选输入走缺省；不影响 Run 是否可点 */
    protected renderInputGaps(stage: FlowStage, views: Map<string, StageView>): React.ReactNode {
        const gaps = this.runner.inputGaps(stage, views);
        if (!gaps || (!gaps.missing.length && !gaps.inputs_defaulted.length)) {
            return undefined;
        }
        return <div className='lf-run-stage-inputs'>
            {gaps.missing.map(m => <div key={m.kind} className='lf-bad lf-run-stage-input-missing' data-kind={m.kind} title={m.hint}>
                <span className='codicon codicon-warning' /> {nls.localize('lightningflow/simulation/inputMissing', 'Missing input {0}', m.kind)}
                {m.produced_by.length > 0 && <span className='lf-muted'> {nls.localize('lightningflow/simulation/inputFrom', '(from {0})', m.produced_by.join(' / '))}</span>}
            </div>)}
            {gaps.inputs_defaulted.map(d => <span key={d.kind} className='lf-muted lf-run-stage-input-default' data-kind={d.kind}
                title={[nls.localize('lightningflow/simulation/inputDefault', 'Input {0}: default if not given', d.kind), d.default_desc].filter(Boolean).join('\n')}>
                {nls.localize('lightningflow/simulation/inputDefaultShort', 'default {0}', d.kind)}{' '}
            </span>)}
        </div>;
    }

    protected showResults(stage: string): void {
        const group = this.node.querySelector(`.lf-run-result-group[data-stage="${CSS.escape(stage)}"]`) ?? this.node.querySelector('.lf-run-results');
        // 有图的分组是 display: contents，没有盒子可滚，滚到它的第一格
        (group?.firstElementChild ?? group)?.scrollIntoView({ block: 'nearest' });
    }

    /** 环节行右侧：Run / 运行到此环节 / Stop；前置没 ok 时置灰并写明缺哪个环节 */
    protected renderStageActions(id: string, stage: FlowStage, views: Map<string, StageView>): React.ReactNode {
        const gate = this.runner.gate(stage, views, id);
        const safe = RUN_ID_RE.test(id);
        const run = <button className='theia-button secondary lf-small lf-run-stage-run' disabled={gate.kind !== 'run' || !safe}
            title={!safe ? nls.localize('lightningflow/simulation/unsafeRunId', 'The run directory name has characters that are not safe in a shell command')
                : gate.kind === 'run' ? stage.command.split('{run}').join(`out/runs/${id}`) : undefined}
            onClick={() => this.launchStage(stage, id, false).catch(e => this.failMessage(e))}>
            <span className='codicon codicon-play' /> {nls.localize('lightningflow/simulation/stageRun', 'Run')}</button>;
        switch (gate.kind) {
            case 'ready':
                return this.renderRunAgain(id, stage, safe);
            case 'running':
                return this.runner.isLaunched(id, stage.id)
                    ? <button className='theia-button secondary lf-small' onClick={() => this.runner.stop(id, stage.id).catch(e => this.failMessage(e))}>
                        <span className='codicon codicon-debug-stop' /> {nls.localize('lightningflow/simulation/stop', 'Stop')}</button>
                    : undefined;
            case 'blocked': {
                const chain = planChain(this.runner.all, stage.id, views);
                return <>
                    {run}
                    <span className='lf-muted lf-run-stage-needs'>{nls.localize('lightningflow/simulation/stageNeeds', 'needs {0}', gate.missing.join(', '))}</span>
                    {safe && !chain.running && !this.runner.isBusy(id) && <button className='theia-button secondary lf-small lf-run-stage-to'
                        title={nls.localize('lightningflow/simulation/runToTitle', 'Run {0}, one after another, stopping at the first one that does not finish ok', chain.plan.join(' → '))}
                        onClick={() => this.launchStage(stage, id, true).catch(e => this.failMessage(e))}>
                        <span className='codicon codicon-run-below' /> {nls.localize('lightningflow/simulation/runTo', 'Run to here')}</button>}
                </>;
            }
            default:
                return views.get(stage.id)?.state === 'failed' ? <>{run}{this.renderRunAgain(id, stage, safe)}</> : run;
        }
    }

    /** ready / failed 环节的 Run again：带上次参数（可改），新开运行目录，旧运行与旧结果不动 */
    protected renderRunAgain(id: string, stage: FlowStage, safe: boolean): React.ReactNode {
        const busy = this.runner.isBusy(id) || this.runner.isLaunched(id, stage.id);
        return <button className='theia-button secondary lf-small lf-run-stage-again' data-testid='stage-run-again' disabled={!safe || busy}
            title={nls.localize('lightningflow/simulation/runAgainTitle', 'Run {0} again in a new run, starting from the same upstream results. This run and its results are kept.', stage.id)}
            onClick={() => this.runAgain(stage, id).catch(e => this.failMessage(e))}>
            <span className='codicon codicon-debug-rerun' /> {nls.localize('lightningflow/simulation/stageRunAgain', 'Run again')}</button>;
    }

    protected async runAgain(stage: FlowStage, run: string): Promise<void> {
        let params: Record<string, unknown> | undefined;
        if (stage.paramsSchema) {
            const last = this.model.stages.entries(run).find(e => e.id === stage.id)?.read;
            const prior = last && !('unreadable' in last) ? last.params : undefined;
            params = await new StageParamsDialog(stage, run, nls.localize('lightningflow/simulation/stageRunAgain', 'Run again'),
                nls.localize('lightningflow/simulation/paramsTitle', 'Parameters: {0}', stage.id),
                prior ? { from: nls.localize('lightningflow/simulation/lastRunOf', 'the last run of this stage'), params: prior } : undefined).open();
            if (!params) {
                return;
            }
        }
        await this.runner.runAgain(stage, run, params);
    }

    /**
     * 环节 ok 且注册表声明了 layout_gds 产物：Open in Layout（与 ring.gds 同一条路径：走 Layout 的打开器，同目录同名 .lyp 取图层配色，
     * 超过设置的大小先提示）。没有产物（环节没跑、失败、PNR_BACKEND=none 时 pnr 根本没产出）就不出入口
     */
    protected renderOpenInLayout(dir: string, stage: FlowStage, e: { view: StageView; read: StageRead } | undefined): React.ReactNode {
        const files = e ? layoutGdsOf(stage, e.read, e.view.state) : [];
        return files.map(f => <button key={f} className='theia-button secondary lf-small lf-run-stage-layout' data-testid='stage-open-layout' data-file={f}
            title={`${dir}/${stage.id}/${f}`} onClick={() => this.openFile(`${dir}/${stage.id}/${f}`)}>
            <span className='codicon codicon-layers' /> {files.length > 1
                ? nls.localize('lightningflow/simulation/openInLayoutFile', 'Open {0} in Layout', f)
                : nls.localize('lightningflow/simulation/openInLayout', 'Open in Layout')}</button>);
    }

    /** 接力的进度或结果：正在跑哪一环节，或停在哪一环节、原因 */
    protected renderChain(id: string): React.ReactNode {
        const chain = this.runner.chainOf(id);
        if (!chain) {
            return undefined;
        }
        if (!chain.done) {
            return <div className='lf-run-chain'><span className='codicon codicon-loading codicon-modifier-spin' /> {nls.localize('lightningflow/simulation/chainRunning',
                'Running {0} ({1})', chain.current ?? '…', chain.plan.join(' → '))}
            {chain.current && <button className='theia-button secondary lf-small' onClick={() => this.runner.stop(id, chain.current!).catch(e => this.failMessage(e))}>
                <span className='codicon codicon-debug-stop' /> {nls.localize('lightningflow/simulation/stop', 'Stop')}</button>}</div>;
        }
        return chain.failed
            ? <div className='lf-run-chain lf-bad'><span className='codicon codicon-error' /> {nls.localize('lightningflow/simulation/chainStopped', 'Stopped at {0}: {1}', chain.failed.stage, chain.failed.message)}</div>
            : <div className='lf-run-chain lf-muted'><span className='codicon codicon-pass-filled' /> {nls.localize('lightningflow/simulation/chainDone', 'Reached {0}', chain.target)}</div>;
    }

    /**
     * Stages 区：环节注册表（scripts/common/flow-stages.json）里与这个运行有关的环节，加上运行目录下注册表不认识的、有 stage.json 的环节（环节 id = 子目录名）。
     * 状态按 docs/mlir/03-layout.md §11.4 由读取方判定（running 超过 5 分钟没有心跳显示 failed），不改写文件；注册表里的环节带 Run 按钮。
     * 没有注册表（或不合格）时只显示运行目录下的环节，没有 Run；ngspice 运行没有心跳，不出这一区
     */
    protected renderStages(id: string, dir: string, opts: { arch?: string; registry: boolean } = { registry: true }): React.ReactNode {
        const entries = this.model.stages.entries(id);
        const views = new Map(entries.map(e => [e.id, e.view]));
        const stages = opts.registry ? visibleStages(this.runner.all, entries.map(e => e.id), opts.arch) : [];
        const extra = entries.filter(e => !stages.some(s => s.id === e.id));
        const error = opts.registry ? this.runner.error : undefined;
        if (!stages.length && !extra.length && !error) {
            return undefined;
        }
        const planned = { state: 'planned' as const };
        const stale = this.stale.staleOf(id);
        return <div className='lf-run-stages'>
            <div className='lf-run-stages-title'>{nls.localize('lightningflow/simulation/runStages', 'Stages')}
                {stages.length > 0 && this.extensions.stagesToolbar(id, stages)}
            </div>
            {error && <div className='lf-muted lf-run-registry-error'><span className='codicon codicon-warning' /> {nls.localize('lightningflow/simulation/registryInvalid',
                'The stage registry {0} is not usable ({1}); stages cannot be run from here.', 'scripts/common/flow-stages.json', error)}</div>}
            <table className='lf-run-table lf-run-stage-table'>
                <thead><tr>
                    <th>{nls.localize('lightningflow/simulation/colStage', 'Stage')}</th>
                    <th>{nls.localize('lightningflow/simulation/colState', 'State')}</th>
                    {stages.length > 0 && <th>{nls.localize('lightningflow/simulation/colProduces', 'Produces')}</th>}
                    {stages.length > 0 && <th />}
                </tr></thead>
                <tbody>
                    {stages.map(st => {
                        const e = entries.find(x => x.id === st.id);
                        const ready = e?.view.state === 'ready';
                        return <tr key={st.id} className='lf-run-stage-row' data-stage={st.id}>
                            <td>{e?.read
                                ? <a className='lf-link' title={`${dir}/${st.id}/stage.json`} onClick={() => this.openFile(`${dir}/${st.id}/stage.json`)}>{st.id}</a>
                                : <span>{st.id}</span>}
                            <div className='lf-muted lf-run-stage-label' title={`${st.label}\n${st.command}`}>{envLabel(st.env, this.execTarget)}<InfoTip text={st.label} /></div>
                            {this.renderInputGaps(st, views)}</td>
                            <td><RunStageBadge view={e?.view ?? planned} />{stale.has(st.id) && <ProcessStaleBadge info={stale.get(st.id)!} where='stage' />}{this.renderSiepicResult(st.id, e?.read)}{this.extensions.stageStatus(st.id, e?.read)}</td>
                            <td>{this.renderProduces(id, st, ready)}{e?.view.hybrid && <><br /><HybridMark hybrid={e.view.hybrid} /></>}</td>
                            <td className='lf-run-stage-actions'>{this.renderStageActions(id, st, views)}{this.renderOpenInLayout(dir, st, e)}</td>
                        </tr>;
                    })}
                    {extra.map(e => <tr key={e.id} className='lf-run-stage-row' data-stage={e.id}>
                        <td><a className='lf-link' title={`${dir}/${e.id}/stage.json`} onClick={() => this.openFile(`${dir}/${e.id}/stage.json`)}>{e.id}</a></td>
                        <td><RunStageBadge view={e.view} />{stale.has(e.id) && <ProcessStaleBadge info={stale.get(e.id)!} where='stage' />}{this.renderSiepicResult(e.id, e.read)}{this.extensions.stageStatus(e.id, e.read)}</td>
                        {stages.length > 0 && <td />}
                        {stages.length > 0 && <td />}
                    </tr>)}
                </tbody>
            </table>
            {this.extensions.stageTableFooter(id, entries)}
            {this.renderSiepicCurves(id, entries, dir)}
            {this.renderTiming(dir, stages, entries, stale)}
            {this.renderChain(id)}
        </div>;
    }

    /** 后端不认识的运行（环节里没有 sim / rtl / spice）或结果目录：环节表与 Results */
    protected renderOther(id: string): React.ReactNode {
        const dir = this.model.runDir(id)!;
        const resultDir = this.model.artifacts.isResultDir(id);
        const summary = resultDir ? undefined : this.model.stages.runSummary(id);
        return <div className='lf-pds-page'>
            <div className='lf-pds-header'>
                <span className='lf-dse-name'>{id}</span>
                {summary && <RunStageBadge view={{ ...summary, reason: undefined }} />}
                <span className='lf-grow' />
                <span className='lf-muted' title={dir}>{resultDir ? id : `out/runs/${id}`}</span>
            </div>
            <div className='lf-pds-body'>
                {!resultDir && this.renderStages(id, dir)}
                {!resultDir && this.extensions.runPanels(id)}
                <RunResults model={this.model.artifacts} id={id} showEmpty openFile={f => this.openFile(f)} />
            </div>
        </div>;
    }

    protected renderSummary(r: SimRun): React.ReactNode {
        const t1 = r.tiers.find(t => t.tier === 1)?.cycles;
        return <>
            <table className='lf-run-table lf-sim-table'>
                <thead><tr>
                    <th>{nls.localize('lightningflow/simulation/colTier', 'Tier')}</th>
                    <th>{nls.localize('lightningflow/simulation/colState', 'State')}</th>
                    <th className='lf-num'>{nls.localize('lightningflow/simulation/colCycles', 'Cycles')}</th>
                    <th className='lf-num'>{nls.localize('lightningflow/simulation/colDeltaT1', 'Δ vs T1')}</th>
                    <th>{nls.localize('lightningflow/simulation/colChecks', 'Checks')}</th>
                    <th className='lf-num'>{nls.localize('lightningflow/simulation/colStalls', 'Stalls')}</th>
                    <th className='lf-num'>{nls.localize('lightningflow/simulation/colTime', 'Time')}</th>
                </tr></thead>
                <tbody>{r.tiers.map(t => <tr key={t.tier} className={t.state === 'absent' ? 'lf-muted' : ''}>
                    <td>{tierLabel(t.tier)}</td>
                    <td className='lf-sim-state' title={t.note}><span className={`codicon ${TIER_ICON[t.state]}`} /> {tierStateLabel(t)}
                        {t.note && t.state !== 'ok' && <span className='lf-muted'> — {t.note}</span>}</td>
                    <td className='lf-num'>{fmtCycles(t.cycles)}</td>
                    <td className='lf-num'>{t.tier > 1 && t.cycles !== undefined && t1 ? formatDelta(t.cycles / t1 - 1) : '—'}</td>
                    <td>{t.checks.filter(c => c.kind !== 'delta').map((c, i) => <span key={i} className={`lf-sim-check ${c.ok === false ? 'lf-bad' : c.ok ? 'lf-good' : ''}`}>
                        {c.ok === false ? '✗' : c.ok ? '✓' : '·'} {checkLabel(c)}</span>)}</td>
                    <td className='lf-num'>{t.stalls ?? '—'}</td>
                    <td className='lf-num' title={t.compileSeconds !== undefined ? nls.localize('lightningflow/simulation/compileTime', 'compile {0}', fmtSeconds(t.compileSeconds)) : undefined}>
                        {fmtSeconds(t.seconds)}{t.compileSeconds !== undefined && <span className='lf-muted'> + {fmtSeconds(t.compileSeconds)}</span>}</td>
                </tr>)}</tbody>
            </table>
            {this.renderStages(r.id, r.dir, { arch: r.design && /^arch\/([^/]+)\//.exec(r.design)?.[1], registry: r.kind !== 'spice' })}
            <RunResults model={this.model.artifacts} id={r.id} showEmpty={false} openFile={f => this.openFile(f)} />
            {!r.input.recorded && <div className='lf-muted lf-sim-foot'>{nls.localize('lightningflow/simulation/inputFoot', '* input inferred from the workload.')}</div>}
        </>;
    }

    /** ngspice 运行的 Summary：.meas 测量值（ngspice 日志里的原行作提示） */
    protected renderSpice(r: SimRun): React.ReactNode {
        const sp = r.spice!;
        const st = r.stages.spice;
        if (r.status === 'running') {
            return <div className='lf-muted'>{nls.localize('lightningflow/simulation/spiceRunning', 'ngspice is running…')}</div>;
        }
        return <>
            {!sp.measures.length ? <div className='lf-muted'>{r.status === 'done'
                ? nls.localize('lightningflow/simulation/noMeasures', 'No .meas statements in the testbench.')
                : nls.localize('lightningflow/simulation/noMeasuresFailed', 'No measurements: see the Log page.')}</div>
                : <table className='lf-run-table lf-sim-table'>
                    <thead><tr>
                        <th>{nls.localize('lightningflow/simulation/colMeasure', 'Measurement')}</th>
                        <th className='lf-num'>{nls.localize('lightningflow/simulation/colValue', 'Value')}</th>
                        <th className='lf-num'>{nls.localize('lightningflow/simulation/colRaw', 'Raw')}</th>
                    </tr></thead>
                    <tbody>{sp.measures.map(x => <tr key={x.name}>
                        <td>{x.name}</td>
                        <td className={`lf-num ${x.value === null ? 'lf-bad' : ''}`}>{fmtMeasure(x.value)}</td>
                        <td className='lf-num lf-muted'>{x.value === null ? '—' : x.value.toExponential(5)}</td>
                    </tr>)}</tbody>
                </table>}
            {r.status === 'done' && <div className='lf-muted lf-sim-foot'>
                {st?.elapsed !== undefined && <>{nls.localize('lightningflow/simulation/spiceElapsed', 'ngspice took {0}.', fmtSeconds(st.elapsed))} </>}
            </div>}
            {sp.modelDraft && this.renderDraft(sp.modelDraft)}
            {sp.modelDraft && this.renderCompare(r, sp.modelDraft, sp.modelCompare)}
        </>;
    }

    /** 模型对晶体管级：按钮、各输出的误差、同名测量值对照、叠加波形 */
    protected renderCompare(r: SimRun, d: ModelDraft, c: ModelCompare | undefined): React.ReactNode {
        const busy = this.comparing === r.id;
        const stale = c && !c.error && c.at < d.at;
        const pct = (v: number) => Number.isFinite(v) ? `${(v * 100).toFixed(1)} %` : '—';
        const rel = (a: number | null, b: number | null) => a === null || b === null || a === 0 ? '—' : `${((b - a) / Math.abs(a) * 100).toFixed(1)} %`;
        return <div className='lf-sim-draft'>
            <div className='lf-pds-config-title'>{nls.localize('lightningflow/simulation/compareHeading', 'Model vs transistor level')}
                <button className='theia-button secondary lf-small lf-sim-compare-btn' disabled={!!this.comparing}
                    title={nls.localize('lightningflow/simulation/compareTitle', 'Compile the Verilog-A draft (as it is now in models/) with OpenVAF, put it into the same testbench in place of the circuit and run ngspice')}
                    onClick={() => this.compareModel(r)}>
                    <span className={`codicon ${busy ? 'codicon-loading codicon-modifier-spin' : 'codicon-play'}`} /> {c ? nls.localize('lightningflow/simulation/compareAgain', 'Compare again') : nls.localize('lightningflow/simulation/compareButton', 'Compare with transistor level')}</button>
                {c?.waveform && !c.error && <button className='theia-button secondary lf-small' onClick={() => this.openCompare(c)}>
                    <span className='codicon codicon-pulse' /> {nls.localize('lightningflow/simulation/compareOverlay', 'Open overlay')}</button>}
            </div>
            {c?.error && <div className='lf-error lf-pds-err' title={c.log}>{c.error}</div>}
            {stale && <div className='lf-warn'><span className='codicon codicon-warning' /> {nls.localize('lightningflow/simulation/compareStale', 'Made with an earlier draft; compare again.')}</div>}
            {c && !c.error && <>
                <table className='lf-run-table lf-sim-table'>
                    <thead><tr>
                        <th>{nls.localize('lightningflow/simulation/colOutput', 'Output')}</th>
                        <th className='lf-num'>{nls.localize('lightningflow/simulation/colSwing', 'Swing (transistor)')}</th>
                        <th className='lf-num'>{nls.localize('lightningflow/simulation/colRms', 'RMS error')}</th>
                        <th className='lf-num'>{nls.localize('lightningflow/simulation/colMax', 'Max error')}</th>
                        <th className='lf-num'>{nls.localize('lightningflow/simulation/colNrmse', 'RMS / swing')}</th>
                    </tr></thead>
                    <tbody>{c.signals.map(s => <tr key={s.name}>
                        <td className='lf-code'>{s.name}</td>
                        <td className='lf-num'>{fmtMeasure(s.swing)} V</td>
                        <td className='lf-num'>{fmtMeasure(s.rms)} V</td>
                        <td className='lf-num'>{fmtMeasure(s.max)} V</td>
                        <td className={`lf-num ${s.nrmse > 0.1 ? 'lf-warn' : 'lf-good'}`}>{pct(s.nrmse)}</td>
                    </tr>)}</tbody>
                </table>
                {c.measures.length > 0 && <table className='lf-run-table lf-sim-table'>
                    <thead><tr>
                        <th>{nls.localize('lightningflow/simulation/colMeasure', 'Measurement')}</th>
                        <th className='lf-num'>{nls.localize('lightningflow/simulation/colTransistor', 'Transistor')}</th>
                        <th className='lf-num'>{nls.localize('lightningflow/simulation/colModel', 'Model')}</th>
                        <th className='lf-num'>Δ</th>
                    </tr></thead>
                    <tbody>{c.measures.map(m => <tr key={m.name}>
                        <td>{m.name}</td>
                        <td className='lf-num'>{fmtMeasure(m.transistor)}</td>
                        <td className='lf-num'>{fmtMeasure(m.model)}</td>
                        <td className='lf-num lf-muted'>{rel(m.transistor, m.model)}</td>
                    </tr>)}</tbody>
                </table>}
                <div className='lf-muted lf-sim-foot'>
                    <span title={nls.localize('lightningflow/simulation/compareFootHint', 'Errors are taken on a uniform time grid over the whole run.')}>{new Date(c.at).toLocaleString()}</span>
                    {c.deck && <> · <a className='lf-link' onClick={() => this.openFile(c.deck!)}>{nls.localize('lightningflow/simulation/compareDeck', 'netlist')}</a></>}
                </div>
            </>}
        </div>;
    }

    /** 上次生成的行为模型初稿：参数（来源、是否提取出来）、检查结果、文件 */
    protected renderDraft(d: ModelDraft): React.ReactNode {
        const root = this.model.root;
        const role = (p: ModelDraft['ports'][number]) => `${p.name}${p.role === 'input' && p.current ? ' (I)' : ''}${p.differential ? `/${p.differential}` : ''}`;
        const ports = (r: string) => d.ports.filter(p => p.role === r && !d.ports.some(q => q.differential === p.name)).map(role).join(', ') || '—';
        return <div className='lf-sim-draft'>
            <div className='lf-pds-config-title'>{nls.localize('lightningflow/simulation/draftHeading', 'Behavioral model draft')} <b>{d.module}</b>
                <span className='lf-muted'> · {d.dut.kind === 'instance' ? nls.localize('lightningflow/simulation/draftDutInstance', 'subcircuit instance {0}', d.dut.instance ?? '') : nls.localize('lightningflow/simulation/draftDutTestbench', 'whole testbench top level')}
                    · {new Date(d.at).toLocaleString()}</span></div>
            <div className='lf-muted'>{nls.localize('lightningflow/simulation/draftPorts', 'Inputs: {0} · Outputs: {1} · Supplies: {2}', ports('input'), ports('output'), ports('supply'))}</div>
            <table className='lf-run-table lf-sim-table'>
                <thead><tr>
                    <th>{nls.localize('lightningflow/simulation/colParam', 'Parameter')}</th>
                    <th className='lf-num'>{nls.localize('lightningflow/simulation/colValue', 'Value')}</th>
                    <th>{nls.localize('lightningflow/simulation/colSource', 'Source')}</th>
                </tr></thead>
                <tbody>{d.params.map(p => <tr key={p.name}>
                    <td className='lf-code'>{p.name}</td>
                    <td className='lf-num'>{fmtMeasure(p.value)} {p.unit}</td>
                    <td className={p.extracted ? 'lf-muted' : 'lf-warn'} title={p.note}>{p.extracted ? '' : <><span className='codicon codicon-warning' /> </>}{p.source}{p.note ? ' *' : ''}</td>
                </tr>)}</tbody>
            </table>
            <div className='lf-sim-draft-checks'>
                {d.checks.map(c => <span key={c.tool} className={c.ok ? 'lf-good' : 'lf-bad'} title={c.log}>
                    <span className={`codicon ${c.ok ? 'codicon-pass-filled' : 'codicon-error'}`} /> {c.tool}</span>)}
                {d.files.map(f => <a key={f} className='lf-link' title={f} onClick={() => root && this.openFile(`${root}/${f}`)}>
                    <span className='codicon codicon-go-to-file' /> {f.split('/').pop()}</a>)}
            </div>
            {d.notes.map(n => <div key={n} className='lf-muted'>{n}</div>)}
            <div className='lf-muted lf-sim-foot'>{nls.localize('lightningflow/simulation/draftFoot', 'Draft model, not for sign-off.')}<InfoTip text={nls.localize('lightningflow/simulation/draftFootHint', 'Linear gain, output limits, one pole and a pure delay (RNM only), plus the supply current. Review the parameters marked with a warning.')} /></div>
        </div>;
    }

    protected renderCross(r: SimRun): React.ReactNode {
        const c = this.compare;
        if (!c || c.loading) {
            return <div className='lf-muted'>{nls.localize('lightningflow/simulation/comparing', 'Comparing output tensors…')}</div>;
        }
        if (!c.rows?.length) {
            return <div className='lf-muted'>{nls.localize('lightningflow/simulation/noOutputs', 'This run has no output tensors to compare (tier{0}_out.npy).', 'N')}</div>;
        }
        return <>
            <table className='lf-run-table lf-sim-table'>
                <thead><tr>
                    <th>{nls.localize('lightningflow/simulation/colCompare', 'Compare')}</th>
                    <th>{nls.localize('lightningflow/simulation/colShape', 'Shape')}</th>
                    <th className='lf-num'>{nls.localize('lightningflow/simulation/colElements', 'Elements')}</th>
                    <th className='lf-num'>{nls.localize('lightningflow/simulation/colMismatches', 'Mismatches')}</th>
                    <th className='lf-num'>{nls.localize('lightningflow/simulation/colMaxAbs', 'Max |Δ|')}</th>
                    <th>{nls.localize('lightningflow/simulation/colFirst', 'First mismatch')}</th>
                </tr></thead>
                <tbody>{c.rows.map(x => <tr key={x.a}>
                    <td>{x.a} vs {x.b}</td>
                    {x.error ? <td colSpan={5} className='lf-error'>{x.error}</td> : <>
                        <td>{x.shape?.join(' × ')} <span className='lf-muted'>{x.dtype}</span></td>
                        <td className='lf-num'>{x.elements?.toLocaleString('en-US')}</td>
                        <td className={`lf-num ${x.mismatches ? 'lf-bad' : 'lf-good'}`}>{x.mismatches?.toLocaleString('en-US')}</td>
                        <td className='lf-num'>{x.maxAbs}</td>
                        <td>{x.first ? `[${x.first.join(', ')}]` : '—'}</td>
                    </>}
                </tr>)}</tbody>
            </table>
            <div className='lf-muted lf-sim-foot'>{nls.localize('lightningflow/simulation/crossFoot', 'Reference: tier 2.')}</div>
        </>;
    }

    protected renderLog(r: SimRun): React.ReactNode {
        const files = this.logFiles(r);
        return <div className='lf-sim-log'>
            <div className='lf-sim-log-bar'>
                <select className='theia-select' value={this.logFile ?? ''} onChange={e => { this.logFile = e.currentTarget.value; this.log = undefined; this.pollLog(); }}>
                    {files.map(f => <option key={f.file} value={f.file}>{f.label}</option>)}
                </select>
                {this.logFile && <a className='lf-link' onClick={() => this.openFile(this.logFile!)}>{nls.localize('lightningflow/simulation/openInEditor', 'Open in editor')}</a>}
                {this.log && <span className='lf-muted'>{this.log.size.toLocaleString('en-US')} B</span>}
            </div>
            <pre className='lf-sim-log-text' ref={el => { if (el) { el.scrollTop = el.scrollHeight; } }}>{this.log?.text || nls.localize('lightningflow/simulation/emptyLog', '(empty)')}</pre>
        </div>;
    }

    protected renderArtifacts(r: SimRun): React.ReactNode {
        const rows = [r.stages.sim, r.stages.rtl, r.stages.spice].filter(Boolean).flatMap(st => st!.artifacts.map(a => ({ stage: st!.name, ...a })));
        if (!rows.length) {
            return <div className='lf-muted'>{nls.localize('lightningflow/simulation/noArtifacts', 'No artifacts recorded yet.')}</div>;
        }
        return <table className='lf-run-table lf-sim-table'>
            <thead><tr>
                <th>{nls.localize('lightningflow/simulation/colFile', 'File')}</th>
                <th>{nls.localize('lightningflow/simulation/colKind', 'Kind')}</th>
                <th className='lf-num'>{nls.localize('lightningflow/simulation/colSize', 'Size')}</th>
            </tr></thead>
            <tbody>{rows.map(a => {
                const file = `${r.dir}/${a.stage}/${a.path}`;
                const openable = a.kind !== 'npy' && a.kind !== 'raw';
                return <tr key={file}>
                    <td>{openable ? <a className='lf-link' onClick={() => a.kind === 'vcd' && r.kind === 'spice' ? this.openWaveform(r) : this.openFile(file)}>{a.stage}/{a.path}</a> : `${a.stage}/${a.path}`}</td>
                    <td className='lf-muted'>{a.kind ?? ''}</td>
                    <td className='lf-num'>{a.bytes?.toLocaleString('en-US') ?? '—'}</td>
                </tr>;
            })}</tbody>
        </table>;
    }
}

/** 打开 / 切到 Run 标签页（Simulation 主区域；可关闭，Runs 里点一次运行再打开） */
@injectable()
export class SimRunTabs {

    @inject(WidgetManager)
    protected readonly widgetManager!: WidgetManager;

    @inject(ApplicationShell)
    protected readonly shell!: ApplicationShell;

    async show(): Promise<void> {
        const w = await this.widgetManager.getOrCreateWidget(SIM_RUN_WIDGET_ID);
        if (!w.isAttached) {
            await this.shell.addWidget(w, { area: 'main' });
        }
        await this.shell.activateWidget(w.id);
    }
}
