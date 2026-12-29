import * as React from 'react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { Message, OpenerService, open } from '@theia/core/lib/browser';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { CaseRow, CaseTable, TestSuite } from '../../common/dse-protocol';
import { WaveformManager } from '../waveform/waveform-manager';
import { MainAreaScopeService } from '../main-area-scope';
import { EmptyState, ListRow, Pane, PaneStatus, fmtSize, withNodes } from '../pane/pane';
import { WorkspaceIndex } from '../workspace-index';
import { SimulationModel } from './simulation-model';
import { nls } from '@theia/core/lib/common/nls';
import { fitsUiLanguage } from '../../common/ui-text';
import { SpiceTestbench } from '../../common/sim-run-protocol';
import { SimRunsModel } from './sim-runs-model';
import { SimRunExtensions } from './sim-run-extension';
import { SimRunTabs } from './sim-run-widget';
import { MessageService } from '@theia/core/lib/common/message-service';
import { ChipContextModel, ChipContextRows } from '../pane/chip-context';

export const SIM_WAVEFORMS_ID = 'lightningflow:simulation-waveforms';
export const SIM_SUITES_ID = 'lightningflow:simulation-suites';
export const SIM_TESTBENCHES_ID = 'lightningflow:simulation-testbenches';
export const SIM_FLOW_ID = 'lightningflow:simulation-flow';

/**
 * Simulation 视图容器里的一个 section（和资源管理器一样用 Theia 原生的 view container：可折叠、可拖动分隔条）。
 * 任何一个 section 显示时：主区域切到 Simulation（只显示 Surfer 标签页，一个都没有就开空白的），第一次还会加载数据。
 */
abstract class SimulationPart extends ReactWidget {

    @inject(WorkspaceIndex)
    protected readonly index!: WorkspaceIndex;

    @inject(SimulationModel)
    protected readonly model!: SimulationModel;

    @inject(OpenerService)
    protected readonly openerService!: OpenerService;

    @inject(WaveformManager)
    protected readonly waveforms!: WaveformManager;

    @inject(MainAreaScopeService)
    protected readonly scope!: MainAreaScopeService;

    @inject(SimRunExtensions)
    protected readonly runExtensions!: SimRunExtensions;

    protected abstract readonly partId: string;
    protected abstract readonly partLabel: string;

    @postConstruct()
    protected init(): void {
        this.id = this.partId;
        this.title.label = this.partLabel;
        this.title.caption = this.partLabel;
        this.addClass('lf-simulation');
        this.toDispose.push(this.model.onDidChange(() => this.update()));
        this.toDispose.push(this.waveforms.onDidChange(() => this.update()));
        this.update();
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        this.model.ensureLoaded();
        this.scope.enter('simulation');
        this.waveforms.ensureViewer();
    }

    /** 标题栏的刷新按钮（pane-toolbar.ts） */
    /** 标题栏的刷新按钮：工作区索引全量重扫（其他视图也跟着更新），再重读 */
    async refresh(): Promise<void> {
        await this.index.rescan().catch(() => undefined);
        return this.model.refresh();
    }

    protected openFile(fsPath: string, line?: number): void {
        open(this.openerService, FileUri.create(fsPath),
            line ? { selection: { start: { line: line - 1, character: 0 } } } : undefined);
    }

    protected render(): React.ReactNode {
        return <Pane>{this.renderPart()}</Pane>;
    }

    protected abstract renderPart(): React.ReactNode;

    /** 还在读、读失败、不是 accel-dse 仓库时的统一显示；返回 undefined 表示有数据 */
    /** none：没有 accel-dse RTL 测试时的提示，{0} 处放 test/RTL/；noneBase：公开版（没有 DSE，不存在 RTL 测试）的提示 */
    protected renderDseState(none: string, noneBase: string): React.ReactNode | undefined {
        const m = this.model;
        if (m.loadError) {
            return <div className='lf-pane-error'>{nls.localize('lightningflow/simulation/readFailed', 'Failed to read the simulation setup: {0}', m.loadError)}</div>;
        }
        if (!m.info) {
            return m.loading ? <PaneStatus state='busy'>{nls.localize('lightningflow/simulation/reading', 'Reading the simulation setup…')}</PaneStatus>
                : <div className='lf-pane-hint'>{this.runExtensions.dseSimulation() ? withNodes(none, <code>test/RTL/</code>) : noneBase}</div>;
        }
        return undefined;
    }
}

/** 工作区里的波形文件，点击用 Surfer 打开 */
@injectable()
export class SimWaveformsWidget extends SimulationPart {
    static readonly ID = SIM_WAVEFORMS_ID;
    protected readonly partId = SIM_WAVEFORMS_ID;
    protected readonly partLabel = nls.localize('lightningflow/simulation/waveforms', 'Waveforms');

    protected renderPart(): React.ReactNode {
        const waves = this.model.waves;
        if (!waves) {
            return <PaneStatus state='busy'>{nls.localize('lightningflow/simulation/searchingWaveforms', 'Searching for waveforms…')}</PaneStatus>;
        }
        if (!waves.length) {
            return <EmptyState icon='codicon-pulse' action={<button className='theia-button' onClick={() => this.waveforms.openBlank()}>
                <span className='codicon codicon-add' />{nls.localize('lightningflow/simulation/newSurferTab', 'New Surfer Tab')}</button>}>
                {nls.localize('lightningflow/simulation/noWaveforms', 'No .vcd / .fst / .ghw files in the workspace yet.')}</EmptyState>;
        }
        const open = new Set(this.waveforms.viewers().map(v => v.file));
        return waves.map(w => {
            const rel = this.model.relative(w.file);
            const slash = rel.lastIndexOf('/');
            return <ListRow key={w.file} icon='codicon-pulse' label={rel.slice(slash + 1)} detail={slash > 0 ? rel.slice(0, slash) : undefined}
                meta={fmtSize(w.size)} title={w.file} selected={open.has(w.file)} onClick={() => this.openFile(w.file)} />;
        });
    }
}

/** 对拍脚本和它们的用例表 */
@injectable()
export class SimSuitesWidget extends SimulationPart {
    static readonly ID = SIM_SUITES_ID;
    protected readonly partId = SIM_SUITES_ID;
    protected readonly partLabel = nls.localize('lightningflow/simulation/testSuites', 'Test Suites');
    protected expanded = new Set<string>();

    protected renderPart(): React.ReactNode {
        const state = this.renderDseState(nls.localize('lightningflow/simulation/noSuites', 'No test suites: RTL tests are not supported in this workspace ({0} not found).'),
            nls.localize('lightningflow/simulation/noSuitesBase', 'No test suites in this workspace.'));
        if (state) {
            return state;
        }
        const info = this.model.info!;
        return <>
            {info.errors.map(e => <div key={e} className='lf-pane-error'>{e}</div>)}
            {info.suites.map(s => this.renderSuite(s))}
        </>;
    }

    protected renderSuite(suite: TestSuite): React.ReactNode {
        const key = suite.file;
        const isOpen = this.expanded.has(key);
        const count = suite.tables.reduce((n, t) => n + t.rows.length, 0);
        const toggle = () => {
            isOpen ? this.expanded.delete(key) : this.expanded.add(key);
            this.update();
        };
        return <React.Fragment key={key}>
            <ListRow expanded={isOpen} icon='codicon-beaker' label={suite.file.split('/').pop()}
                detail={fitsUiLanguage(suite.title) ? suite.title : undefined} meta={suite.tables.length ? nls.localize('lightningflow/simulation/nCases', '{0} cases', count) : nls.localize('lightningflow/simulation/singleCheck', 'single check')} title={`${suite.title}\n${suite.file}`} onClick={toggle} />
            {isOpen && <div className='lf-suite-detail'>
                <table className='lf-props'><tbody>
                    {suite.arches.length > 0 && <tr><td className='lf-muted'>{nls.localize('lightningflow/simulation/arches', 'arches')}</td><td>{suite.arches.join(', ')}</td></tr>}
                    <tr><td className='lf-muted'>{nls.localize('lightningflow/simulation/testbenchesProp', 'testbenches')}</td><td>{suite.testbenches.join(', ') || '—'}</td></tr>
                    <tr><td className='lf-muted'>{nls.localize('lightningflow/simulation/source', 'source')}</td><td>
                        <a className='lf-link' onClick={() => this.openFile(suite.file)}>{this.model.relative(suite.file)}</a></td></tr>
                </tbody></table>
                {suite.tables.map(t => this.renderTable(suite, t))}
            </div>}
        </React.Fragment>;
    }

    protected renderTable(suite: TestSuite, table: CaseTable): React.ReactNode {
        return <div key={table.name} className='lf-case-table'>
            <a className='lf-link' onClick={() => this.openFile(suite.file, table.line)}>{table.name}</a>
            <span className='lf-muted'> · {nls.localize('lightningflow/simulation/nCases', '{0} cases', table.rows.length)}</span>
            <div className='lf-table-scroll'>
                <table>
                    <thead><tr>{table.columns.map(c => <th key={c}>{c}</th>)}</tr></thead>
                    <tbody>{table.rows.map(r => <tr key={r.line} title={rowTooltip(r)}
                        onClick={() => this.openFile(suite.file, r.line)}>
                        {table.columns.map((_, i) => <td key={i}>{formatCell(r.cells[i])}</td>)}
                    </tr>)}</tbody>
                </table>
            </div>
        </div>;
    }
}

/** 测试平台：accel-dse 的 RTL testbench（点击打开源文件），和模拟电路的 SPICE 测试平台（行上的 ▶ 在容器里跑 ngspice） */
@injectable()
export class SimTestbenchesWidget extends SimulationPart {
    static readonly ID = SIM_TESTBENCHES_ID;
    protected readonly partId = SIM_TESTBENCHES_ID;
    protected readonly partLabel = nls.localize('lightningflow/simulation/testbenches', 'Testbenches');

    @inject(SimRunsModel)
    protected readonly runs!: SimRunsModel;

    @inject(SimRunTabs)
    protected readonly tabs!: SimRunTabs;

    @inject(MessageService)
    protected readonly messages!: MessageService;

    @inject(ChipContextModel)
    protected readonly chipContext!: ChipContextModel;

    protected spice: SpiceTestbench[] = [];
    protected spiceRoot: string | undefined;

    protected override init(): void {
        super.init();
        // 仓库根在 Runs 第一次读完后才知道
        this.toDispose.push(this.runs.onDidChange(() => this.runs.root !== this.spiceRoot && this.loadSpice()));
        // testbench 的增删改由共享的工作区索引跟踪
        this.toDispose.push(this.index.onDidChange(() => this.loadSpice()));
        this.toDispose.push(this.chipContext.onDidChange(() => this.update()));
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        this.runs.ensureLoaded();
        this.loadSpice();
    }

    override async refresh(): Promise<void> {
        await Promise.all([super.refresh(), this.loadSpice()]);
    }

    protected async loadSpice(): Promise<void> {
        this.spiceRoot = this.runs.root;
        this.spice = await this.runs.testbenches().catch(() => []);
        this.update();
    }

    /** 正在启动的测试平台（原理图要先生成网表，要几秒）：行尾显示转圈 */
    protected starting = new Set<string>();

    protected async runSpice(tb: SpiceTestbench): Promise<void> {
        if (this.starting.has(tb.rel)) {
            return;
        }
        this.starting.add(tb.rel);
        this.update();
        try {
            await this.runs.startSpice(tb.rel);
            this.tabs.show();
        } catch (e) {
            this.messages.error(e instanceof Error ? e.message : String(e));
        } finally {
            this.starting.delete(tb.rel);
            this.update();
        }
    }

    protected renderPart(): React.ReactNode {
        return <>
            <ChipContextRows model={this.chipContext} />
            {this.renderTestbenches()}
        </>;
    }

    protected renderTestbenches(): React.ReactNode {
        const spice = this.spice.map(tb => <ListRow key={tb.file} icon={tb.schematic ? 'codicon-circuit-board' : 'codicon-pulse'} label={tb.rel.split('/').pop()!}
            detail={[tb.pdk ?? nls.localize('lightningflow/simulation/noPdkShort', 'no PDK'), tb.chip].filter(Boolean).join(' · ')}
            title={`${tb.rel}\n${tb.schematic ? nls.localize('lightningflow/simulation/schTbTitle', 'Xschem schematic testbench; ▶ netlists it with xschem, then runs ngspice')
                : nls.localize('lightningflow/simulation/spiceTbTitle', 'SPICE testbench; ▶ runs it with ngspice')}`}
            actions={this.starting.has(tb.rel)
                ? <span className='codicon codicon-loading codicon-modifier-spin' title={tb.schematic ? nls.localize('lightningflow/simulation/netlisting', 'Generating the netlist…') : undefined} />
                : <span className='codicon codicon-play lf-icon-action' title={nls.localize('lightningflow/simulation/runSpice', 'Run with ngspice')}
                    onClick={e => { e.stopPropagation(); this.runSpice(tb); }} />}
            onClick={() => this.openFile(tb.file)} />);
        const state = this.renderDseState(nls.localize('lightningflow/simulation/noTestbenches', 'No testbenches: RTL tests are not supported in this workspace ({0} not found).'),
            nls.localize('lightningflow/simulation/noTestbenchesBase', 'No testbenches in this workspace.'));
        if (state) {
            return spice.length && !this.model.loading ? spice : state;
        }
        return <>
            {this.model.info!.testbenches.map(tb => <ListRow key={tb.file} icon='codicon-symbol-module' label={tb.top}
                detail={this.model.relative(tb.file)}
                title={`${tb.description ?? ''}${tb.includes.length ? `\n${nls.localize('lightningflow/simulation/generatedPerCase', 'generated per case: {0}', tb.includes.join(', '))}` : ''}`}
                onClick={() => this.openFile(tb.file)} />)}
            {spice}
        </>;
    }
}

/** 第 5 层 RTL 仿真的流程脚本 */
@injectable()
export class SimFlowWidget extends SimulationPart {
    static readonly ID = SIM_FLOW_ID;
    protected readonly partId = SIM_FLOW_ID;
    protected readonly partLabel = nls.localize('lightningflow/simulation/flow', 'Flow');

    protected renderPart(): React.ReactNode {
        const state = this.renderDseState(nls.localize('lightningflow/simulation/noFlow', 'No flow scripts: RTL tests are not supported in this workspace ({0} not found).'),
            nls.localize('lightningflow/simulation/noFlowBase', 'No flow scripts in this workspace.'));
        if (state) {
            return state;
        }
        return this.model.info!.flow.map(f => <ListRow key={f.file} icon='codicon-symbol-event' label={f.role}
            detail={this.model.relative(f.file)} title={f.description} onClick={() => this.openFile(f.file)} />);
    }
}

function formatCell(v: CaseRow['cells'][number] | undefined): string {
    return v === undefined ? '' : typeof v === 'string' ? v : String(v);
}

function rowTooltip(r: CaseRow): string {
    return [r.context, r.note, nls.localize('lightningflow/simulation/line', 'line {0}', r.line)].filter(Boolean).join('\n');
}
