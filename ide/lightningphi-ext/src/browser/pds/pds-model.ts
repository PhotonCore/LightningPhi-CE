import URI from '@theia/core/lib/common/uri';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { StorageService } from '@theia/core/lib/browser';
import { Emitter } from '@theia/core/lib/common/event';
import { backendFsPath } from '../backend-fs-path';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { GdsfactoryService, GfCell } from '../../common/gdsfactory-protocol';
import { isSandboxTempRun } from '../../common/workspace-index-protocol';
import { PdsMethodExtensions } from './pds-method-extension';
import { PIC_DIR, PdsDevice, PdsInfo, PdsService, PdsTask } from '../../common/pds-protocol';

/**
 * LightningPDS 的数据：PIC spec、器件任务、结果、求解后端；选中的器件。其它方法的运行数据由扩展自己的模型管。
 * 侧栏各分节和主区域的 Design Region / Structure 都读它；pic/ 下的文件变了就重读。
 */
/** 「从运行加载」选中的运行（按工作区存），刷新页面后还在 */
const SPEC_RUN_KEY = 'lightningflow.pds.specRun';

@injectable()
export class PdsModel {

    @inject(StorageService)
    protected readonly storage!: StorageService;

    @inject(PdsService)
    protected readonly service!: PdsService;

    @inject(PdsMethodExtensions)
    protected readonly extensions!: PdsMethodExtensions;

    @inject(GdsfactoryService)
    protected readonly gf!: GdsfactoryService;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    @inject(FileService)
    protected readonly fileService!: FileService;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange = this.onDidChangeEmitter.event;

    info: PdsInfo | undefined;
    /** 额外读哪次运行 out/runs/<id>/dse/ 里的 PIC spec；没选 = 只读 pic/spec/ */
    specRunId: string | undefined;
    loading = false;
    loadError: string | undefined;
    selected: string | undefined;
    /** 正在生成版图的器件 */
    building = new Set<string>();
    buildErrors = new Map<string, string>();
    /** buildErrors 里“要完整重算”的那几个：task 改回去（不再需要完整重算）后这条报错就过时了，refresh 时清掉 */
    protected readonly fullRerunErrors = new Set<string>();
    /** gdsfactory 模板（参数化方法用） */
    templates: GfCell[] = [];
    templatesError: string | undefined;
    protected timer: number | undefined;
    protected loaded = false;
    protected libraryLoad: Promise<void> | undefined;

    @postConstruct()
    protected init(): void {
        this.workspace.onWorkspaceChanged(async () => {
            this.specRunId = await this.storage.getData<string>(SPEC_RUN_KEY);
            this.refresh();
        });
        this.fileService.onDidFilesChange(e => {
            const root = this.info?.root;
            if (root && e.changes.some(c => backendFsPath(c.resource).startsWith(`${root}/${PIC_DIR}/`) || backendFsPath(c.resource).startsWith(`${root}/devices/`))) {
                window.clearTimeout(this.timer);
                this.timer = window.setTimeout(() => this.refresh(), 400);
            }
        });
    }

    /** 第一次显示时再读（没打开过这个视图就不去跑 gdsfactory） */
    ensureLoaded(): void {
        if (!this.loaded) {
            this.loaded = true;
            this.storage.getData<string>(SPEC_RUN_KEY).then(id => {
                this.specRunId ??= id;
                return this.refresh();
            });
            this.libraryLoad = this.gf.library().then(lib => {
                this.templates = lib.cells;
                this.templatesError = lib.error;
                this.onDidChangeEmitter.fire();
            });
        }
    }

    /** gdsfactory 模板列表读完（出错也算读完，错误在 templatesError）：标题栏的 + 要等它，否则读取期间点 + 看到的是一个空的选择列表 */
    async templatesReady(): Promise<void> {
        this.ensureLoaded();
        await this.libraryLoad;
    }

    async refresh(): Promise<void> {
        const root = (await this.workspace.roots)[0];
        if (!root) {
            this.info = undefined;
            this.onDidChangeEmitter.fire();
            return;
        }
        this.loading = true;
        this.onDidChangeEmitter.fire();
        try {
            this.info = await this.service.load(backendFsPath(root.resource), this.specRunId);
            this.loadError = undefined;
            for (const name of [...this.fullRerunErrors]) {
                if (!this.info.devices.find(d => d.name === name)?.needsFullRerun) {
                    this.fullRerunErrors.delete(name);
                    this.buildErrors.delete(name);
                }
            }
            if (!this.info.devices.some(d => d.name === this.selected)) {
                this.selected = this.info.devices[0]?.name;
            }
        } catch (e) {
            this.loadError = e instanceof Error ? e.message : String(e);
        }
        this.loading = false;
        this.onDidChangeEmitter.fire();
    }

    /** out/runs/ 下的运行目录，有 dse 或 pic 环节记录（stage.json）的标出来；最新的（名字大的）在前 */
    async listSpecRuns(): Promise<Array<{ id: string; hasSpecStage: boolean }>> {
        const root = (await this.workspace.roots)[0];
        if (!root) {
            return [];
        }
        const runs = root.resource.resolve('out').resolve('runs');
        const dirs = (await this.fileService.resolve(runs).catch(() => undefined))?.children?.filter(c => c.isDirectory && !isSandboxTempRun(c.name)) ?? [];
        const out = await Promise.all(dirs.map(async d => ({ id: d.name, hasSpecStage: await this.hasAnyStage(d.resource, ['dse', 'pic', ...this.extensions.specStages()]) })));
        return out.sort((a, b) => b.id.localeCompare(a.id));
    }

    private async hasAnyStage(run: URI, stages: string[]): Promise<boolean> {
        return (await Promise.all(stages.map(st => this.hasStage(run, st)))).some(Boolean);
    }

    private hasStage(run: URI, stage: string): Promise<boolean> {
        return this.fileService.exists(run.resolve(stage).resolve('stage.json'));
    }

    async setSpecRun(id: string | undefined): Promise<void> {
        this.specRunId = id;
        await this.storage.setData(SPEC_RUN_KEY, id);
        await this.refresh();
    }

    get device(): PdsDevice | undefined {
        return this.info?.devices.find(d => d.name === this.selected);
    }

    /** 选中器件的任务：已经建了就是 task.json，没建就是 spec 给的缺省任务 */
    get task(): PdsTask | undefined {
        const d = this.device;
        return d?.task ?? d?.proposed;
    }

    select(name: string): void {
        if (name !== this.selected) {
            this.selected = name;
            this.onDidChangeEmitter.fire();
        }
    }

    /** 改任务并写回 task.json（还没建任务的会就此建起来） */
    async editTask(fn: (t: PdsTask) => void): Promise<void> {
        const d = this.device;
        const base = d?.task ?? d?.proposed;
        if (!d || !base || !this.info) {
            return;
        }
        const task: PdsTask = JSON.parse(JSON.stringify(base));
        fn(task);
        d.task = task;
        // pic 环节的结果按 geometry.solve_hash 判过期（哈希只有后端算得出来），写完 task.json 再向后端要；其余的在这里直接比 template / params
        const hashed = !!d.result?.geometry;
        if (d.result && !hashed) {
            d.stale = task.template !== d.result.template || JSON.stringify(task.params ?? {}) !== JSON.stringify(d.result.params ?? {});
        }
        this.onDidChangeEmitter.fire();
        await this.service.saveTask(this.info.root, task);
        if (hashed) {
            await this.syncStale();
        }
    }

    /** 只把后端重算的过期标记拷到已加载的器件上，不动正在编辑的任务 */
    protected async syncStale(): Promise<void> {
        const info = this.info;
        if (!info) {
            return;
        }
        const fresh = await this.service.load(info.root, this.specRunId).catch(() => undefined);
        for (const f of fresh?.devices ?? []) {
            const d = info.devices.find(x => x.name === f.name);
            if (d?.result && f.result) {
                d.stale = f.stale;
                d.needsFullRerun = f.needsFullRerun;
            }
        }
        this.onDidChangeEmitter.fire();
    }

    /** 新建一个不在 spec 里的器件任务 */
    async addDevice(name: string, template: string): Promise<void> {
        if (!this.info) {
            return;
        }
        const task: PdsTask = { schema: 1, device: name, method: 'parametric', solver: 'gdsfactory', template, params: {}, objectives: [] };
        await this.service.saveTask(this.info.root, task);
        this.selected = name;
        await this.refresh();
    }

    async build(name = this.selected): Promise<void> {
        if (!name || !this.info || this.building.has(name)) {
            return;
        }
        const d = this.info.devices.find(x => x.name === name);
        // 还没建任务：先按缺省任务建
        if (d && !d.task && d.proposed) {
            await this.service.saveTask(this.info.root, d.proposed);
        }
        this.building.add(name);
        this.buildErrors.delete(name);
        this.fullRerunErrors.delete(name);
        this.onDidChangeEmitter.fire();
        const r = await this.service.build(this.info.root, name).catch(e => ({ error: e instanceof Error ? e.message : String(e), result: undefined, needsFullRerun: undefined }));
        this.building.delete(name);
        if (r.error) {
            this.buildErrors.set(name, r.error);
            if (r.needsFullRerun) {
                this.fullRerunErrors.add(name);
            }
        }
        await this.refresh();
    }

    template(name: string | undefined): GfCell | undefined {
        return this.templates.find(t => t.name === name);
    }
}
