import { nls } from '@theia/core/lib/common/nls';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { Emitter } from '@theia/core/lib/common/event';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { CHIPS_FILE, ChipsConfig, parseChips } from '../../common/chips';
import { PROCESS_STALE_TEXT, ProcessChange, StageProcessInfo, StaleInfo, staleStages } from '../../common/process-stale';
import { RunStageModel } from './run-stage-model';
import { SimRunsModel } from './sim-runs-model';

/** 变化的一句话说明（界面文字，英文；PDK 名 / 变体名原样） */
export function changeText(c: ProcessChange): string {
    switch (c.kind) {
        case 'pdk': return nls.localize('lightningflow/simulation/staleWhyPdk', 'chip {0}: PDK {1} → {2}', c.chip, c.from ?? '—', c.to ?? '—');
        case 'variant': return nls.localize('lightningflow/simulation/staleWhyVariant', 'chip {0}: variant {1} → {2}', c.chip, c.from ?? 'none', c.to ?? 'none');
        case 'settings': return nls.localize('lightningflow/simulation/staleWhySettings', 'chip {0}: process settings in chips.json changed', c.chip);
        case 'pdk-content': return nls.localize('lightningflow/simulation/staleWhyContent', 'chip {0}: the installed PDK content changed', c.chip);
        default: return nls.localize('lightningflow/simulation/staleWhyRemoved', 'chip {0} (PDK {1}) is no longer in chips.json', c.chip, c.from ?? '—');
    }
}

/** 过期标记的完整说明：自己的工艺变化，其次依赖的过期上游环节 */
export function staleReason(info: StaleInfo): string {
    return [...info.changes.map(changeText),
        ...info.upstream.length ? [nls.localize('lightningflow/simulation/staleWhyUpstream', 'built on {0}, which is stale', info.upstream.join(', '))] : []].join('; ');
}

export function staleLabel(): string {
    return nls.localize('lightningflow/simulation/processStale', PROCESS_STALE_TEXT);
}

/**
 * 换 PDK 后各环节结论的过期标记（设计稿 §2.3）：环节行、Timing 摘要、Layout 版图提示条共用同一份判定与同一个标记组件（ProcessStaleBadge）。
 * 读工作区 chips.json（改了就重读），与各环节 stage.json 里的 process_basis 比；不复算摘要。
 */
@injectable()
export class ProcessStaleModel {

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(SimRunsModel)
    protected readonly runs!: SimRunsModel;

    @inject(RunStageModel)
    protected readonly stages!: RunStageModel;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange = this.onDidChangeEmitter.event;

    protected config: ChipsConfig | undefined;
    protected root: string | undefined;
    protected seq = 0;

    @postConstruct()
    protected init(): void {
        this.fileService.onDidFilesChange(e => {
            if (e.changes.some(c => c.resource.path.base === CHIPS_FILE)) {
                void this.reload();
            }
        });
        this.runs.onDidChange(() => {
            if (this.runs.root !== this.root) {
                void this.reload();
            }
        });
        this.stages.onDidChange(() => this.onDidChangeEmitter.fire());
        void this.reload();
    }

    async reload(): Promise<void> {
        const seq = ++this.seq;
        const root = this.runs.root;
        let config: ChipsConfig | undefined;
        if (root) {
            try {
                const parsed = parseChips((await this.fileService.read(FileUri.create(`${root}/${CHIPS_FILE}`))).value.toString());
                config = parsed.errors.length ? undefined : parsed.config;
            } catch {
                config = undefined;
            }
        }
        if (seq === this.seq) {
            this.root = root;
            this.config = config;
            this.onDidChangeEmitter.fire();
        }
    }

    /** 这个运行里过期的环节（环节 id → 说明）；没有 chips.json 或没有过期环节为空 */
    staleOf(run: string): Map<string, StaleInfo> {
        const info = new Map<string, StageProcessInfo>();
        for (const e of this.stages.entries(run)) {
            if (e.read && !('unreadable' in e.read)) {
                info.set(e.id, { basis: e.read.processBasis, consumed: e.read.consumed });
            }
        }
        return staleStages(info, this.config);
    }

    /** 路径 …/out/runs/<run>/<stage>/… 所属的运行与环节 */
    static locate(file: string): { run: string; stage: string } | undefined {
        const m = /\/out\/runs\/([^/]+)\/([^/]+)\//.exec(file);
        return m ? { run: m[1], stage: m[2] } : undefined;
    }
}
