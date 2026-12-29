import * as React from 'react';
import { InfoTip } from '../pane/pane';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { Message, OpenerService, StatefulWidget, open } from '@theia/core/lib/browser';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { backendFsPath } from '../backend-fs-path';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import ELK from 'elkjs/lib/elk-api';
import { ELK_WORKER_URL, MAX_DEVICE_BLOCKS, SchSrc, SchematicResult, SchematicService } from '../../common/schematic-protocol';
import { BuiltGraph, MAX_VISIBLE, RNode, Rendered, ViewState, SELF_PREFIX, buildGraph, render, rootModule } from './schematic-graph';
import { nls } from '@theia/core/lib/common/nls';
import { ClusterView } from './analog-view';

export interface SchematicOptions {
    file: string;
    top?: string;
}

interface Stored extends SchematicOptions {
    drill?: string[];
    expanded?: string[];
    hideClockReset?: boolean;
}

interface Transform {
    x: number;
    y: number;
    k: number;
}

type Selection = { kind: 'node'; id: string; cell?: string } | { kind: 'edge'; id: string } | undefined;

/**
 * 主区域的 RTL 层次框图，一个源文件（.sv / .v / .f）一个 tab。
 * 后端用 slang 保留层次读进来，这里按展开状态生成 ELK 图，在 Web Worker 里布局，再用 SVG 画。
 * 双击块展开 / 收起（阵列展开成网格），双击阵列里的成员钻进去；Open 钻进选中的实例。
 */
@injectable()
export class SchematicWidget extends ReactWidget implements StatefulWidget {

    static readonly FACTORY_ID = 'lightningflow:schematic-viewer';

    @inject(SchematicService)
    protected readonly service!: SchematicService;

    @inject(OpenerService)
    protected readonly openerService!: OpenerService;

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    protected options!: SchematicOptions;
    protected result: SchematicResult | undefined;
    protected loading = false;
    protected state: ViewState = { top: '', drill: [], expanded: new Set(), hideClockReset: true };
    protected graph: BuiltGraph | undefined;
    protected rendered: Rendered | undefined;
    protected layoutMs = 0;
    protected layoutError: string | undefined;
    protected layoutSeq = 0;
    protected loadSeq = 0;
    protected notice: string | undefined;
    protected selection: Selection;
    protected transform: Transform | undefined;
    /** 展开 / 收起之后让这个块在屏幕上待在原地 */
    protected anchor: { id: string; sx: number; sy: number } | undefined;
    protected elk: InstanceType<typeof ELK> | undefined;
    protected reloadTimer: number | undefined;
    protected showLog = false;
    protected resolvedDismissed = false;

    static idFor(file: string): string {
        return `${SchematicWidget.FACTORY_ID}:${file}`;
    }

    @postConstruct()
    protected init(): void {
        this.title.iconClass = 'codicon codicon-circuit-board';
        this.title.closable = true;
        this.addClass('lf-schematic');
        this.toDispose.push({ dispose: () => this.elk?.terminateWorker() });
        this.toDispose.push(this.fileService.onDidFilesChange(e => {
            const files = new Set([this.options?.file, ...(this.result?.files ?? []), ...(this.result?.resolved ?? []).map(r => r.file)]);
            if (e.changes.some(c => files.has(backendFsPath(c.resource)))) {
                window.clearTimeout(this.reloadTimer);
                this.reloadTimer = window.setTimeout(() => this.load(), 500);
            }
        }));
    }

    setOptions(options: SchematicOptions, restored?: Stored): void {
        this.options = options;
        this.id = SchematicWidget.idFor(options.file);
        this.title.label = options.file.split('/').pop() ?? options.file;
        this.title.caption = options.file;
        if (restored) {
            this.state = {
                top: restored.top ?? '', drill: restored.drill ?? [], expanded: new Set(restored.expanded ?? []),
                hideClockReset: restored.hideClockReset ?? true,
            };
        }
        this.load();
    }

    storeState(): Stored {
        return {
            ...this.options, top: this.state.top || this.options.top, drill: this.state.drill,
            expanded: [...this.state.expanded], hideClockReset: this.state.hideClockReset,
        };
    }

    restoreState(state: Stored): void {
        if (state?.file) {
            this.setOptions({ file: state.file, top: state.top }, state);
        }
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        // 在隐藏时布局完的图还没按窗口大小适配过
        if (this.rendered && !this.transform) {
            this.update();
        }
    }

    async load(): Promise<void> {
        this.loading = true;
        this.update();
        const seq = ++this.loadSeq;
        const roots = (await this.workspace.roots).map(r => backendFsPath(r.resource));
        const result = await this.service.elaborate(this.options.file, this.state.top || this.options.top, roots);
        if (seq !== this.loadSeq) {
            return;
        }
        this.result = result;
        this.loading = false;
        if (result.design) {
            const tops = result.design.tops;
            if (!tops.includes(this.state.top)) {
                this.state = { ...this.state, top: tops[0] ?? '', drill: [], expanded: new Set() };
                this.transform = undefined;
            }
            if (this.state.top && !rootModule(result.design, this.state)) {
                this.state.drill = [];
            }
        }
        this.showLog = !!result.error;
        this.relayout();
    }

    protected async relayout(): Promise<void> {
        const design = this.result?.design;
        this.layoutError = undefined;
        if (!design || !this.state.top) {
            this.graph = undefined;
            this.rendered = undefined;
            this.update();
            return;
        }
        const graph = buildGraph(design, this.state);
        if (!graph) {
            this.update();
            return;
        }
        this.graph = graph;
        const seq = ++this.layoutSeq;
        this.update();
        this.elk ??= new ELK({ workerUrl: ELK_WORKER_URL });
        const started = performance.now();
        try {
            const laid = await this.elk.layout(graph.elk);
            if (seq !== this.layoutSeq) {
                return;
            }
            this.layoutMs = performance.now() - started;
            const next = render(graph.level, laid);
            this.keepAnchor(next);
            this.rendered = next;
        } catch (e) {
            if (seq === this.layoutSeq) {
                this.layoutError = e instanceof Error ? e.message : String(e);
            }
        }
        this.update();
    }

    /** 展开 / 收起的那个块在新布局里的位置和原来对齐，视图不跳 */
    protected keepAnchor(next: Rendered): void {
        const a = this.anchor;
        this.anchor = undefined;
        const t = this.transform;
        const n = a && next.nodes.find(x => x.id === a.id);
        if (a && t && n) {
            this.transform = { k: t.k, x: a.sx - n.x * t.k, y: a.sy - n.y * t.k };
        }
    }

    protected setAnchor(id: string): void {
        const n = this.rendered?.nodes.find(x => x.id === id);
        const t = this.transform;
        if (n && t) {
            this.anchor = { id, sx: n.x * t.k + t.x, sy: n.y * t.k + t.y };
        }
    }

    protected toggle(id: string): void {
        const expanded = new Set(this.state.expanded);
        if (expanded.has(id)) {
            // 收起时连同里面展开过的一起收起
            for (const e of [...expanded]) {
                if (e === id || e.startsWith(`${id}/`)) {
                    expanded.delete(e);
                }
            }
        } else {
            expanded.add(id);
            const probe = this.result?.design && buildGraph(this.result.design, { ...this.state, expanded });
            if (probe && probe.visibleBlocks > MAX_VISIBLE) {
                this.notice = nls.localize('lightningflow/schematic/notExpandedOpen', 'Not expanded: that would show {0} blocks (limit {1}). Open the block instead to view it on its own.', probe.visibleBlocks, MAX_VISIBLE);
                this.update();
                return;
            }
        }
        this.notice = undefined;
        this.setAnchor(id);
        this.state = { ...this.state, expanded };
        this.relayout();
    }

    /** 双击块：有子块就钻进去看它自己的框图；阵列展开成网格；黑盒、最底层的块只提示 */
    protected openBlock(id: string): void {
        const n = this.rendered?.nodes.find(x => x.id === id);
        if (!n || n.kind === 'port') {
            return;
        }
        if (n.self && n.compound) {
            return;
        } else if (n.kind === 'array') {
            this.toggle(id);
        } else if (n.device) {
            this.notice = nls.localize('lightningflow/schematic/deviceNotice', '{0} is a device ({1}); its parameters are on its line in the netlist.', n.label, n.moduleName ?? '');
            this.update();
        } else if (n.blackbox) {
            this.notice = nls.localize('lightningflow/schematic/blackBoxNotice', '{0} is a black box: only its port list is available, there is nothing inside to show.', n.label);
            this.update();
        } else if (n.leafView) {
            this.drillTo([...this.state.drill, ...this.instancePath(id)]);
        } else if (!n.expandable) {
            this.notice = this.isSpice()
                ? nls.localize('lightningflow/schematic/leafSpiceNotice', '{0} ({1}) has no subcircuit instances: only devices inside. Open the netlist to read them.', n.label, n.moduleName ?? '')
                : nls.localize('lightningflow/schematic/leafNotice', '{0} ({1}) has no sub-blocks: it is a leaf module, only glue logic inside.', n.label, n.moduleName ?? '');
            this.update();
        } else {
            this.drillTo([...this.state.drill, ...this.instancePath(id)]);
        }
    }

    /** 双击阵列成员：钻进去；黑盒里面什么都没有，只提示 */
    protected drillCell(id: string, cell: string): void {
        if (this.rendered?.nodes.find(n => n.id === id)?.blackbox) {
            this.notice = nls.localize('lightningflow/schematic/blackBoxNotice', '{0} is a black box: only its port list is available, there is nothing inside to show.', cell);
            this.update();
            return;
        }
        this.drillTo([...this.state.drill, ...this.instancePath(id, cell)]);
    }

    /** 从节点 id 还原出实例路径（数组块取它所在的那一层） */
    protected instancePath(id: string, cell?: string): string[] {
        const parts = id.split('/').filter(x => x && !x.startsWith(SELF_PREFIX));
        const last = parts[parts.length - 1];
        const base = last?.startsWith('#') ? parts.slice(0, -1) : parts;
        return cell ? [...base, cell] : base;
    }

    protected drillTo(path: string[]): void {
        this.state = { ...this.state, drill: path, expanded: new Set() };
        this.selection = undefined;
        this.notice = undefined;
        this.refit();
    }

    /** 重新布局并适配窗口。先清掉旧图：否则画布会拿旧图做一次适配，存下旧的缩放比例 */
    protected refit(): void {
        this.transform = undefined;
        this.rendered = undefined;
        this.relayout();
    }

    protected expandAll(): void {
        const expanded = new Set(this.state.expanded);
        for (const n of this.rendered?.nodes ?? []) {
            if (n.expandable && !n.expanded && n.kind === 'instance') {
                expanded.add(n.id);
            }
        }
        const probe = this.result?.design && buildGraph(this.result.design, { ...this.state, expanded });
        if (probe && probe.visibleBlocks > MAX_VISIBLE) {
            this.notice = nls.localize('lightningflow/schematic/notExpanded', 'Not expanded: that would show {0} blocks (limit {1}).', probe.visibleBlocks, MAX_VISIBLE);
            this.update();
            return;
        }
        this.notice = undefined;
        this.state = { ...this.state, expanded };
        this.refit();
    }

    protected openSource(src: SchSrc | undefined): void {
        if (src) {
            open(this.openerService, FileUri.create(src.file), {
                selection: { start: { line: src.line - 1, character: Math.max(0, (src.col ?? 1) - 1) } },
            });
        }
    }

    protected render(): React.ReactNode {
        if (!this.options) {
            return undefined;
        }
        const r = this.result;
        return <div className='lf-schematic-layout'>
            {this.renderToolbar()}
            {r?.resolved && !this.resolvedDismissed && <div className='lf-schematic-notice lf-muted'>
                <span className='codicon codicon-info' />
                <span title={[...r.resolved.map(x => `${x.module} ← ${x.file}`), nls.localize('lightningflow/schematic/pulledInHint', 'Use a .f file list to control which sources are read.')].join('\n')}>
                    {r.resolved.length > 1
                        ? nls.localize('lightningflow/schematic/pulledInMany', 'Added {0} workspace files for missing modules ({1}).', r.resolved.length, r.resolved.map(x => x.module).join(', '))
                        : nls.localize('lightningflow/schematic/pulledInOne', 'Added 1 workspace file for missing modules ({0}).', r.resolved.map(x => x.module).join(', '))}</span>
                <span className='codicon codicon-close lf-icon-button' onClick={() => { this.resolvedDismissed = true; this.update(); }} /></div>}
            {this.rootIsBlackBox() && !this.isSpice() && <div className='lf-schematic-notice lf-muted'>
                <span className='codicon codicon-info' />
                <span>{nls.localize('lightningflow/schematic/rootBlackBox', 'Black box: ports only. Add its RTL to the .f file list to see inside.')}</span></div>}
            {this.renderDeviceLayoutNotice()}
            {this.notice && <div className='lf-schematic-notice lf-warn'><span className='codicon codicon-warning' /> {this.notice}
                <span className='codicon codicon-close lf-icon-button' onClick={() => { this.notice = undefined; this.update(); }} /></div>}
            {r?.error || this.layoutError
                ? <div className='lf-schematic-error'>
                    <div className='lf-error'><span className='codicon codicon-error' /> {r?.error ?? nls.localize('lightningflow/schematic/layoutFailed', 'Layout failed: {0}', this.layoutError)}</div>
                    {r?.log && <pre className='lf-schematic-log'>{r.log}</pre>}
                </div>
                : !r || !this.rendered
                    ? <div className='lf-dse-empty'><span className='codicon codicon-loading codicon-modifier-spin' />&nbsp;
                        {this.loading ? (this.isSpice() ? nls.localize('lightningflow/schematic/readingNetlist', 'Reading the netlist…') : nls.localize('lightningflow/schematic/elaborating', 'Elaborating with slang…'))
                            : nls.localize('lightningflow/schematic/layingOut', 'Laying out…')}</div>
                    : <SchematicCanvas rendered={this.rendered} selection={this.selection}
                        transform={this.transform} onTransform={t => { this.transform = t; }}
                        onSelect={s => { this.selection = s; this.update(); }}
                        onToggle={id => this.toggle(id)}
                        onOpen={id => this.openBlock(id)}
                        onDrillCell={(id, cell) => this.drillCell(id, cell)} />}
            {this.renderInfo()}
            {this.showLog && !r?.error && r?.log && <pre className='lf-schematic-log lf-schematic-log-dock'>{r.log}</pre>}
        </div>;
    }

    /** SPICE 网表的子电路层级（ P3），不是 RTL */
    protected isSpice(): boolean {
        return this.result?.design?.kind === 'spice';
    }

    protected rootIsBlackBox(): boolean {
        const design = this.result?.design;
        return !!design && !!this.state.top && !!rootModule(design, this.state)?.module.blackbox;
    }

    /** 当前层是叶子电路但没有按符号排版时，说明原因 */
    protected renderDeviceLayoutNotice(): React.ReactNode {
        const design = this.result?.design;
        const layout = design && this.state.top ? rootModule(design, this.state)?.module.deviceLayout : undefined;
        if (layout?.mode === 'mixed' && 'reason' in layout) {
            return <div className='lf-schematic-notice lf-muted' data-testid='schematic-notice' data-reason='too-many'>
                <span className='codicon codicon-info' /> <span>{nls.localize('lightningflow/schematic/tooManyBareDevices', '{0} devices not drawn (limit {1}). Open the netlist to read them.', layout.count, MAX_DEVICE_BLOCKS)}</span></div>;
        }
        if (layout?.mode === 'mixed' && layout.unmapped) {
            return <div className='lf-schematic-notice lf-muted' data-testid='schematic-notice' data-reason='unmapped'>
                <span className='codicon codicon-info' /> <span>{nls.localize('lightningflow/schematic/unmappedMixed', 'No symbol, drawn as blocks: {0}', layout.unmapped)}</span></div>;
        }
        if (!layout || layout.mode !== 'blocks') {
            return undefined;
        }
        const text = layout.reason === 'too-many'
            ? nls.localize('lightningflow/schematic/tooManyDevices', '{0} devices (limit {1}): only ports are shown. Open the netlist to read them.', layout.count, MAX_DEVICE_BLOCKS)
            : nls.localize('lightningflow/schematic/unmappedDevice', 'No symbol, drawn as blocks: {0}', layout.detail);
        return <div className='lf-schematic-notice lf-muted' data-testid='schematic-notice' data-reason={layout.reason}>
            <span className='codicon codicon-info' /> <span>{text}</span></div>;
    }

    protected renderToolbar(): React.ReactNode {
        const r = this.result;
        const design = r?.design;
        const root = design && this.state.top ? rootModule(design, this.state) : undefined;
        const g = this.graph;
        const spice = this.isSpice();
        const analog = !!root && root.module.deviceLayout?.mode === 'analog';
        const crumbs = [{ label: design?.modules[this.state.top]?.name ?? this.state.top, depth: 0 },
            ...(root?.path ?? []).map((p, i) => ({ label: `${p.inst} : ${p.module.name}`, depth: i + 1 }))];
        return <div className='lf-schematic-toolbar'>
            {design && design.tops.length > 1 && <select className='theia-select' title={nls.localize('lightningflow/schematic/topModule', 'Top module')} value={this.state.top}
                onChange={e => { this.state = { ...this.state, top: e.currentTarget.value, drill: [], expanded: new Set() }; this.refit(); }}>
                {design.tops.map(t => <option key={t} value={t}>{design.modules[t]?.name ?? t}</option>)}
            </select>}
            <span className='lf-crumbs'>
                {crumbs.map((c, i) => <React.Fragment key={i}>
                    {i > 0 && <span className='codicon codicon-chevron-right lf-muted' />}
                    <a className={i === crumbs.length - 1 ? 'lf-crumb-current' : 'lf-link'}
                        onClick={() => i < crumbs.length - 1 && this.drillTo(this.state.drill.slice(0, c.depth))}>{c.label}</a>
                </React.Fragment>)}
            </span>
            <span className='lf-grow' />
            <button className='theia-button secondary lf-small' title={nls.localize('lightningflow/schematic/fitTooltip', 'Fit to window')} onClick={() => { this.transform = undefined; this.update(); }}>
                <span className='codicon codicon-screen-full' /> {nls.localize('lightningflow/schematic/fit', 'Fit')}</button>
            <button className='theia-button secondary lf-small' title={nls.localize('lightningflow/schematic/expandAll', 'Expand every block on screen one level')} onClick={() => this.expandAll()}>
                <span className='codicon codicon-expand-all' /></button>
            <button className='theia-button secondary lf-small' title={nls.localize('lightningflow/schematic/collapseAll', 'Collapse everything')} disabled={!this.state.expanded.size}
                onClick={() => { this.state = { ...this.state, expanded: new Set() }; this.refit(); }}>
                <span className='codicon codicon-collapse-all' /></button>
            <label className='lf-check' title={analog ? nls.localize('lightningflow/schematic/suppliesAsStubsTooltip', 'Power and ground are always drawn as symbols on the pins in a device view')
                : spice ? nls.localize('lightningflow/schematic/hideSuppliesTooltip', 'Hide power and ground connections (vdd, vss, gnd, 0…)')
                    : nls.localize('lightningflow/schematic/hideClockResetTooltip', 'Hide clock and reset connections')}>
                <input type='checkbox' checked={this.state.hideClockReset} disabled={analog}
                    onChange={e => { this.state = { ...this.state, hideClockReset: e.currentTarget.checked }; this.relayout(); }} />
                {spice ? nls.localize('lightningflow/schematic/hideSupplies', 'Hide supplies') : nls.localize('lightningflow/schematic/hideClockReset', 'Hide clock / reset')}{g?.hiddenClockReset ? ` (${g.hiddenClockReset})` : ''}</label>
            <button className='theia-button secondary lf-small' title={spice ? nls.localize('lightningflow/schematic/readAgain', 'Read again') : nls.localize('lightningflow/schematic/elaborateAgain', 'Elaborate again')} onClick={() => this.load()}>
                <span className={`codicon ${this.loading ? 'codicon-loading codicon-modifier-spin' : 'codicon-refresh'}`} /></button>
            <button className={`theia-button lf-small ${this.showLog ? '' : 'secondary'}`} title={spice ? nls.localize('lightningflow/schematic/readerLog', 'Netlist reader notes') : nls.localize('lightningflow/schematic/slangLog', 'slang log')} disabled={!r?.log}
                onClick={() => { this.showLog = !this.showLog; this.update(); }}><span className='codicon codicon-output' /></button>
            {r && this.rendered && <span className='lf-muted lf-schematic-stats'
                title={`${nls.localize('lightningflow/schematic/sourceFiles', '{0} source files', r.files.length)}\n${r.tool ?? ''}`}>
                {spice
                    ? nls.localize('lightningflow/schematic/statsSpice', '{0} blocks · {1} links · read {2} s · layout {3} s', g?.visibleBlocks ?? 0, this.rendered.edges.length, (r.elapsedMs / 1000).toFixed(1), (this.layoutMs / 1000).toFixed(2))
                    : nls.localize('lightningflow/schematic/stats', '{0} blocks · {1} links · elaborate {2} s · layout {3} s', g?.visibleBlocks ?? 0, this.rendered.edges.length, (r.elapsedMs / 1000).toFixed(1), (this.layoutMs / 1000).toFixed(2))}</span>}
        </div>;
    }

    protected renderInfo(): React.ReactNode {
        const sel = this.selection;
        const rendered = this.rendered;
        if (!sel || !rendered) {
            if (this.isSpice()) {
                return <div className='lf-schematic-info lf-muted'>
                    <span><svg width='28' height='8'><line x1='0' y1='4' x2='28' y2='4' className='lf-sch-edge' /></svg> {nls.localize('lightningflow/schematic/net', 'net')}</span>
                    <span>{nls.localize('lightningflow/schematic/spiceHint', 'Double-click a block to open it.')}<InfoTip text={nls.localize('lightningflow/schematic/spiceReadOnly', 'Read only, from the netlist. Pin directions come from *.PININFO or are guessed from the names.')} /></span>
                </div>;
            }
            return <div className='lf-schematic-info lf-muted'>
                <span><svg width='28' height='8'><line x1='0' y1='4' x2='28' y2='4' className='lf-sch-edge' /></svg> {nls.localize('lightningflow/schematic/direct', 'direct')}</span>
                <span><svg width='28' height='8'><line x1='0' y1='4' x2='28' y2='4' className='lf-sch-edge lf-sch-via' /></svg> {nls.localize('lightningflow/schematic/throughGlue', 'through glue logic')}</span>
                <span><svg width='28' height='8'><line x1='0' y1='4' x2='28' y2='4' className='lf-sch-edge lf-sch-bus' /></svg> {nls.localize('lightningflow/schematic/bus', 'bus')}</span>
                <span>{nls.localize('lightningflow/schematic/doubleClickHint', 'Double-click a block to open it; click ▸ to expand it in place.')}</span>
            </div>;
        }
        if (sel.kind === 'edge') {
            const e = rendered.edges.find(x => x.id === sel.id);
            return <div className='lf-schematic-info'><span className='codicon codicon-git-commit' />
                <span className='lf-schematic-edge-title'>{e?.title.split('\n').join(' · ')}</span></div>;
        }
        const n = rendered.nodes.find(x => x.id === sel.id);
        if (!n) {
            return undefined;
        }
        if (n.cluster) {
            const part = n.cluster.parts.find(x => x.inst === sel.cell) ?? n.cluster.parts[0];
            return <div className='lf-schematic-info' data-testid='schematic-info'>
                <span className='lf-dse-name'>{part.name}</span>
                <span className='lf-muted'>{part.title.split('\n').slice(1).join(' · ')}</span>
                <span className='lf-tag'>{part.symbol}</span>
                {n.cluster.group && <span className='lf-tag'>{n.cluster.group.kind === 'diffpair' ? nls.localize('lightningflow/schematic/diffPair', 'diff pair') : nls.localize('lightningflow/schematic/mirror', 'mirror')}</span>}
                <span className='lf-grow' />
                {part.src && <a className='lf-link' title={part.src.file} onClick={() => this.openSource(part.src)}>
                    <span className='codicon codicon-go-to-file' /> {part.src.file.split('/').pop()}:{part.src.line}</a>}
            </div>;
        }
        const cell = sel.cell ? n.cells?.find(c => c.name === sel.cell) : undefined;
        const src = cell?.src ?? n.src;
        const drillPath = n.kind === 'port' ? undefined : this.instancePath(n.id, n.kind === 'array' ? sel.cell : undefined);
        const canOpen = !!drillPath?.length && !n.blackbox && !n.device && !n.self && (n.kind === 'instance' || !!sel.cell);
        return <div className='lf-schematic-info'>
            <span className='lf-dse-name'>{cell?.name ?? n.label}</span>
            {n.kind !== 'port' && <span className='lf-muted'>{n.moduleName}</span>}
            {n.blackbox && <span className='lf-tag'>{nls.localize('lightningflow/schematic/blackBox', 'black box')}</span>}
            {n.device && <span className='lf-tag'>{nls.localize('lightningflow/schematic/device', 'device')}</span>}
            {n.kind === 'array' && !cell && <span className='lf-muted'>{nls.localize('lightningflow/schematic/instances', '{0} instances', n.memberCount)}{n.internalLinks ? ` · ${nls.localize('lightningflow/schematic/linksBetween', '{0} links between them', n.internalLinks)}` : ''}</span>}
            {n.kind !== 'port' && <span className='lf-muted'>{nls.localize('lightningflow/schematic/ports', '{0} ports', n.ports.length)}</span>}
            {n.self && !this.isSpice() && <span className='lf-muted'>{nls.localize('lightningflow/schematic/logicCells', '{0} logic cells, not drawn', n.devices ?? 0)}</span>}
            {n.kind === 'instance' && this.isSpice() && n.devices !== undefined && <span className='lf-muted'>{nls.localize('lightningflow/schematic/devices', '{0} devices', n.devices)}</span>}
            {n.kind === 'port' && <span className='lf-muted'>{n.dir} {n.sub}</span>}
            <span className='lf-grow' />
            {canOpen && <button className='theia-button secondary lf-small' onClick={() => this.drillTo([...this.state.drill, ...drillPath!])}>
                <span className='codicon codicon-arrow-right' /> {nls.localize('lightningflow/schematic/open', 'Open')}</button>}
            {src && <a className='lf-link' title={src.file} onClick={() => this.openSource(src)}>
                <span className='codicon codicon-go-to-file' /> {src.file.split('/').pop()}:{src.line}</a>}
        </div>;
    }
}

interface CanvasProps {
    rendered: Rendered;
    selection: Selection;
    transform: Transform | undefined;
    onTransform(t: Transform): void;
    onSelect(s: Selection): void;
    onToggle(id: string): void;
    /** 双击块：有子块就钻进去 */
    onOpen(id: string): void;
    onDrillCell(id: string, cell: string): void;
}

/** SVG 画布：平移 / 缩放直接改 transform 属性，不经过 React 重绘 */
function SchematicCanvas(props: CanvasProps): React.ReactElement {
    const { rendered, selection } = props;
    const svgRef = React.useRef<SVGSVGElement>(null);
    const gRef = React.useRef<SVGGElement>(null);
    const t = React.useRef<Transform>(props.transform ?? { x: 0, y: 0, k: 1 });
    const apply = () => {
        gRef.current?.setAttribute('transform', `translate(${t.current.x},${t.current.y}) scale(${t.current.k})`);
        props.onTransform(t.current);
    };
    // 没有保存的视角（第一次、Fit）就适配窗口
    React.useLayoutEffect(() => {
        const svg = svgRef.current;
        if (!svg) {
            return;
        }
        if (props.transform) {
            t.current = props.transform;
        } else {
            const box = svg.getBoundingClientRect();
            if (box.width > 0 && box.height > 0) {
                const k = Math.min(1.5, box.width / Math.max(1, rendered.width), box.height / Math.max(1, rendered.height));
                t.current = { k, x: (box.width - rendered.width * k) / 2, y: (box.height - rendered.height * k) / 2 };
            }
        }
        apply();
    });
    React.useEffect(() => {
        const svg = svgRef.current!;
        const wheel = (e: WheelEvent) => {
            e.preventDefault();
            const box = svg.getBoundingClientRect();
            const mx = e.clientX - box.left, my = e.clientY - box.top;
            const f = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
            const k = Math.min(8, Math.max(0.02, t.current.k * f));
            t.current = { k, x: mx - (mx - t.current.x) * (k / t.current.k), y: my - (my - t.current.y) * (k / t.current.k) };
            apply();
        };
        svg.addEventListener('wheel', wheel, { passive: false });
        return () => svg.removeEventListener('wheel', wheel);
    }, []);
    const drag = React.useRef<{ x: number; y: number; moved: boolean } | undefined>(undefined);
    /** 刚结束的这次按下是不是拖动（拖动后松开不算点击） */
    const dragged = React.useRef(false);
    // 拖动的移动和松开都挂在 window 上：在块、连线上松开时它们的处理会 stopPropagation，
    // 鼠标拖出画布再松开也收不到画布的 mouseup，只挂在画布上会一直跟着鼠标走
    const onMouseDown = (e: React.MouseEvent) => {
        if (e.button !== 0) {
            return;
        }
        drag.current = { x: e.clientX, y: e.clientY, moved: false };
        dragged.current = false;
        const move = (ev: MouseEvent) => {
            const d = drag.current;
            if (!d || ev.buttons === 0) {
                stop();
                return;
            }
            const dx = ev.clientX - d.x, dy = ev.clientY - d.y;
            if (d.moved || Math.abs(dx) + Math.abs(dy) > 3) {
                d.moved = true;
                t.current = { ...t.current, x: t.current.x + dx, y: t.current.y + dy };
                d.x = ev.clientX;
                d.y = ev.clientY;
                apply();
            }
        };
        const stop = () => {
            dragged.current = !!drag.current?.moved;
            drag.current = undefined;
            window.removeEventListener('mousemove', move);
            window.removeEventListener('mouseup', stop, true);
        };
        window.addEventListener('mousemove', move);
        // 捕获阶段：先于块上的 mouseup 处理结束拖动，它们再按 dragged 判断是不是点击
        window.addEventListener('mouseup', stop, true);
    };
    const selectedNode = selection?.kind === 'node' ? selection.id : undefined;
    const related = new Set<string>();
    if (selectedNode) {
        for (const e of rendered.edges) {
            if (e.source === selectedNode || e.target === selectedNode) {
                related.add(e.id);
            }
        }
    }
    const click = (s: Selection) => (e: React.MouseEvent) => {
        e.stopPropagation();
        if (!dragged.current) {
            props.onSelect(s);
        }
    };
    return <svg ref={svgRef} className={`lf-schematic-canvas ${selectedNode ? 'lf-sch-focus' : ''}`}
        onMouseDown={onMouseDown}
        onMouseUp={e => { if (!dragged.current && e.target === svgRef.current) { props.onSelect(undefined); } }}>
        <g ref={gRef}>
            {rendered.nodes.filter(n => n.compound).map(n => <NodeView key={n.id} n={n} {...props} selected={selectedNode === n.id} click={click} />)}
            {rendered.edges.map(e => {
                const d = e.points.map((p, i) => `${i ? 'L' : 'M'}${p.x},${p.y}`).join(' ');
                const cls = ['lf-sch-edge', e.viaLogic ? 'lf-sch-via' : '', !e.viaLogic && e.width > 1 ? 'lf-sch-bus' : '',
                    related.has(e.id) || (selection?.kind === 'edge' && selection.id === e.id) ? 'lf-sch-hot' : ''].join(' ');
                return <g key={e.id} onMouseUp={click({ kind: 'edge', id: e.id })}>
                    <path d={d} className='lf-sch-edge-hit'><title>{e.title}</title></path>
                    <path d={d} className={cls} />
                    {e.label && <text x={e.points[0].x + 6} y={e.points[0].y - 3} className='lf-sch-width'>{e.label}</text>}
                </g>;
            })}
            {rendered.junctions.map((j, i) => <circle key={i} cx={j.x} cy={j.y} r={2.6} className='lf-sch-dot' data-testid='schematic-junction' />)}
            {rendered.nodes.filter(n => !n.compound).map(n => <NodeView key={n.id} n={n} {...props} selected={selectedNode === n.id} click={click} />)}
        </g>
    </svg>;
}

function NodeView(props: CanvasProps & { n: RNode; selected: boolean; click: (s: Selection) => (e: React.MouseEvent) => void }): React.ReactElement {
    const { n, selected, click, selection } = props;
    if (n.cluster) {
        const part = selection?.kind === 'node' && selection.id === n.id ? selection.cell : undefined;
        return <ClusterView n={n} selected={selected} selectedPart={part} onSelect={p => click({ kind: 'node', id: n.id, cell: p })} />;
    }
    if (n.kind === 'port') {
        const inp = n.dir === 'input';
        const tip = 10;
        const pts = inp
            ? `${n.x},${n.y} ${n.x + n.w - tip},${n.y} ${n.x + n.w},${n.y + n.h / 2} ${n.x + n.w - tip},${n.y + n.h} ${n.x},${n.y + n.h}`
            : `${n.x + tip},${n.y} ${n.x + n.w},${n.y} ${n.x + n.w},${n.y + n.h} ${n.x + tip},${n.y + n.h} ${n.x},${n.y + n.h / 2}`;
        return <g className={`lf-sch-port-node ${selected ? 'lf-sch-selected' : ''}`} onMouseUp={click({ kind: 'node', id: n.id })}>
            <polygon points={pts} />
            <text x={n.x + (inp ? 6 : tip + 4)} y={n.y + n.h / 2 + 4}>{n.label}<tspan className='lf-sch-sub'> {n.sub}</tspan></text>
        </g>;
    }
    const cls = ['lf-sch-node', n.compound ? 'lf-sch-compound' : '', n.blackbox ? 'lf-sch-blackbox' : '', n.device ? 'lf-sch-device' : '', n.kind === 'array' ? 'lf-sch-array' : '',
        selected ? 'lf-sch-selected' : ''].join(' ');
    return <g className={cls} onMouseUp={click({ kind: 'node', id: n.id })}
        onDoubleClick={e => { e.stopPropagation(); props.onOpen(n.id); }}>
        {n.kind === 'array' && !n.expanded && <>
            <rect x={n.x + 8} y={n.y - 8} width={n.w} height={n.h} rx={4} className='lf-sch-stack' />
            <rect x={n.x + 4} y={n.y - 4} width={n.w} height={n.h} rx={4} className='lf-sch-stack' />
        </>}
        <rect x={n.x} y={n.y} width={n.w} height={n.h} rx={4} className='lf-sch-body'><title>{`${n.instName ?? n.label} : ${n.moduleName ?? ''}${n.blackbox ? ` (${nls.localize('lightningflow/schematic/blackBox', 'black box')})` : ''}`}</title></rect>
        {n.expandable && <text x={n.x + 8} y={n.y + 14} className='lf-sch-twisty'
            onMouseDown={e => e.stopPropagation()} onMouseUp={e => e.stopPropagation()}
            onClick={e => { e.stopPropagation(); props.onToggle(n.id); }}
            onDoubleClick={e => e.stopPropagation()}>{n.expanded ? '▾' : '▸'}<title>{n.expanded ? nls.localize('lightningflow/schematic/collapse', 'Collapse') : nls.localize('lightningflow/schematic/expandInPlace', 'Expand in place')}</title></text>}
        <text x={n.x + (n.expandable ? 22 : 8)} y={n.y + 14} className='lf-sch-label'>{n.label}</text>
        <text x={n.x + 8} y={n.y + 27} className='lf-sch-sub'>{n.sub}{n.blackbox ? `  · ${nls.localize('lightningflow/schematic/blackBox', 'black box')}` : ''}</text>
        {n.cellLinks && <g className='lf-sch-cell-links'>{n.cellLinks.map((l, i) => <line key={i} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} />)}</g>}
        {n.cells?.map(c => {
            const sel = selection?.kind === 'node' && selection.id === n.id && selection.cell === c.name;
            return <g key={c.name} className={`lf-sch-cell ${sel ? 'lf-sch-selected' : ''}`}
                onMouseUp={click({ kind: 'node', id: n.id, cell: c.name })}
                onDoubleClick={e => { e.stopPropagation(); props.onDrillCell(n.id, c.name); }}>
                <rect x={c.x} y={c.y} width={c.w} height={c.h} rx={3}><title>{c.name}</title></rect>
                <text x={c.x + c.w / 2} y={c.y + c.h / 2 + 3} textAnchor='middle'>{shortCell(c.name)}</text>
            </g>;
        })}
        {n.ports.map(p => <g key={p.id} className='lf-sch-pin'>
            <rect x={p.x - 4} y={p.y - 4} width={8} height={8} />
            <text x={p.side === 'W' ? p.x + 7 : p.x - 7} y={p.y + 3.5} textAnchor={p.side === 'W' ? 'start' : 'end'}>
                {p.name}{p.width > 1 ? <tspan className='lf-sch-sub'> [{p.width}]</tspan> : undefined}<title>{`${p.dir} ${p.name} [${p.width}]`}</title></text>
        </g>)}
    </g>;
}

/** 阵列格子里显示的短名：下标 */
function shortCell(name: string): string {
    const idx = [...name.matchAll(/\[(\d+)\]|(\d+)$/g)].map(m => m[1] ?? m[2]);
    return idx.length ? idx.join(',') : name;
}
