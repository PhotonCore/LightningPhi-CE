import { inject, injectable } from '@theia/core/shared/inversify';
import { ApplicationShell } from '@theia/core/lib/browser';
import { Emitter } from '@theia/core/lib/common/event';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { nls } from '@theia/core/lib/common/nls';
import { EXAMPLES, ExampleDef, ExampleId, VERIFY_STAGES, amplifierSummary, chainParams, pdsTaskOf, sequencerSummary, stageFile } from '../../common/examples';
import { FlowStage } from '../../common/flow-stages';
import { StageRunModel } from '../simulation/stage-run-model';
import { SimRunsModel } from '../simulation/sim-runs-model';
import { SimRunTabs } from '../simulation/sim-run-widget';
import { SchematicManager } from '../schematic/schematic-manager';
import { LayoutManager } from '../layout/layout-manager';
import { siblingLayerPropsPath } from '../../common/layout-protocol';
import { WaveformManager } from '../waveform/waveform-manager';
import { surferAvailable } from '../waveform/surfer-status';
import { ViewRegistry } from '../view-registration';

export type ExamplePhase = 'idle' | 'running' | 'ok' | 'failed';

/** 一个示例此刻的状态（卡片据此画） */
export interface ExampleState {
    phase: ExamplePhase;
    /** 正在跑的环节 / 动作的说明 */
    step?: string;
    run?: string;
    /** 失败原因（后端给的原文，缺什么依赖也在里面） */
    error?: string;
    /** 成功后显示的结果摘要 */
    summary?: string;
    /** 摘要的判定是否通过（undefined：没有判定） */
    pass?: boolean;
    /** 波形文件（绝对路径），有才给 Open waveform 按钮 */
    waveform?: string;
    /** 光学示例的后续验证与仿真 */
    verify?: { phase: ExamplePhase; stages: Array<{ id: string; status: 'pending' | 'running' | 'ok' | 'failed' }>; error?: string };
}

const WAIT_ROOT_MS = 15_000;
const sleep = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms));

/**
 * Home 三个最小示例的运行与展示：沿用 StageRunModel（环节注册表、本机直跑、out/runs/<run>/），
 * 成功后在 Schematic / Layout 视图打开产物，光学示例的验证与仿真按注册表的输入声明把前一环节的产物接给后一环节。
 */
@injectable()
export class ExamplesModel {

    @inject(StageRunModel)
    protected readonly runner!: StageRunModel;

    @inject(SimRunsModel)
    protected readonly runs!: SimRunsModel;

    @inject(SimRunTabs)
    protected readonly simTabs!: SimRunTabs;

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(ApplicationShell)
    protected readonly shell!: ApplicationShell;

    @inject(ViewRegistry)
    protected readonly views!: ViewRegistry;

    @inject(SchematicManager)
    protected readonly schematics!: SchematicManager;

    @inject(LayoutManager)
    protected readonly layouts!: LayoutManager;

    @inject(WaveformManager)
    protected readonly waveforms!: WaveformManager;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange = this.onDidChangeEmitter.event;

    protected readonly states = new Map<ExampleId, ExampleState>();

    state(id: ExampleId): ExampleState {
        return this.states.get(id) ?? { phase: 'idle' };
    }

    protected set(id: ExampleId, state: ExampleState): void {
        this.states.set(id, state);
        this.onDidChangeEmitter.fire();
    }

    protected patch(id: ExampleId, patch: Partial<ExampleState>): void {
        this.set(id, { ...this.state(id), ...patch });
    }

    /** Surfer 的 web 版装了没有（没装时 Open waveform 灰掉并提示 npm run plugins） */
    surferInstalled(): Promise<boolean> {
        return surferAvailable();
    }

    /** 工作区根与环节注册表都就绪；缺什么抛出明确原因 */
    protected async prepare(): Promise<void> {
        this.runs.ensureLoaded();
        const until = Date.now() + WAIT_ROOT_MS;
        while (!this.runs.root && Date.now() < until) {
            await sleep(100);
        }
        if (!this.runs.root) {
            throw new Error(nls.localize('lightningflow/home/examples/noRoot', 'No design workspace is open. Open the core folder (the one containing scripts/common/flow-stages.json) first.'));
        }
        if (!this.runner.all.length) {
            // reloadRegistry 返回时已是最新一次读取的结果（根现取、并发读取等最新那次），不用固定等待
            await this.runner.reloadRegistry();
        }
        if (this.runner.registry === undefined) {
            throw new Error(nls.localize('lightningflow/home/examples/noRegistry', 'No flow-stage registry was found in the workspace (scripts/common/flow-stages.json). Open the core folder first.'));
        }
        if (this.runner.error) {
            throw new Error(nls.localize('lightningflow/home/examples/badRegistry', 'The flow-stage registry cannot be used: {0}', this.runner.error));
        }
    }

    protected stageOf(id: string): FlowStage {
        const stage = this.runner.stage(id);
        if (!stage) {
            throw new Error(nls.localize('lightningflow/home/examples/noStage', 'Stage "{0}" is not registered in this workspace (scripts/common/flow-stages.json).', id));
        }
        return stage;
    }

    /** 跑一个环节并等它结束；没 ok 抛出原因 */
    protected async runStage(stage: FlowStage, run: string, params: Record<string, unknown>): Promise<void> {
        const chain = await this.runner.runTo(stage, run, params);
        if (chain.failed) {
            throw new Error(chain.failed.message);
        }
    }

    protected abs(run: string, stage: string, file: string): string {
        return `${this.runs.root}/out/runs/${run}/${stageFile(stage, file)}`;
    }

    protected async readJson(path: string): Promise<unknown> {
        try {
            return JSON.parse((await this.fileService.read(FileUri.create(path))).value.toString());
        } catch {
            return undefined;
        }
    }

    protected async exists(path: string): Promise<boolean> {
        return this.fileService.exists(FileUri.create(path)).catch(() => false);
    }

    /** 点 Generate：运行示例环节到新的 run，成功后在对应视图打开产物 */
    async generate(id: ExampleId): Promise<void> {
        if (this.state(id).phase === 'running') {
            return;
        }
        const def = EXAMPLES[id];
        this.set(id, { phase: 'running', step: nls.localize('lightningflow/home/examples/preparing', 'Preparing…') });
        try {
            await this.prepare();
            const stage = this.stageOf(def.stage);
            const run = this.runner.createRun(def.runName);
            if (!run) {
                throw new Error('Cannot create a run id.');
            }
            this.patch(id, { run, step: nls.localize('lightningflow/home/examples/runningStage', 'Running stage {0}…', def.stage) });
            await this.runStage(stage, run, def.params);
            const file = this.abs(run, def.stage, def.open);
            if (!await this.exists(file)) {
                throw new Error(nls.localize('lightningflow/home/examples/noOutput', 'Stage {0} finished but {1} was not produced.', def.stage, file));
            }
            const summary = await this.summarize(def, run);
            const waveform = def.waveform && await this.exists(this.abs(run, def.stage, def.waveform)) ? this.abs(run, def.stage, def.waveform) : undefined;
            this.set(id, { phase: 'ok', run, summary: summary?.line, pass: summary?.pass, waveform });
            await this.seedPds(def).catch(() => undefined);
            await this.openArtifact(def, file);
        } catch (e) {
            this.patch(id, { phase: 'failed', step: undefined, error: e instanceof Error ? e.message : String(e) });
        }
    }

    protected async summarize(def: ExampleDef, run: string): Promise<{ line: string; pass?: boolean } | undefined> {
        if (!def.report) {
            return undefined;
        }
        const report = await this.readJson(this.abs(run, def.stage, def.report));
        if (def.id === 'digital') {
            const s = sequencerSummary(report);
            return s && { line: s.line, pass: s.constraintsMet };
        }
        const s = amplifierSummary(report);
        return s && { line: s.line, pass: s.verdict === 'pass' ? true : s.verdict === 'fail' ? false : undefined };
    }

    /**
     * 示例带 PDS 器件时，在工作区留一个同参数的器件任务，LightningPDS 视图里就能看到这个器件并重新生成版图；
     * 已有同名任务（用户改过的）不覆盖。写不进去不影响示例本身。
     */
    protected async seedPds(def: ExampleDef): Promise<void> {
        const task = pdsTaskOf(def);
        const root = this.runs.root;
        if (!task || !root) {
            return;
        }
        const uri = FileUri.create(`${root}/pic/devices/${def.pds!.device}/task.json`);
        if (await this.fileService.exists(uri)) {
            return;
        }
        await this.fileService.write(uri, JSON.stringify(task, undefined, 2) + '\n');
    }

    protected async openArtifact(def: ExampleDef, file: string): Promise<void> {
        await this.shell.revealWidget(this.views.viewOfScope(def.view));
        if (def.view === 'layout') {
            // 旁边有同名 .lyp（example_ring 写的）就带上：没有它查看器按层号自动配色、斜线填充，FloorPlan 外框会盖住整个画面
            const lyp = siblingLayerPropsPath(file);
            await this.layouts.open({ file, layerProps: await this.exists(lyp) ? lyp : undefined });
        } else {
            await this.schematics.open({ file });
        }
    }

    /** 光学示例的 Verify and simulate：siepic_drc → siepic_verify → siepic_netlist → siepic_sim，前一环节的产物按注册表的输入声明接给后一环节 */
    async verify(): Promise<void> {
        const base = this.state('optical');
        if (base.phase !== 'ok' || !base.run || base.verify?.phase === 'running') {
            return;
        }
        const run = base.run;
        const stages: Array<{ id: string; status: 'pending' | 'running' | 'ok' | 'failed' }> = VERIFY_STAGES.map(id => ({ id, status: 'pending' }));
        const update = (phase: ExamplePhase, error?: string) => this.patch('optical', { verify: { phase, stages: stages.map(s => ({ ...s })), error } });
        update('running');
        try {
            await this.prepare();
            const produced: FlowStage[] = [this.stageOf(EXAMPLES.optical.stage)];
            for (const entry of stages) {
                const stage = this.stageOf(entry.id);
                const { params, missing } = chainParams(stage, produced);
                if (missing.length) {
                    throw new Error(nls.localize('lightningflow/home/examples/missingInput', 'Stage {0} has no input for: {1}', stage.id, missing.join(', ')));
                }
                entry.status = 'running';
                update('running');
                try {
                    await this.runStage(stage, run, params);
                } catch (e) {
                    entry.status = 'failed';
                    throw new Error(`${stage.id}: ${e instanceof Error ? e.message : String(e)}`);
                }
                entry.status = 'ok';
                produced.push(stage);
                update('running');
            }
            update('ok');
            await this.showInSimulation(run);
        } catch (e) {
            update('failed', e instanceof Error ? e.message : String(e));
        }
    }

    /** 在 Simulation 视图显示这个运行的结果 */
    async showInSimulation(run: string): Promise<void> {
        await this.shell.revealWidget(this.views.viewOfScope('simulation'));
        this.runs.select(run);
        await this.simTabs.show();
    }

    async openWaveform(id: ExampleId): Promise<void> {
        const file = this.state(id).waveform;
        if (file && await this.surferInstalled()) {
            await this.shell.revealWidget(this.views.viewOfScope('simulation'));
            await this.waveforms.open(FileUri.create(file));
        }
    }

    /** 重新打开示例的产物（卡片上的 Open 链接） */
    async reopen(id: ExampleId): Promise<void> {
        const s = this.state(id);
        if (s.run) {
            const def = EXAMPLES[id];
            await this.openArtifact(def, this.abs(s.run, def.stage, def.open));
        }
    }
}
