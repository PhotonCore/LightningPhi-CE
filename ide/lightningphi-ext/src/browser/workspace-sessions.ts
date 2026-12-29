import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { Emitter } from '@theia/core/lib/common/event';
import { backendFsPath } from './backend-fs-path';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { SessionChain, WorkspaceSessionsInfo, WorkspaceSessionsService } from '../common/workspace-sessions';

/**
 * 前端的会话索引：活跃会话、每个会话移交出去的规格、DSE 是否支持 --spec。
 * 各视图（LightningAgent™、LightningDSE™）从这里读、往这里记；数据在工作区的 .ide/ 下。
 */
@injectable()
export class WorkspaceSessions {

    @inject(WorkspaceSessionsService)
    protected readonly service!: WorkspaceSessionsService;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange = this.onDidChangeEmitter.event;

    @inject(FileService)
    protected readonly fileService!: FileService;

    protected info: WorkspaceSessionsInfo | undefined;
    protected loading: Promise<WorkspaceSessionsInfo | undefined> | undefined;
    /** 活跃会话的完整链路（ P2），文件变了就重算 */
    activeChain: SessionChain | undefined;
    protected chainTimer: number | undefined;

    @postConstruct()
    protected init(): void {
        this.fileService.onDidFilesChange(e => {
            if (e.changes.some(c => /\/(out\/runs|arch|\.ide|requirements)\//.test(c.resource.path.toString()))) {
                window.clearTimeout(this.chainTimer);
                this.chainTimer = window.setTimeout(() => this.load(true), 1000);
            }
        });
    }

    protected async root(): Promise<string | undefined> {
        const r = (await this.workspace.roots)[0];
        return r && backendFsPath(r.resource);
    }

    /** 读一次（之后用缓存；reload 强制重读） */
    async load(reload = false): Promise<WorkspaceSessionsInfo | undefined> {
        if (!this.loading || reload) {
            this.loading = this.root().then(async root => {
                this.info = root ? await this.service.read(root) : undefined;
                const active = this.info?.state.activeSession;
                this.activeChain = root && active ? await this.service.chain(root, active).catch(() => undefined) : undefined;
                this.onDidChangeEmitter.fire();
                return this.info;
            });
        }
        return this.loading;
    }

    get activeSession(): string | undefined {
        return this.info?.state.activeSession;
    }

    get dseSpecOption(): boolean {
        return !!this.info?.dseSpecOption;
    }

    /** 某个会话移交出去的规格（相对工作区根），最近的在后 */
    specsOf(session: string | undefined): string[] {
        return session ? this.info?.index.sessions[session]?.specs.map(s => s.file) ?? [] : [];
    }

    /** 这份规格属于哪个会话（最近一次移交到它的） */
    sessionOfSpec(spec: string): string | undefined {
        return Object.entries(this.info?.index.sessions ?? {}).find(([, r]) => r.specs.some(s => s.file === spec))?.[0];
    }

    /** 任意会话的链路（不缓存） */
    async chain(session: string): Promise<SessionChain | undefined> {
        const root = await this.root();
        return root ? this.service.chain(root, session) : undefined;
    }

    async setActive(session: string | undefined): Promise<void> {
        const root = await this.root();
        if (!root || this.info?.state.activeSession === session) {
            return;
        }
        await this.service.setActive(root, session);
        await this.load(true);
    }

    /** 会话索引进 git：不为记录运行单独重读链路，out/runs 和 .ide 的文件事件会触发重算 */
    async recordRun(session: string, run: string): Promise<void> {
        const root = await this.root();
        if (root) {
            await this.service.recordRun(root, session, run);
        }
    }

    async recordSpec(session: string, requirements: string | undefined, spec: string): Promise<void> {
        const root = await this.root();
        if (root) {
            await this.service.recordSpec(root, session, requirements, spec);
            await this.load(true);
        }
    }
}
