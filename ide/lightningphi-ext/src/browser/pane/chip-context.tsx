import * as React from 'react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { DisposableCollection } from '@theia/core/lib/common/disposable';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { nls } from '@theia/core/lib/common/nls';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { CHIPS_FILE, PDK_ROOT_DEFAULT, PDK_ROOT_PREF } from '../../common/chips';
import { ChipContext, contextLine, detailLabel, noticeText } from '../../common/chip-process-view';
import { ChipContextReport, LayoutService } from '../../common/layout-protocol';
import { hybridBadgeTip, hybridFlag } from '../../common/hybrid';
import { backendFsPath } from '../backend-fs-path';

/**
 * Layout / Simulation / Schematic 三个视图共用的“当前 PDK 及来源”数据（设计稿 §4）。只读：
 * 经 LayoutService.chipContexts 向后端要（PDK 是否已装、pdk_digest 是否一致由后端按 PDK 根判断），chips.json 变了或工作区变了就重取。
 */
@injectable()
export class ChipContextModel {

    @inject(LayoutService)
    protected readonly layouts!: LayoutService;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(PreferenceService)
    protected readonly preferences!: PreferenceService;

    @inject(CommandRegistry)
    protected readonly commands!: CommandRegistry;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange: Event<void> = this.onDidChangeEmitter.event;
    protected readonly toDispose = new DisposableCollection(this.onDidChangeEmitter);

    report: ChipContextReport | undefined;
    protected seq = 0;
    protected timer: number | undefined;

    @postConstruct()
    protected init(): void {
        this.toDispose.push(this.workspace.onWorkspaceChanged(() => this.schedule()));
        this.toDispose.push(this.fileService.onDidFilesChange(e => {
            if (e.changes.some(c => c.resource.path.base === CHIPS_FILE)) {
                this.schedule();
            }
        }));
        this.toDispose.push(this.preferences.onPreferenceChanged(e => e.preferenceName === PDK_ROOT_PREF && this.schedule()));
        this.schedule();
    }

    protected schedule(): void {
        window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => this.refresh(), 150);
    }

    /** 打开“芯片与 PDK”选择框（命令在 process-select.tsx 里注册；这里只发命令，避免模块互相依赖） */
    openSelect(): void {
        this.commands.executeCommand('lightningflow.process.select');
    }

    async refresh(): Promise<void> {
        const seq = ++this.seq;
        const roots = (await this.workspace.roots).map(r => backendFsPath(r.resource));
        const pdkRoot = this.preferences.get<string>(PDK_ROOT_PREF, PDK_ROOT_DEFAULT) || PDK_ROOT_DEFAULT;
        let report: ChipContextReport;
        try {
            report = await this.layouts.chipContexts(roots, pdkRoot);
        } catch (e) {
            report = { chips: [], error: e instanceof Error ? e.message : String(e) };
        }
        if (seq === this.seq) {
            this.report = report;
            this.onDidChangeEmitter.fire();
        }
    }
}

function ChipRow(props: { c: ChipContext; onChange: () => void }): React.ReactElement {
    const { c, onChange } = props;
    const [open, setOpen] = React.useState(false);
    const hasMore = c.detail.length > 0 || c.gaps.length > 0;
    return <div className={`lf-chip-context-row lf-chip-source-${c.source}`} data-chip={c.chip} data-source={c.source}>
        <div className='lf-chip-context-head' onClick={() => hasMore && setOpen(!open)} role='button'
            title={nls.localize('lightningflow/chipContext/title', 'Chip {0}: the PDK in use and where that choice came from (read-only; from chips.json)', c.chip)}>
            <span className={`codicon ${open ? 'codicon-chevron-down' : 'codicon-chevron-right'}`} />
            <span className='lf-chip-context-name'>{c.chip}</span>
            {c.hybrid && <span className='lf-chip-context-hybrid' data-chip-hybrid title={hybridBadgeTip(c.hybrid.theory)}><span className='codicon codicon-warning' />{hybridFlag()}</span>}
            <span className='lf-chip-context-line'>{contextLine(c)}</span>
            <span className='lf-chip-context-change' data-chip-change role='button' tabIndex={0}
                title={nls.localize('lightningflow/chipContext/changeTip', 'Choose a different PDK for the chips (installed, registered PDKs only)')}
                onClick={e => { e.stopPropagation(); onChange(); }}
                onKeyDown={e => { if (e.key === 'Enter') { e.stopPropagation(); onChange(); } }}>
                <span className='codicon codicon-edit' />{nls.localize('lightningflow/chipContext/change', 'Change')}
            </span>
        </div>
        {c.notices.map(n => <div key={n.kind} className='lf-pane-hint lf-chip-context-notice' data-notice={n.kind}>
            <span className='codicon codicon-warning' />{noticeText(n)}</div>)}
        {open && <div className='lf-chip-context-detail'>
            {c.detail.map(d => <div key={d.id} data-detail={d.id}><span className='lf-muted'>{detailLabel(d.id)}: </span>{d.value}</div>)}
            {c.gaps.length > 0 && <div><span className='lf-muted'>{nls.localize('lightningflow/chipContext/gaps', 'Gaps')}: </span><ul>{c.gaps.map((g, i) => <li key={i}>{g}</li>)}</ul></div>}
        </div>}
    </div>;
}

/** 芯片上下文区：每颗芯片一行；没有 chips.json 时不占位置 */
export function ChipContextRows(props: { model: ChipContextModel }): React.ReactElement | null {
    const r = props.model.report;
    if (!r || (!r.chips.length && !r.error)) {
        return null;
    }
    return <div className='lf-chip-context' data-testid='chip-context'>
        {r.error && <div className='lf-pane-error'>{r.error}</div>}
        {r.chips.map(c => <ChipRow key={c.chip} c={c} onChange={() => props.model.openSelect()} />)}
    </div>;
}
