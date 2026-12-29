import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import { Emitter } from '@theia/core/lib/common/event';
import { backendFsPath } from '../backend-fs-path';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { DseService, DseSimInfo } from '../../common/dse-protocol';
import { IndexedFile } from '../../common/workspace-index-protocol';
import { WorkspaceIndex } from '../workspace-index';

/**
 * Simulation 视图各 section 共用的数据：工作区里的波形文件，以及 accel-dse 第 5 层 RTL 仿真的流程脚本、testbench、用例表。
 * 第一个 section 显示时才加载；工作区或相关文件变了自动刷新。
 */
@injectable()
export class SimulationModel {

    /** 只在商业绑定里有：没有时（公开版）RTL 测试那几节显示“不支持”的提示，波形一节照常 */
    @inject(DseService) @optional()
    protected readonly dse?: DseService;

    @inject(WorkspaceIndex)
    protected readonly index!: WorkspaceIndex;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    @inject(FileService)
    protected readonly fileService!: FileService;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange = this.onDidChangeEmitter.event;

    info: DseSimInfo | undefined;
    waves: IndexedFile[] | undefined;
    loading = false;
    loadError: string | undefined;
    roots: string[] = [];
    protected started = false;
    protected timer: number | undefined;

    @postConstruct()
    protected init(): void {
        this.workspace.onWorkspaceChanged(() => this.started && this.refresh());
        this.fileService.onDidFilesChange(e => {
            if (this.started && e.changes.some(c => /\/(test|scripts)\/RTL\//.test(c.resource.path.toString()))) {
                this.scheduleRefresh();
            }
        });
        // 波形文件由共享的工作区索引跟踪
        this.index.onDidChange(() => this.started && this.scheduleRefresh());
    }

    protected scheduleRefresh(): void {
        window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => this.refresh(), 400);
    }

    ensureLoaded(): void {
        if (!this.started) {
            this.started = true;
            this.refresh();
        }
    }

    async refresh(): Promise<void> {
        this.loading = true;
        this.onDidChangeEmitter.fire();
        this.roots = (await this.workspace.roots).map(r => backendFsPath(r.resource));
        const [info, waves] = await Promise.allSettled([this.dse ? this.dse.load(this.roots) : Promise.resolve(undefined), this.index.query(['waveform'])]);
        if (info.status === 'fulfilled') {
            this.info = info.value ?? undefined;
            this.loadError = undefined;
        } else {
            this.loadError = info.reason instanceof Error ? info.reason.message : String(info.reason);
        }
        this.waves = waves.status === 'fulfilled' ? waves.value : [];
        this.loading = false;
        this.onDidChangeEmitter.fire();
    }

    relative(abs: string): string {
        const root = this.info?.root && abs.startsWith(`${this.info.root}/`) ? this.info.root : this.roots.find(r => abs.startsWith(`${r}/`));
        return root ? abs.slice(root.length + 1) : abs;
    }
}
