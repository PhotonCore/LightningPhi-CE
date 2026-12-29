import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import { Emitter } from '@theia/core/lib/common/event';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { backendFsPath } from '../backend-fs-path';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import URI from '@theia/core/lib/common/uri';
import { ArchitectService } from '../../common/architect-protocol';
import { ModelCompare, SIM_COMMAND_DEFAULT, SIM_COMMAND_PREF, SimRun, SimRunService, SpiceTestbench, spiceKey } from '../../common/sim-run-protocol';
import { PDK_ROOT_DEFAULT, PDK_ROOT_PREF } from '../../common/chips';
import { RunArtifactModel } from './run-artifact-model';
import { RunStageModel } from './run-stage-model';
import { RowStatus, rowStatus } from './run-row-status';

/** 运行中 / 等算力机时的刷新间隔；其余时候慢一些（发现外面起的新运行） */
const FAST_MS = 3000;
const SLOW_MS = 15000;

/**
 * Simulation 视图的运行：列 out/runs/ 下的整网仿真（sim / rtl 环节）和模拟电路的 ngspice 运行（spice 环节），
 * 选中哪一个，从 IDE 启动 / 停止 flow.py 或 ngspice。
 * 视图第一次显示时开始读，之后定时刷新（有运行在跑时快一些）。
 */
@injectable()
export class SimRunsModel {

    @inject(SimRunService)
    protected readonly service!: SimRunService;

    /** 只在商业绑定里有：认出 DSE 仓库并列出设计点；没有时（公开版）运行目录取第一个工作区根，没有可仿真的设计点 */
    @inject(ArchitectService) @optional()
    protected readonly architect?: ArchitectService;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    @inject(PreferenceService)
    protected readonly preferences!: PreferenceService;

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(RunStageModel)
    readonly stages!: RunStageModel;

    @inject(RunArtifactModel)
    readonly artifacts!: RunArtifactModel;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange = this.onDidChangeEmitter.event;

    root: string | undefined;
    runs: SimRun[] = [];
    loaded = false;
    error: string | undefined;
    selectedId: string | undefined;
    /** IDE 启动过的设计点（相对路径）或 SPICE testbench（spiceKey）→ 还在跑 */
    running = new Map<string, boolean>();
    /** IDE 启动的那一次的日志文件 */
    launchLogs = new Map<string, string>();
    /** 从 + 建的空运行（out/runs/<id> 在第一个环节写出 stage.json 时才出现）；只在本次会话里记着 */
    protected drafts: string[] = [];
    protected started = false;
    protected timer: number | undefined;

    @postConstruct()
    protected init(): void {
        this.workspace.onWorkspaceChanged(() => this.started && this.refresh());
        this.stages.onDidChange(() => {
            if (this.started) {
                // 环节状态变了（比如 running → ok），manifest 多半刚写出来
                this.artifacts.reload();
                this.onDidChangeEmitter.fire();
            }
        });
        this.artifacts.onDidChange(() => this.started && this.onDidChangeEmitter.fire());
    }

    get selected(): SimRun | undefined {
        return this.runs.find(r => r.id === this.selectedId);
    }

    /**
     * 后端不认识的运行：out/runs 下有环节 stage.json、但不含 sim / rtl / spice 环节（后端 listRuns 只收这三种）的运行目录，最近活动的在前。
     * 选中后 Run 标签页只显示环节表
     */
    get otherRuns(): string[] {
        const known = new Set(this.runs.map(r => r.id));
        const fromDisk = this.stages.runIds();
        return [...this.drafts.filter(id => !fromDisk.includes(id) && !known.has(id)), ...fromDisk.filter(id => !known.has(id))];
    }

    /** 建一个空运行并选中，Run 标签页里逐环节起它的环节 */
    addDraft(id: string): void {
        this.drafts.unshift(id);
        this.select(id);
    }

    /** 尚无目录的空运行（只在本次会话里记着，第一个环节写出 stage.json 前刷新页面会丢） */
    isUnsavedDraft(id: string): boolean {
        return this.drafts.includes(id) && !this.stages.runIds().includes(id) && !this.runs.some(r => r.id === id);
    }

    /** 选中了后端列表之外的运行（其他运行或结果目录）：Run 标签页只显示环节表与 Results */
    get selectedOther(): string | undefined {
        const id = this.selectedId;
        return id !== undefined && !this.selected && (this.otherRuns.includes(id) || this.artifacts.isResultDir(id)) ? id : undefined;
    }

    /** 运行的显示状态：后端 FlowStatus 叠加环节 stage.json 的过期 / 失败判定 */
    rowStatus(run: SimRun): RowStatus {
        return rowStatus(run.status, this.stages.runSummary(run.id));
    }

    /** 不在 out/runs/<run>/ 下的结果目录（有 manifest.json 的 pic/devices/<dev>/result、out/link 等），id 是相对仓库根的路径 */
    get resultDirs(): string[] {
        return this.artifacts.resultDirs.map(d => d.id);
    }

    /** 运行 id（或结果目录 id）对应的目录 */
    runDir(id: string): string | undefined {
        return this.root && (this.artifacts.isResultDir(id) ? `${this.root}/${id}` : `${this.root}/out/runs/${id}`);
    }

    ensureLoaded(): void {
        if (!this.started) {
            this.started = true;
            this.refresh();
        }
    }

    select(id: string | undefined): void {
        if (id !== this.selectedId) {
            this.selectedId = id;
            this.stages.pin(id && this.artifacts.isResultDir(id) ? undefined : id);
            this.artifacts.pin(id);
            this.onDidChangeEmitter.fire();
        }
    }

    async refresh(): Promise<void> {
        window.clearTimeout(this.timer);
        try {
            const roots = (await this.workspace.roots).map(r => backendFsPath(r.resource));
            this.root = this.architect ? (await this.architect.load(roots))?.root : roots[0];
            this.runs = this.root ? await this.service.listRuns(this.root) : [];
            this.stages.setRoot(this.root);
            this.artifacts.setRoot(this.root);
            for (const key of [...this.running.keys()]) {
                this.running.set(key, await this.service.isRunning(key));
            }
            this.error = undefined;
        } catch (e) {
            this.error = e instanceof Error ? e.message : String(e);
        }
        this.loaded = true;
        if (this.selectedId && !this.runs.some(r => r.id === this.selectedId) && !this.stages.has(this.selectedId) && !this.artifacts.isResultDir(this.selectedId)
            && !this.drafts.includes(this.selectedId)) {
            this.selectedId = undefined;
        }
        this.onDidChangeEmitter.fire();
        const busy = this.runs.some(r => r.status === 'running' || r.status === 'pending') || [...this.running.values()].some(Boolean);
        this.timer = window.setTimeout(() => this.refresh(), busy ? FAST_MS : SLOW_MS);
    }

    /** 启动：design 是设计点的相对路径，stages 是 flow 的环节（sim、rtl） */
    async start(design: string, stages: string[]): Promise<void> {
        if (!this.root) {
            throw new Error('Not an accel-dse repository.');
        }
        const template = this.preferences.get<string>(SIM_COMMAND_PREF, SIM_COMMAND_DEFAULT) || SIM_COMMAND_DEFAULT;
        const vars: Record<string, string> = { root: this.root, design, stages: stages.join(',') };
        const command = template.replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? m);
        const name = design.split('/').pop()!.replace(/\.json$/, '');
        const log = `${this.root}/out/runs/.ide-sim-${name}.log`;
        await this.service.start({ root: this.root, command, key: design, log });
        this.running.set(design, true);
        this.launchLogs.set(design, log);
        this.onDidChangeEmitter.fire();
        await this.refresh();
    }

    /** 行为模型初稿换进测试平台，和晶体管级比（ P2）；完了刷新，运行标签页显示结果 */
    async compareModel(runId: string): Promise<ModelCompare> {
        if (!this.root) {
            throw new Error('Not an accel-dse repository.');
        }
        const pdkRoot = this.preferences.get<string>(PDK_ROOT_PREF, PDK_ROOT_DEFAULT) || PDK_ROOT_DEFAULT;
        const res = await this.service.compareModel(this.root, runId, pdkRoot);
        await this.refresh();
        return res;
    }

    /** 在模拟工具容器里跑一个 testbench（rel 相对仓库根），新运行选中 */
    async startSpice(rel: string): Promise<void> {
        if (!this.root) {
            throw new Error('Not an accel-dse repository.');
        }
        const pdkRoot = this.preferences.get<string>(PDK_ROOT_PREF, PDK_ROOT_DEFAULT) || PDK_ROOT_DEFAULT;
        const id = await this.service.startSpice(this.root, rel, pdkRoot);
        this.running.set(spiceKey(rel), true);
        this.selectedId = id;
        await this.refresh();
    }

    async testbenches(): Promise<SpiceTestbench[]> {
        return this.root ? this.service.testbenches(this.root) : [];
    }

    /** 运行对应的进程 key：整网仿真按设计点，SPICE 按 testbench */
    runKey(run: SimRun | undefined): string | undefined {
        return run?.kind === 'spice' ? run.spice && spiceKey(run.spice.testbench) : run?.design;
    }

    async stop(key: string): Promise<boolean> {
        const ok = await this.service.stop(key);
        await this.refresh();
        return ok;
    }

    /** 这次运行是不是 IDE 启动、还在跑的 */
    isLaunched(run: SimRun | undefined): boolean {
        const key = this.runKey(run);
        return !!key && !!this.running.get(key);
    }

    readText(file: string, offset?: number): Promise<{ text: string; size: number }> {
        return this.service.readText(file, offset);
    }

    relative(abs: string): string {
        return this.root && abs.startsWith(`${this.root}/`) ? abs.slice(this.root.length + 1) : abs;
    }

    /**
     * 不在 arch/<arch>/designs/ 下的设计点（DSE 选定的 out/runs/<id>/dse/selected.json、运行目录里的拷贝）：读文件拿 arch / variant / workload，
     * 让启动对话框能选它（：此前「Simulate selected」传进来的点不在列表里，悄悄换成了列表里第一个）
     */
    async designEntry(rel: string): Promise<{ rel: string; name: string; workload: string; arch: string; variant: string } | undefined> {
        if (!this.root) {
            return undefined;
        }
        try {
            const d = JSON.parse((await this.fileService.read(new URI(FileUri.create(`${this.root}/${rel}`).toString()))).value) as { arch?: string; variant?: string; workload?: string };
            const run = /out\/runs\/([^/]+)\//.exec(rel)?.[1];
            return { rel, name: run ? `${run} · ${rel.split('/').pop()!.replace(/\.json$/, '')}` : rel.split('/').pop()!.replace(/\.json$/, ''),
                workload: d.workload ?? '?', arch: d.arch ?? '?', variant: d.variant ?? '?' };
        } catch {
            return undefined;
        }
    }

    /** 可以仿真的设计点（arch/<arch>/designs/**，相对路径） */
    async designs(): Promise<Array<{ rel: string; name: string; workload: string; arch: string; variant: string }>> {
        const roots = (await this.workspace.roots).map(r => backendFsPath(r.resource));
        const info = await this.architect?.load(roots);
        return (info?.designs ?? []).map(d => ({ rel: this.relative(d.file), name: d.name, workload: d.workload ?? '?', arch: d.arch, variant: d.variant }));
    }
}
