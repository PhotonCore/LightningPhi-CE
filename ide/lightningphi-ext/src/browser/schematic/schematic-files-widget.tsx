import * as React from 'react';
import { inject, injectable, named, postConstruct } from '@theia/core/shared/inversify';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { Message } from '@theia/core/shared/@lumino/messaging';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { RtlFile, SchematicService, SchematicToolStatus } from '../../common/schematic-protocol';
import { TruncatedNote, WorkspaceIndex } from '../workspace-index';
import { SchematicManager } from './schematic-manager';
import { SchematicSection } from './schematic-section';
import { EmptyState, ListRow, Pane, PaneSection, PaneStatus, SearchBox, fmtSize } from '../pane/pane';
import { nls } from '@theia/core/lib/common/nls';
import { ChipContextModel, ChipContextRows } from '../pane/chip-context';

/** 左侧 Schematic 视图：列出工作区里的文件列表（.f）、RTL 源文件、SPICE 网表和 Xschem 原理图，点击在主区域打开 */
@injectable()
export class SchematicFilesWidget extends ReactWidget {

    static readonly ID = 'lightningflow:schematic';
    static readonly LABEL = nls.localize('lightningflow/workbench/schematic', 'Schematic');

    @inject(SchematicService)
    protected readonly service!: SchematicService;

    @inject(SchematicManager)
    protected readonly manager!: SchematicManager;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    @inject(WorkspaceIndex)
    protected readonly index!: WorkspaceIndex;

    @inject(ChipContextModel)
    protected readonly chipContext!: ChipContextModel;

    @inject(ContributionProvider) @named(SchematicSection)
    protected readonly sectionProvider!: ContributionProvider<SchematicSection>;

    protected files: RtlFile[] | undefined;
    protected roots: string[] = [];
    protected tool: SchematicToolStatus | undefined;
    protected filter = '';
    protected collapsed = new Set<string>();
    /** 正在扫描（标题下显示转圈）；scanSeq 防止慢的旧扫描覆盖新结果 */
    protected scanning = false;
    protected scanSeq = 0;
    /** 什么都没扫到时自动重试：第几次、下一次的定时器 */
    protected retries = 0;
    protected retryTimer: number | undefined;

    /** 附加分节（商业侧的设计原理图等）；公开版没有 */
    protected get sections(): SchematicSection[] {
        return this.sectionProvider.getContributions();
    }

    @postConstruct()
    protected init(): void {
        this.id = SchematicFilesWidget.ID;
        this.title.label = SchematicFilesWidget.LABEL;
        this.title.caption = SchematicFilesWidget.LABEL;
        this.title.iconClass = 'codicon codicon-circuit-board';
        this.title.closable = true;
        this.addClass('lf-schematic-files');
        this.toDispose.push(this.workspace.onWorkspaceChanged(() => this.load()));
        // 文件增删改由共享的工作区索引增量更新，这里只跟着它刷新列表
        this.toDispose.push(this.index.onDidChange(() => this.load()));
        this.toDispose.push({ dispose: () => window.clearTimeout(this.retryTimer) });
        for (const section of this.sections) {
            this.toDispose.push(section.onDidChange(() => this.update()));
        }
        this.toDispose.push(this.chipContext.onDidChange(() => this.update()));
        this.service.toolStatus().then(t => { this.tool = t; this.update(); });
        this.load();
    }

    /** 标题栏的刷新按钮：工作区索引全量重扫（其他视图也跟着更新），转圈至少显示一小会儿，让人看得出扫过了 */
    async refresh(): Promise<void> {
        this.retries = 0;
        await this.rescan(400);
    }

    protected async rescan(minMs = 0): Promise<void> {
        const started = Date.now();
        window.clearTimeout(this.retryTimer);
        this.scanning = true;
        this.update();
        await this.index.rescan().catch(() => undefined);
        await new Promise(r => setTimeout(r, Math.max(0, minMs - (Date.now() - started))));
        this.scanning = false;
        await this.load();
    }

    /** 从索引取列表（有索引时是毫秒级） */
    protected async load(): Promise<void> {
        const seq = ++this.scanSeq;
        window.clearTimeout(this.retryTimer);
        this.roots = await this.index.roots();
        // IDE 后端重启时这次调用可能失败：保留旧列表，按空结果安排重试
        let failed = false;
        const files = await this.service.listSources(this.roots).catch(() => { failed = true; return this.files ?? []; });
        await this.index.status().catch(() => undefined);
        if (seq !== this.scanSeq) {
            return;
        }
        this.files = files;
        if ((failed || !files.length) && this.roots.length) {
            this.scheduleRetry();
        } else {
            this.retries = 0;
        }
        this.update();
    }

    /** 没找到设计（工作区还在同步、后端刚重启……）：2 s、5 s、15 s 后重扫，之后每 30 s 一次，视图隐藏时停 */
    protected scheduleRetry(): void {
        const delay = [2000, 5000, 15000][this.retries] ?? 30000;
        this.retries++;
        this.retryTimer = window.setTimeout(() => {
            if (this.isVisible) {
                this.rescan();
            }
        }, delay);
    }

    /** 每次显示视图都从索引取一遍，列表不会停在旧结果上 */
    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        this.load();
        this.sections.forEach(x => x.refresh());
    }

    protected relative(file: string): string {
        const root = this.roots.find(r => file.startsWith(`${r}/`));
        return root ? file.slice(root.length + 1) : file;
    }

    protected render(): React.ReactNode {
        const t = this.tool;
        return <Pane>
            {/* 工具状态只在出问题时显示（正常时不占位置） */}
            {t?.unsupported && <div className='lf-pane-hint lf-schematic-rtl-unsupported'>
                {nls.localize('lightningflow/schematic/rtlUnavailable', 'RTL block diagrams are not available right now. SPICE netlists can be viewed.')}
            </div>}
            {t && !t.ok && !t.unsupported && <>
                <PaneStatus state='error' title={`${t.path}\n${t.message ?? ''}`}>{nls.localize('lightningflow/schematic/slangMissing', 'slang front-end missing')}</PaneStatus>
                <div className='lf-pane-error'>{t.message}</div>
            </>}
            {this.scanning && this.files !== undefined && <PaneStatus state='busy'>{nls.localize('lightningflow/schematic/scanning', 'Scanning the workspace…')}</PaneStatus>}
            {!this.scanning && this.index.truncated.length > 0 && <TruncatedNote statuses={this.index.truncated} />}
            <ChipContextRows model={this.chipContext} />
            {this.sections.map((x, i) => <React.Fragment key={i}>{x.render()}</React.Fragment>)}
            {this.renderFiles()}
        </Pane>;
    }

    protected renderFiles(): React.ReactNode {
        if (!this.files) {
            return <PaneStatus state='busy'>{nls.localize('lightningflow/schematic/searchingRtl', 'Searching for RTL…')}</PaneStatus>;
        }
        if (!this.files.length) {
            return <EmptyState icon='codicon-circuit-board'>{nls.localize('lightningflow/schematic/noSources', 'No RTL (.f / .sv / .v), SPICE netlists or Xschem schematics (.sch) in the workspace.')}
                <div className='lf-muted' title={this.roots.join('\n')}>{this.roots.length ? this.roots.join(', ') : nls.localize('lightningflow/schematic/noWorkspace', 'No workspace folder is open.')}</div>
                {this.roots.length > 0 && <div className='lf-muted'>{nls.localize('lightningflow/schematic/autoRetry', 'Scanning again automatically.')}</div>}
                <a className='lf-link' onClick={() => this.refresh()}>{nls.localize('lightningflow/schematic/rescan', 'Scan again')}</a></EmptyState>;
        }
        const f = this.filter.toLowerCase();
        const shown = this.files.filter(x => !f || this.relative(x.file).toLowerCase().includes(f));
        const lists = shown.filter(x => x.kind === 'rtl' && x.file.endsWith('.f'));
        const sources = shown.filter(x => x.kind === 'rtl' && !x.file.endsWith('.f'));
        const sch = shown.filter(x => x.kind === 'xschem');
        const spice = shown.filter(x => x.kind === 'spice');
        return <>
            <SearchBox value={this.filter} placeholder={nls.localize('lightningflow/schematic/filterFiles', 'Filter files')} onChange={v => { this.filter = v; this.update(); }} />
            {shown.length === 0 && <div className='lf-pane-hint'>{nls.localize('lightningflow/schematic/noMatch', 'No match.')}</div>}
            {lists.length > 0 && this.section('lists', nls.localize('lightningflow/schematic/fileLists', 'File lists'), lists, 'codicon-list-flat')}
            {sources.length > 0 && this.section('sources', nls.localize('lightningflow/schematic/sources', 'Sources'), sources, 'codicon-file-code')}
            {sch.length > 0 && this.section('xschem', nls.localize('lightningflow/schematic/xschemSection', 'Xschem Schematics'), sch, 'codicon-circuit-board')}
            {spice.length > 0 && this.section('spice', nls.localize('lightningflow/schematic/spiceSection', 'SPICE Netlists'), spice, 'codicon-symbol-structure')}
        </>;
    }

    protected section(key: string, title: string, files: RtlFile[], icon: string): React.ReactNode {
        const open = !this.collapsed.has(key);
        return <PaneSection title={title} count={files.length} open={open}
            onToggle={() => { open ? this.collapsed.add(key) : this.collapsed.delete(key); this.update(); }}>
            {files.map(f => {
                const rel = this.relative(f.file);
                const slash = rel.lastIndexOf('/');
                return <ListRow key={f.file} icon={icon} label={rel.slice(slash + 1)} detail={slash > 0 ? rel.slice(0, slash) : undefined}
                    meta={fmtSize(f.size)} title={f.file} onClick={() => this.manager.open({ file: f.file })} />;
            })}
        </PaneSection>;
    }
}
