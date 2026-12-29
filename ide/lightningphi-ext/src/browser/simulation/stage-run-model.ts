import { nls } from '@theia/core/lib/common/nls';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { Emitter } from '@theia/core/lib/common/event';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { SimRunService } from '../../common/sim-run-protocol';
import { StageView } from '../../common/run-stage';
import { FlowRegistry, FlowStage, InputCheck, RunGate, commandFor, gateOf, inputGapsOf, newRunId, planChain, stageFailureLine, stageKey } from '../../common/flow-stages';
import { RenderedParams, formatParamErrors, renderParams } from '../../common/flow-params';
import { commandWithParams, missingParamsReason, withPath } from './stage-params-form';
import { RegistryLoader } from './registry-loader';
import { StageChain, executeChain } from './stage-chain';
import { SimRunExtensions } from './sim-run-extension';
import { RunStageModel } from './run-stage-model';
import { SimRunsModel } from './sim-runs-model';
import { RequirementsModel } from '../agent/requirements-model';
import { WorkspaceSessions } from '../workspace-sessions';

const POLL_END_MS = 1000;
const RELOAD_DEBOUNCE_MS = 400;
const RECHECK_MS = 500;
const POLL_MS = 1000;
const POLL_WINDOW_MS = 60_000;
const LOG_TAIL_BYTES = 4096;

/** 经 requires 依赖 target（传递）的环节 */
function downstreamOf(stages: readonly FlowStage[], target: string): Set<string> {
    const out = new Set<string>();
    for (let changed = true; changed;) {
        changed = false;
        for (const s of stages) {
            if (!out.has(s.id) && s.requires.some(r => r === target || out.has(r))) {
                out.add(s.id);
                changed = true;
            }
        }
    }
    return out;
}

const sleep = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms));

/**
 * Simulation 视图的逐环节运行（docs/mlir/03-layout.md §11.6）：读环节注册表 scripts/common/flow-stages.json，
 * 点环节的 Run 就按注册表的 command 启动（{run} = out/runs/<运行>），并让 RunStageModel.expect 等它的 stage.json；
 * 「运行到此环节」按依赖顺序依次启动。{run} 只渲染为工作区相对路径，容器内可写由 DSE 的 photonics-tools.sh 保证，这里不换算、不判断 env（local / container / slurm）；不改任何 stage.json。
 */
@injectable()
export class StageRunModel {

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(SimRunService)
    protected readonly service!: SimRunService;

    @inject(SimRunsModel)
    protected readonly runs!: SimRunsModel;

    @inject(SimRunExtensions)
    protected readonly extensions!: SimRunExtensions;

    @inject(RunStageModel)
    protected readonly stages!: RunStageModel;

    @inject(RequirementsModel)
    protected readonly requirements!: RequirementsModel;

    @inject(WorkspaceSessions)
    protected readonly wsSessions!: WorkspaceSessions;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange = this.onDidChangeEmitter.event;

    /** undefined = 仓库里没有注册表（或还没读）；有但读不出来 / 不合格是 { error } */
    get registry(): FlowRegistry | undefined {
        return this.loader.registry;
    }
    /** 每个运行最近一次逐环节接力 */
    protected readonly chains = new Map<string, StageChain>();
    protected loader!: RegistryLoader;
    protected reloadTimer: number | undefined;
    protected pollTimer: number | undefined;
    protected pollUntil = 0;

    @postConstruct()
    protected init(): void {
        this.loader = new RegistryLoader({
            root: () => this.runs.root,
            // sandbox：S 里没有平台的注册表文件，后端给随构建产物带的快照
            bundled: root => this.service.flowRegistryText(root),
            exists: path => this.fileService.exists(FileUri.create(path)),
            read: async path => (await this.fileService.read(FileUri.create(path))).value.toString(),
        }, () => this.onDidChangeEmitter.fire());
        this.runs.onDidChange(() => {
            if (this.runs.root !== this.loader.root) {
                this.reloadRegistry();
            }
        });
        this.fileService.onDidFilesChange(e => {
            if (this.loader.root !== undefined && e.changes.some(c => c.resource.path.base === 'flow-stages.json')) {
                window.clearTimeout(this.reloadTimer);
                this.reloadTimer = window.setTimeout(() => this.reloadRegistry(), RELOAD_DEBOUNCE_MS);
            }
            // 页面打开后才新建的 scripts/ 或 scripts/common/：后端 watcher（inotify）来不及给新目录挂监听，里面的 flow-stages.json 不会有事件，
            // 能收到的只有目录本身的创建。注册表还不存在时看到这类事件就进入轮询窗口兜底
            if (this.loader.root !== undefined && this.registry === undefined && e.changes.some(c => /\/scripts(\/common)?$/.test(c.resource.path.toString()))) {
                this.armPoll();
            }
        });
    }

    /** 注册表里的环节；没有或不合格返回空数组（界面回退到只显示运行目录里的环节，不出 Run） */
    get all(): FlowStage[] {
        return this.registry && 'stages' in this.registry ? this.registry.stages : [];
    }

    get error(): string | undefined {
        return this.registry && 'error' in this.registry ? this.registry.error : undefined;
    }

    /** 环节此刻缺的输入（只读展示；启动时的拦截在 agent 工具层的 preflight） */
    inputGaps(stage: FlowStage, views: ReadonlyMap<string, StageView>): InputCheck | undefined {
        return this.registry && 'stages' in this.registry ? inputGapsOf(stage, views, this.registry) : undefined;
    }

    stage(id: string): FlowStage | undefined {
        return this.all.find(s => s.id === id);
    }

    /** 开启（或顺延）兜底轮询窗口：窗口内每 POLL_MS 静默重读一次，注册表出现就结束；窗口外不读 */
    protected armPoll(): void {
        this.pollUntil = Math.max(this.pollUntil, Date.now() + POLL_WINDOW_MS);
        if (this.pollTimer === undefined) {
            this.pollTimer = window.setTimeout(() => this.pollTick(), RELOAD_DEBOUNCE_MS);
        }
    }

    protected async pollTick(): Promise<void> {
        this.pollTimer = undefined;
        await this.reloadRegistry(true);
        if (this.registry === undefined && Date.now() < this.pollUntil && this.pollTimer === undefined) {
            this.pollTimer = window.setTimeout(() => this.pollTick(), POLL_MS);
        }
    }

    async reloadRegistry(silent = false): Promise<void> {
        await this.loader.reload(silent);
    }

    chainOf(run: string): StageChain | undefined {
        return this.chains.get(run);
    }

    /** 这个运行正在接力 */
    isBusy(run: string): boolean {
        const c = this.chains.get(run);
        return !!c && !c.done;
    }

    /** IDE 是否启动着这个环节的进程（可以 Stop） */
    isLaunched(run: string, stage: string): boolean {
        return !!this.runs.running.get(stageKey(run, stage));
    }

    gate(stage: FlowStage, views: ReadonlyMap<string, StageView>, run: string): RunGate {
        return gateOf(stage, views, this.isBusy(run));
    }

    /**
     * 建一个空运行（out/runs/<id> 在第一个环节写 stage.json 时才出现），返回运行 id；名字不合法返回 undefined。
     * origin：建立方给的运行来源（按哪个条目建的、或哪个运行的复核等），基础侧不解释，交给 SimRunExtension.runCreated
     */
    createRun(name: string, origin?: unknown): string | undefined {
        const id = newRunId(name, new Date());
        if (id) {
            if (origin) {
                this.extensions.runCreated(id, origin);
            }
            this.runs.addDraft(id);
        }
        return id;
    }

    /**
     * params（来自 Run 前的表单，docs/flow-params-schema.md）经 renderParams 校验并渲染；不合格抛异常。
     * 没有 params 返回 undefined：命令就是 commandFor 的原样，没有 params_schema 的环节也走这条
     */
    protected render(stage: FlowStage, run: string, params: Record<string, unknown> | undefined): RenderedParams | undefined {
        if (params === undefined) {
            return undefined;
        }
        if (!stage.paramsSchema) {
            throw new Error(`Stage ${stage.id} takes no parameters.`);
        }
        const r = renderParams(stage.paramsSchema, params, { run, stage: stage.id });
        if ('errors' in r) {
            throw new Error(nls.localize('lightningflow/simulation/paramsRejected', 'Parameters rejected: {0}', formatParamErrors(r.errors.map(withPath))));
        }
        return r;
    }

    /**
     * 启动环节的进程并登记等它的 stage.json，返回进程 key；启动失败（如同一环节已有进程在跑）抛异常。
     * 带 json_file 参数时，config 在确认之后、进程拉起之前写进运行目录（固定路径，与 agent 工具层一致）；进程拉起之前还给扩展一次记录这次启动的机会（beforeStageStart）
     */
    protected async begin(stage: FlowStage, run: string, params?: Record<string, unknown>): Promise<string> {
        const root = this.runs.root;
        if (!root) {
            throw new Error('Not an accel-dse repository.');
        }
        const key = stageKey(run, stage.id);
        const rendered = this.render(stage, run, params);
        if ((rendered?.config || stage.paramsSchema) && this.runs.running.get(key)) {
            throw new Error(`Stage ${stage.id} of ${run} is already running.`);
        }
        await this.extensions.beforeStageStart(stage, run, params);
        if (rendered?.config) {
            await this.fileService.write(FileUri.create(`${root}/${rendered.config.rel}`), rendered.config.text);
        }
        await this.service.start({ root, command: commandWithParams(commandFor(stage, run), rendered), key, log: `${root}/out/runs/.ide-stage-${run}-${stage.id}.log`,
            what: `Stage ${stage.id} of ${run}`, tool: { name: stage.id, run, ...params ? { params } : {} } });
        this.runs.running.set(key, true);
        this.stages.expect(run, stage.id);
        // 这个运行归当前需求会话，LightningAgent 的 Flow 分节据此列出；记不上不影响运行
        void this.recordRun(run).catch(e => console.warn(`could not record run ${run} for the requirements session`, e));
        this.onDidChangeEmitter.fire();
        return key;
    }

    protected async recordRun(run: string): Promise<void> {
        const session = this.requirements.currentSlug ?? (await this.wsSessions.load())?.state.activeSession;
        if (session) {
            await this.wsSessions.recordRun(session, run);
        }
    }

    /** 等进程结束，再读一次 stage.json 定结果（ok 才算成功）；进程异常结束的原因交给 RunStageModel 显示 */
    protected async watch(key: string, run: string, stage: FlowStage): Promise<{ ok: boolean; message?: string }> {
        while (await this.service.isRunning(key).catch(() => false)) {
            await sleep(POLL_END_MS);
        }
        const ended = await this.service.ended(key).catch((): undefined => undefined);
        this.runs.running.set(key, false);
        let failure = ended && ended.status !== 'done' ? ended.message ?? ended.status : undefined;
        if (ended?.status === 'failed') {
            failure = await this.stageOwnFailure(run, stage.id) ?? failure;
        }
        this.stages.settle(run, stage.id, failure, ended?.status === 'stopped');
        const viewNow = async () => {
            await this.stages.reload();
            return this.stages.entries(run).find(e => e.id === stage.id)?.view;
        };
        // 进程刚退出时文件事件和上一次读取可能还没跟上：没 ok 再读一次才下结论
        let view = await viewNow();
        if (view?.state !== 'ready') {
            await sleep(RECHECK_MS);
            view = await viewNow();
        }
        this.onDidChangeEmitter.fire();
        return view?.state === 'ready' ? { ok: true } : { ok: false, message: (view?.state === 'failed' ? view.message : undefined) ?? failure ?? view?.message ?? `Stage ${stage.id} did not finish ok.` };
    }

    /** 环节自己打印在日志最后一行的失败原因（`<环节>: <说明>`，如 pnr 无可用后端的预检提示），原样返回；读不到或不是这种行返回 undefined */
    protected async stageOwnFailure(run: string, stage: string): Promise<string | undefined> {
        const root = this.runs.root;
        if (!root) {
            return undefined;
        }
        try {
            const uri = FileUri.create(`${root}/out/runs/.ide-stage-${run}-${stage}.log`);
            const { size } = await this.fileService.resolve(uri, { resolveMetadata: true });
            const tail = await this.fileService.readFile(uri, { position: Math.max(0, (size ?? 0) - LOG_TAIL_BYTES), length: LOG_TAIL_BYTES });
            return stageFailureLine(tail.value.toString(), stage);
        } catch {
            return undefined;
        }
    }

    /** 点环节的 Run：只启动这一个，启动成功就返回（状态由 stage.json 驱动界面） */
    async run(stage: FlowStage, run: string, params?: Record<string, unknown>): Promise<void> {
        const key = await this.begin(stage, run, params);
        void this.watch(key, run, stage);
    }

    /**
     * Run again：新开一个运行目录 out/runs/<新 id>，把旧运行里这个环节的上游产物拷过去（旧运行一个文件都不动），再在新运行里启动该环节。
     * 不拷：这个环节自己、依赖它的下游环节（结论要由它重新得出）、pnr 的 floorplan 与 work（换工艺 / 换参数后不能从旧 floorplan 续跑）、隐藏文件（IDE 日志）。
     * process.json 不拷：环节开始时 dse 按工作区当前 chips.json 重新写。返回新运行 id。
     */
    async runAgain(stage: FlowStage, run: string, params?: Record<string, unknown>): Promise<string> {
        const root = this.runs.root;
        if (!root) {
            throw new Error('Not an accel-dse repository.');
        }
        if (this.isBusy(run) || this.isLaunched(run, stage.id)) {
            throw new Error(`A stage of ${run} is still running.`);
        }
        this.render(stage, run, params);
        const base = run.replace(/^\d{8}-\d{6}-/, '').replace(/-again$/, '');
        const id = newRunId(`${base}-again`, new Date());
        if (!id) {
            throw new Error(`Cannot name a new run after ${run}.`);
        }
        const skip = new Set<string>([stage.id, 'process.json', ...stage.id === 'pnr' ? ['floorplan', 'work'] : []]);
        for (const s of this.all) {
            if (downstreamOf(this.all, stage.id).has(s.id)) {
                skip.add(s.id);
            }
        }
        const from = FileUri.create(`${root}/out/runs/${run}`);
        const children = (await this.fileService.resolve(from)).children ?? [];
        for (const c of children) {
            const name = c.resource.path.base;
            if (!skip.has(name) && !name.startsWith('.')) {
                await this.fileService.copy(c.resource, FileUri.create(`${root}/out/runs/${id}/${name}`), { overwrite: false });
            }
        }
        this.runs.addDraft(id);
        await this.stages.reload();
        await this.run(stage, id, params);
        return id;
    }

    /** 当前运行里该环节的判定表（环节 id → 视图） */
    viewsOf(run: string): Map<string, StageView> {
        return new Map(this.stages.entries(run).map(e => [e.id, e.view]));
    }

    /**
     * 「运行到此环节」：目标的传递依赖里还没 ok 的环节按依赖顺序依次启动，每个都等到结束；
     * 某个环节没 ok（失败、停止、没产出）就停在它那里，不重试，不继续后面的。
     * params 只给目标环节（表单填的）；前置环节不带 params，有必填参数的前置环节在开跑前就拒绝，不先跑后面的。
     * prior：前置环节的 params（运行有参照来源时由扩展给出），和目标的一样先校验，不合格在开跑前就拒绝
     */
    async runTo(target: FlowStage, run: string, params?: Record<string, unknown>, prior?: ReadonlyMap<string, Record<string, unknown>>): Promise<StageChain> {
        const { plan, running } = planChain(this.all, target.id, this.viewsOf(run));
        if (running || this.isBusy(run)) {
            throw new Error(`A stage of ${run} is already running.`);
        }
        this.render(target, run, params);
        for (const [id, p] of prior ?? []) {
            this.render(this.stage(id)!, run, p);
        }
        for (const id of plan.filter(x => x === target.id ? params === undefined : !prior?.has(x))) {
            const why = missingParamsReason(id, this.stage(id)!.paramsSchema, run);
            if (why) {
                throw new Error(why);
            }
        }
        const chain: StageChain = { target: target.id, plan, done: false };
        this.chains.set(run, chain);
        this.onDidChangeEmitter.fire();
        return executeChain(chain, async id => {
            const stage = this.stage(id)!;
            return this.watch(await this.begin(stage, run, id === target.id ? params : prior?.get(id)), run, stage);
        }, () => this.onDidChangeEmitter.fire());
    }

    /** Stop：结束这个环节的进程；它属于接力时接力一并取消 */
    async stop(run: string, stage: string): Promise<void> {
        const chain = this.chains.get(run);
        const wasCancelled = chain?.cancelled;
        if (chain && !chain.done) {
            chain.cancelled = true;
        }
        try {
            await this.service.stop(stageKey(run, stage));
        } catch (e) {
            // 进程没被停下来（sandbox：工具服务没有取消接口）：接力也别当成已取消
            if (chain) {
                chain.cancelled = wasCancelled;
            }
            throw e;
        }
    }
}
