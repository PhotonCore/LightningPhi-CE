import { ProcessStaleModel } from '../simulation/process-stale-model';
import { ProcessStaleBadge } from '../simulation/process-stale-badge';
import * as React from 'react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { Message } from '@theia/core/lib/browser';
import { backendFsPath } from '../backend-fs-path';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { LayoutFile, LayoutServerStatus, RingFlowCheck, SiepicDrcCheck, LayoutService, LvsItem, LvsSummary, isLayoutPath } from '../../common/layout-protocol';
import { SchematicService } from '../../common/schematic-protocol';
import { LvsDialog } from './lvs-dialog';
import { LayoutManager } from './layout-manager';
import { RunArtifactModel } from '../simulation/run-artifact-model';
import { EmptyState, ListRow, Pane, PaneStatus, SearchBox, fmtSize } from '../pane/pane';
import { TruncatedNote, WorkspaceIndex } from '../workspace-index';
import { nls } from '@theia/core/lib/common/nls';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { MessageService } from '@theia/core/lib/common/message-service';
import { PDK_ROOT_DEFAULT, PDK_ROOT_PREF } from '../../common/chips';
import { ChipContextModel, ChipContextRows } from '../pane/chip-context';

/** 展开的 LVS 不匹配列表最多列几行（其余在查看器的报告里） */
const LVS_ROWS = 40;

/** Layout 视图容器的 id（左侧导航栏上的 Layout，里面是 GDS 和 Library 两个 section） */
export const LAYOUT_CONTAINER_ID = 'lightningflow:layout';

/** Layout 视图的 GDS section：列出工作区里的 GDS / OASIS，点击在主区域用 KLayout（kweb）打开 */
@injectable()
export class LayoutFilesWidget extends ReactWidget {

    static readonly ID = 'lightningflow:layout-gds';
    static readonly LABEL = 'GDS';

    @inject(LayoutService)
    protected readonly layouts!: LayoutService;

    @inject(RunArtifactModel)
    protected readonly artifacts!: RunArtifactModel;

    @inject(LayoutManager)
    protected readonly manager!: LayoutManager;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    @inject(WorkspaceIndex)
    protected readonly index!: WorkspaceIndex;

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(PreferenceService)
    protected readonly preferences!: PreferenceService;

    @inject(MessageService)
    protected readonly messages!: MessageService;

    @inject(SchematicService)
    protected readonly schematics!: SchematicService;

    /** 正在跑 DRC 的版图 */
    protected drcRunning = new Set<string>();
    /** 正在跑 LVS 的版图 */
    protected lvsRunning = new Set<string>();
    /** 展开了 LVS 不匹配列表的版图 */
    protected lvsOpen = new Set<string>();


    @inject(ChipContextModel)
    protected readonly chipContext!: ChipContextModel;

    @inject(ProcessStaleModel)
    protected readonly stale!: ProcessStaleModel;

    protected files: LayoutFile[] | undefined;
    protected filter = '';
    protected roots: string[] = [];
    protected server: LayoutServerStatus = { state: 'stopped' };
    protected refreshTimer: number | undefined;
    /** 最近一次 reload 的序号：较早发出、较晚返回的结果丢掉 */
    protected reloads = 0;

    @postConstruct()
    protected init(): void {
        this.id = LayoutFilesWidget.ID;
        this.title.label = LayoutFilesWidget.LABEL;
        this.title.caption = nls.localize('lightningflow/layout/filesCaption', 'Layout files (GDS / OASIS)');
        this.title.iconClass = 'codicon codicon-layers';
        this.title.closable = true;
        this.addClass('lf-layout-files');
        this.addClass('lf-pane-host');
        this.toDispose.push(this.chipContext.onDidChange(() => this.update()));
        this.toDispose.push(this.stale.onDidChange(() => this.update()));
        this.toDispose.push(this.workspace.onWorkspaceChanged(() => this.reload()));
        // 版图文件的增删由共享的工作区索引跟踪；.lyp 不在索引里，仍直接看文件事件
        this.toDispose.push(this.index.onDidChange(() => this.scheduleReload()));
        this.toDispose.push(this.fileService.onDidFilesChange(e => {
            // pic 模板的 ring_flow 检查记录在 result/<dev>.json 里：重画版图时它比 GDS 晚写，也要重读列表
            if (e.changes.some(c => c.resource.path.ext === '.json' && /\/devices\/[^/]+\/result\/[^/]+$/.test(c.resource.path.toString()))) {
                this.scheduleReload();
            }
            const changed = e.changes.filter(c => isLayoutPath(c.resource.path.base) || c.resource.path.ext === '.lyp');
            if (changed.length) {
                this.scheduleReload();
                // 已经打开的版图文件在磁盘上变了（比如重新跑了布局布线）：重新加载
                for (const v of this.manager.viewers()) {
                    if (changed.some(c => backendFsPath(c.resource) === (v.storeState() as { file?: string }).file)) {
                        v.reload();
                    }
                }
            }
        }));
        this.reload();
    }

    protected scheduleReload(): void {
        window.clearTimeout(this.refreshTimer);
        this.refreshTimer = window.setTimeout(() => this.reload(), 500);
    }

    /** 打开视图时就把 kweb 起起来（冷启动要几秒），之后打开版图不用等 */
    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        this.startServer();
    }

    protected async startServer(): Promise<void> {
        if (this.server.state === 'ready' || this.server.state === 'starting') {
            return;
        }
        this.server = { state: 'starting' };
        this.update();
        this.server = await this.layouts.ensureServer();
        this.update();
    }

    /** 标题栏的刷新按钮：工作区索引全量重扫（其他视图也跟着更新），再重读列表 */
    async refresh(): Promise<void> {
        this.files = undefined;
        this.update();
        await this.index.rescan().catch(() => undefined);
        await this.reload();
    }

    /** 从索引重读版图列表（附带 DRC / LVS / 配色信息） */
    async reload(): Promise<void> {
        this.roots = (await this.workspace.roots).map(r => backendFsPath(r.resource));
        const seq = ++this.reloads;
        const files = await this.layouts.listLayouts(this.roots, this.pdkRoot);
        if (seq !== this.reloads) {
            return;
        }
        this.files = files;
        await this.index.status().catch(() => undefined);
        this.update();
    }

    protected relative(file: string): string {
        const root = this.roots.find(r => file.startsWith(`${r}/`));
        return root ? file.slice(root.length + 1) : file;
    }

    protected render(): React.ReactNode {
        return <Pane>{this.renderGds()}</Pane>;
    }

    protected renderGds(): React.ReactNode {
        const s = this.server;
        // 查看器状态只在启动失败时显示（正常时不占位置）
        return <>
            {s.state === 'failed' && <>
                <PaneStatus state='error'>{nls.localize('lightningflow/layout/viewerFailed', 'KLayout viewer failed to start')}</PaneStatus>
                <div className='lf-pane-error'>{s.message}</div>
            </>}
            {this.index.truncated.length > 0 && <TruncatedNote statuses={this.index.truncated} />}
            <ChipContextRows model={this.chipContext} />
            {this.renderFiles()}
        </>;
    }

    /** out/runs/<run>/<stage>/ 下的版图：该环节的结论因换 PDK 过期时，在这一行下面提示（与 Simulation 环节行、Timing 同一个标记） */
    protected processStale(file: string): React.ReactNode {
        const at = ProcessStaleModel.locate(file);
        const info = at && this.stale.staleOf(at.run).get(at.stage);
        return info ? <div className='lf-pane-hint lf-layout-stale'><ProcessStaleBadge info={info} where='layout' /></div> : undefined;
    }

    protected get pdkRoot(): string {
        return this.preferences.get<string>(PDK_ROOT_PREF, PDK_ROOT_DEFAULT) || PDK_ROOT_DEFAULT;
    }

    /** 打开版图：旁边有同名 .lyp 就用它；否则看运行目录的 manifest.json 有没有给这个版图配图层属性文件，再回落到 PDK 的 */
    protected async openLayout(file: LayoutFile, rdb?: string): Promise<void> {
        const layerProps = file.layerPropsFrom === 'file' ? file.layerProps : await this.artifacts.layerPropsFor(file.file, this.roots.find(r => file.file.startsWith(`${r}/`))) ?? file.layerProps;
        await this.manager.open({ file: file.file, layerProps, rdb });
    }

    /** 用所属芯片的 PDK 的 KLayout DRC 规则检查，跑完带着违规标记打开 */
    protected async runDrc(file: LayoutFile): Promise<void> {
        this.drcRunning.add(file.file);
        this.update();
        try {
            const r = await this.layouts.runDrc(this.roots, file.file, this.pdkRoot);
            if (r.error) {
                this.messages.error(nls.localize('lightningflow/layout/drcFailed', 'DRC of {0}: {1}', file.file.split('/').pop()!, r.error));
                return;
            }
            this.messages.info(r.total ? nls.localize('lightningflow/layout/drcViolations', 'DRC of {0}: {1} violations in {2} rules.', file.file.split('/').pop()!, r.total, r.categories.length)
                : nls.localize('lightningflow/layout/drcClean', 'DRC of {0}: clean.', file.file.split('/').pop()!));
            await this.openLayout(file, r.report);
        } finally {
            this.drcRunning.delete(file.file);
            await this.reload();
        }
    }

    /** 用所属芯片的 PDK 的 KLayout LVS 和原理图网表比对，跑完带着不匹配标记打开、展开不匹配列表 */
    protected async runLvs(file: LayoutFile): Promise<void> {
        const [sources, tops] = await Promise.all([this.schematics.listSources(this.roots), this.layouts.topCells(file.file)]);
        const netlists = sources.filter(s => s.kind === 'spice' || s.kind === 'xschem').map(s => ({ file: s.file, rel: this.relative(s.file) }));
        const choice = await new LvsDialog(file.file, netlists, tops, { netlist: file.lvs?.netlist, top: file.lvs?.top }).open();
        if (!choice) {
            return;
        }
        this.lvsRunning.add(file.file);
        this.update();
        const name = file.file.split('/').pop()!;
        try {
            const r = await this.layouts.runLvs(this.roots, file.file, choice.netlist, choice.top, this.pdkRoot);
            file.lvs = r;
            if (r.status === 'error') {
                this.messages.error(nls.localize('lightningflow/layout/lvsFailed', 'LVS of {0}: {1}', name, r.error ?? ''));
            } else {
                this.messages.info(r.status === 'pass' ? nls.localize('lightningflow/layout/lvsClean', 'LVS of {0}: layout matches the schematic.', name)
                    : nls.localize('lightningflow/layout/lvsMismatch', 'LVS of {0}: {1} mismatches.', name, r.mismatches));
                if (r.status === 'fail') {
                    this.lvsOpen.add(file.file);
                }
                await this.openLayout(file, r.report);
            }
        } finally {
            this.lvsRunning.delete(file.file);
            this.reload();
        }
    }

    protected lvsMeta(file: LayoutFile): React.ReactNode {
        if (this.lvsRunning.has(file.file)) {
            return <span className='lf-layout-drc'><span className='codicon codicon-loading codicon-modifier-spin' /> LVS</span>;
        }
        const l = file.lvs;
        if (!l) {
            return undefined;
        }
        const toggle = (e: React.MouseEvent) => {
            e.stopPropagation();
            this.lvsOpen.has(file.file) ? this.lvsOpen.delete(file.file) : this.lvsOpen.add(file.file);
            this.update();
        };
        const title = [l.netlist && nls.localize('lightningflow/layout/lvsAgainst', 'LVS against {0}, top cell {1}', l.netlist.split('/').pop()!, l.top ?? ''), l.at, l.error,
            l.status === 'fail' && nls.localize('lightningflow/layout/lvsClickList', 'Click to list the mismatches.')].filter(Boolean).join('\n');
        return l.status === 'pass' ? <span className='lf-layout-drc lf-good' title={title}>✓ LVS</span>
            : <span className={`lf-layout-drc lf-bad ${l.status === 'fail' ? 'lf-link' : ''}`} title={title} onClick={l.status === 'fail' ? toggle : undefined}>
                {l.status === 'error' ? nls.localize('lightningflow/layout/lvsError', 'LVS error') : nls.localize('lightningflow/layout/lvsCount', '{0} LVS', l.mismatches)}</span>;
    }

    /** LVS 不匹配的一行：网络 / 器件 / 引脚 / 子电路，版图一侧 ↔ 原理图一侧，器件列出不同的参数 */
    protected lvsItemRow(file: LayoutFile, lvs: LvsSummary, circuit: string | undefined, item: LvsItem, key: string): React.ReactNode {
        const icon = { net: 'codicon-git-commit', device: 'codicon-symbol-class', pin: 'codicon-debug-breakpoint-log-unverified', subcircuit: 'codicon-symbol-module' }[item.kind];
        const none = nls.localize('lightningflow/layout/lvsNone', '(none)');
        const label = `${item.layout ?? none} ↔ ${item.schematic ?? none}`;
        const params = Object.entries(item.params ?? {}).map(([k, [a, b]]) => `${k} ${a} ≠ ${b}`).join(', ');
        const why = !item.layout ? nls.localize('lightningflow/layout/lvsOnlySchematic', 'only in the schematic')
            : !item.schematic ? nls.localize('lightningflow/layout/lvsOnlyLayout', 'only in the layout')
                : params || (item.status === 'warning' ? nls.localize('lightningflow/layout/lvsWarning', 'matched with a warning') : nls.localize('lightningflow/layout/lvsDiffers', 'connected differently'));
        return <ListRow key={key} indent={1} icon={icon} label={label} detail={[item.class, why].filter(Boolean).join(' · ')}
            title={[`${item.kind}${circuit ? ` in ${circuit}` : ''}`, label, why].join('\n')}
            onClick={() => this.openLayout(file, lvs.report)} />;
    }

    /** pic 模板 GDS 行尾：ring_flow 内置检查的违例数；没有记录写“未检查”，不写 0 */
    protected ringFlowMeta(c: RingFlowCheck): React.ReactNode {
        const note = nls.localize('lightningflow/layout/ringFlowNote', 'ring_flow built-in check, not a KLayout sign-off DRC.');
        if (c.state === 'unchecked') {
            const unchecked = nls.localize('lightningflow/layout/ringFlowUncheckedTitle', 'No layout_redraw record in {0}: the ring_flow built-in check has not run on this layout (Generate in LightningPDS runs it).', c.json.split('/').pop()!);
            return <span className='lf-layout-drc lf-ringflow' title={`${unchecked}\n${note}`}>
                {nls.localize('lightningflow/layout/ringFlowUnchecked', 'ring_flow check: not run')}</span>;
        }
        const title = [note,
            c.total ? nls.localize('lightningflow/layout/ringFlowViolations', '{0} violations', c.total) : nls.localize('lightningflow/layout/ringFlowNone', 'no violations'),
            c.at].filter(Boolean).join('\n');
        return <span className={`lf-layout-drc lf-ringflow ${c.total ? 'lf-bad' : 'lf-good'}`} title={title}>
            {c.total ? nls.localize('lightningflow/layout/ringFlowCount', 'ring_flow check: {0}', c.total) : nls.localize('lightningflow/layout/ringFlowClean', '✓ ring_flow check')}</span>;
    }

    /** pic 模板 GDS 行下面逐条列内置检查的违例；“不是签核 DRC”在行尾标记的悬停里 */
    protected ringFlowItems(c: RingFlowCheck, key: string): React.ReactNode {
        return (c.violations ?? []).filter(v => v.count > 0).map((v, k) => <div key={`${key}-ringflow${k}`} className='lf-pane-hint lf-layout-ringflow-item'>
            {[v.layer, v.rule, v.minNm !== undefined ? `min ${v.minNm} nm` : undefined].filter(Boolean).join(' ')}: {v.count}</div>);
    }

    /** pdk=siepic-ebeam 的版图行尾：siepic_drc 环节的结果；没有检查过这份内容写“未运行”，不写 0。只称 EBeam 规则检查，不标成代工厂签核 */
    protected siepicMeta(c: SiepicDrcCheck): React.ReactNode {
        if (c.state === 'unchecked') {
            return <span className='lf-layout-drc lf-siepic-drc' title={nls.localize('lightningflow/layout/siepicUncheckedTitle',
                'No siepic_drc result for this exact layout file. Run the siepic_drc stage from Simulation (a result for an earlier version of the file does not count).')}>
                {nls.localize('lightningflow/layout/siepicUnchecked', 'EBeam rule check: not run')}</span>;
        }
        const title = [
            nls.localize('lightningflow/layout/siepicTitle', 'EBeam rule check (siepic_drc, run {0}){1}', c.run ?? '', c.rulesTotal !== undefined ? nls.localize('lightningflow/layout/siepicRules', ', {0} rules', c.rulesTotal) : ''),
            c.total ? nls.localize('lightningflow/layout/ringFlowViolations', '{0} violations', c.total) : nls.localize('lightningflow/layout/ringFlowNone', 'no violations'),
            c.at].filter(Boolean).join('\n');
        return <span className={`lf-layout-drc lf-siepic-drc ${c.total ? 'lf-bad' : 'lf-good'}`} title={title}>
            {c.total ? nls.localize('lightningflow/layout/siepicCount', 'EBeam rule check: {0}', c.total) : nls.localize('lightningflow/layout/siepicClean', '✓ EBeam rule check')}</span>;
    }

    /** 行下面逐条规则的违规数 */
    protected siepicItems(c: SiepicDrcCheck, key: string): React.ReactNode {
        return (c.byRule ?? []).filter(r => r.count > 0).map((r, k) => <div key={`${key}-siepic${k}`} className='lf-pane-hint lf-layout-siepic-item'
            title={r.description}>{r.rule}: {r.count}</div>);
    }

    protected drcMeta(file: LayoutFile): React.ReactNode {
        if (file.siepicDrc) {
            return this.siepicMeta(file.siepicDrc);
        }
        if (this.drcRunning.has(file.file)) {
            return <span className='lf-layout-drc'><span className='codicon codicon-loading codicon-modifier-spin' /> DRC</span>;
        }
        const d = file.drc;
        if (!d) {
            return file.ringFlow ? this.ringFlowMeta(file.ringFlow) : fmtSize(file.size);
        }
        return <span className={`lf-layout-drc ${d.total ? 'lf-bad' : 'lf-good'}`}
            title={[nls.localize('lightningflow/layout/drcReportTitle', 'DRC report {0}', d.report.split('/').pop()!), d.at,
                ...d.categories.slice(0, 12).map(c => `${c.name}: ${c.count}${c.description ? ` — ${c.description}` : ''}`)].filter(Boolean).join('\n')}>
            {d.total ? nls.localize('lightningflow/layout/drcCount', '{0} DRC', d.total) : `✓ DRC`}</span>;
    }

    /** 点版图时带上最近一次检查（DRC 或 LVS）的标记 */
    protected latestReport(file: LayoutFile): string | undefined {
        const d = file.drc, l = file.lvs?.report ? file.lvs : undefined;
        if (file.siepicDrc) {
            return l?.report ?? file.siepicDrc.report;
        }
        if (d && l) {
            return (l.at ?? '') > (d.at ?? '') ? l.report : d.report;
        }
        return l?.report ?? d?.report;
    }

    protected renderFiles(): React.ReactNode {
        if (!this.files) {
            return <PaneStatus state='busy'>{nls.localize('lightningflow/layout/searchingLayouts', 'Searching for layouts…')}</PaneStatus>;
        }
        if (this.files.length === 0) {
            return <EmptyState icon='codicon-layers'>{nls.localize('lightningflow/layout/noLayouts', 'No .gds / .oas files in the workspace yet. Generate one from the Library below.')}</EmptyState>;
        }
        const f = this.filter.toLowerCase();
        const shown = this.files.filter(x => !f || this.relative(x.file).toLowerCase().includes(f));
        return <>
            <SearchBox value={this.filter} placeholder={nls.localize('lightningflow/layout/filterLayouts', 'Filter layouts')} onChange={v => { this.filter = v; this.update(); }} />
            {shown.length === 0 && <div className='lf-pane-hint'>{nls.localize('lightningflow/layout/noMatch', 'No match.')}</div>}
            {shown.map(file => {
                const rel = this.relative(file.file);
                const slash = rel.lastIndexOf('/');
                const chip = file.chip ? `${file.chip} · ${file.pdk}` : undefined;
                const row = <ListRow key={file.file} icon='codicon-layers' label={rel.slice(slash + 1)} detail={[chip, slash > 0 ? rel.slice(0, slash) : undefined].filter(Boolean).join(' · ') || undefined}
                    meta={<>{this.lvsMeta(file)} {this.drcMeta(file)}</>}
                    title={[file.file, chip && nls.localize('lightningflow/layout/chipPdk', 'chip {0}, PDK {1} (chips.json)', file.chip!, file.pdk!),
                        file.layerProps && nls.localize('lightningflow/layout/layerProperties', 'layer properties: {0}', file.layerProps.split('/').pop()!)].filter(Boolean).join('\n')}
                    badge={file.layerProps ? <span className='codicon codicon-symbol-color lf-row-badge' title={file.layerPropsFrom === 'pdk'
                        ? nls.localize('lightningflow/layout/layerColoursPdk', 'Layer colours from the PDK ({0})', file.pdk ?? '')
                        : nls.localize('lightningflow/layout/layerColours', 'Layer colours from the matching .lyp')} /> : undefined}
                    actions={file.chip ? <>
                        {!file.ringFlow && !file.siepicDrc && <span className='codicon codicon-checklist lf-icon-button' title={nls.localize('lightningflow/layout/runDrc', 'Run DRC ({0})', file.pdk ?? '')}
                            onClick={() => !this.drcRunning.has(file.file) && this.runDrc(file)} />}
                        <span className='codicon codicon-git-compare lf-icon-button' title={nls.localize('lightningflow/layout/runLvs', 'Run LVS against a schematic ({0})', file.pdk ?? '')}
                            onClick={() => !this.lvsRunning.has(file.file) && this.runLvs(file)} />
                    </> : undefined}
                    onClick={() => this.openLayout(file, this.latestReport(file))} />;
                const lvs = file.lvs;
                const items = lvs && this.lvsOpen.has(file.file) ? lvs.circuits.flatMap(c => c.items.map(i => ({ c, i }))) : [];
                return <React.Fragment key={file.file}>
                    {row}
                    {this.processStale(file.file)}
                    {file.ringFlow && this.ringFlowItems(file.ringFlow, file.file)}
                    {file.siepicDrc && this.siepicItems(file.siepicDrc, file.file)}
                    {lvs && this.lvsOpen.has(file.file) && lvs.circuits.filter(c => c.status !== 'match').flatMap(c => c.messages.slice(0, 5).map((m, k) =>
                        <div key={`${c.layout}-m${k}`} className='lf-pane-hint lf-layout-lvs-msg'>{m.text}</div>))}
                    {items.slice(0, LVS_ROWS).map(({ c, i }, k) => this.lvsItemRow(file, lvs!, c.layout, i, `${file.file}#${k}`))}
                    {items.length > LVS_ROWS && <div className='lf-pane-hint'>{nls.localize('lightningflow/layout/lvsMore', '{0} more in the report', items.length - LVS_ROWS)}</div>}
                </React.Fragment>;
            })}
        </>;
    }
}
