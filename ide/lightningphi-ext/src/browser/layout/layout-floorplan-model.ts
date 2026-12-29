import { nls } from '@theia/core/lib/common/nls';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { Emitter } from '@theia/core/lib/common/event';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { SimRunService } from '../../common/sim-run-protocol';
import { FlowStage, commandFor, stageFailureLine, stageKey } from '../../common/flow-stages';
import { formatParamErrors, renderParams } from '../../common/flow-params';
import { FLOORPLAN_FILE, FLOORPLAN_STAGE_FILE, PNR_STAGE_FILE, PnrConclusion, PnrFloorplanDoc, conclusionOf, floorplanCommand, parseFloorplan } from '../../common/pnr-floorplan';
import { StageRunModel } from '../simulation/stage-run-model';
import { RunStageModel } from '../simulation/run-stage-model';
import { SimRunsModel } from '../simulation/sim-runs-model';
import { commandWithParams, withPath } from '../simulation/stage-params-form';
import { StageParamsDialog } from '../simulation/stage-params-dialog';

const POLL_MS = 1000;
const sleep = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms));

/** 一个运行的 floorplan 读数 */
export interface FloorplanView {
    doc?: PnrFloorplanDoc;
    /** floorplan.json 读不出来 / 不合格的原因 */
    error?: string;
    pnr: PnrConclusion;
    /** 6_final.gds 的绝对路径（完整 pnr 跑过才有） */
    gds?: string;
}

/**
 * Layout 视图旁的 Floorplan 面板的数据（设计稿 §5.3 电子部分）：参数表单就是 `pnr` 环节注册表的那份 params_schema（StageParamsDialog，不另存一份），
 * “Run floorplan” 在 pnr 的命令后面接 `--until floorplan`，“Continue to place → GDS” 走环节的普通 Run（参数不变时后台从这个 floorplan 续跑）。
 * 数值只读 floorplan.json；pnr 结论是否过期按 pnr/stage.json 记的 floorplan_digest 判定。
 */
@injectable()
export class LayoutFloorplanModel {

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(SimRunService)
    protected readonly service!: SimRunService;

    @inject(SimRunsModel)
    protected readonly runs!: SimRunsModel;

    @inject(RunStageModel)
    protected readonly stages!: RunStageModel;

    @inject(StageRunModel)
    protected readonly stageRuns!: StageRunModel;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange = this.onDidChangeEmitter.event;

    selected: string | undefined;
    /** 这个会话里每个运行最近一次 Run floorplan 的完整参数（floorplan.json 只记几何相关项；Continue 要用完整的，参数不变后台才从 floorplan 续跑） */
    protected readonly lastParams = new Map<string, Record<string, unknown>>();
    view: FloorplanView | undefined;
    busy = false;
    error: string | undefined;

    @postConstruct()
    protected init(): void {
        // 完整 pnr（Continue to place → GDS，或 Simulation 里的 Run）结束后 stage.json 变了：重读，结论状态与 Open in Layout 才跟得上
        this.stages.onDidChange(() => {
            if (this.selected && !this.busy) {
                void this.reload();
            }
        });
    }

    /** 注册表里带参数表单的 pnr 环节；没有（Pro 之外的发布、旧注册表）= 面板不出现 */
    get pnr(): FlowStage | undefined {
        const s = this.stageRuns.all.find(x => x.id === 'pnr');
        return s?.paramsSchema ? s : undefined;
    }

    get runIds(): string[] {
        return this.stages.runIds();
    }

    protected get root(): string | undefined {
        return this.runs.root;
    }

    protected abs(run: string, rel: string): string {
        return `${this.root}/out/runs/${run}/${rel}`;
    }

    async select(run: string | undefined): Promise<void> {
        this.selected = run;
        this.error = undefined;
        await this.reload();
    }

    async reload(): Promise<void> {
        const run = this.selected;
        if (!run || !this.root) {
            this.view = undefined;
        } else {
            const text = async (rel: string) => this.fileService.read(FileUri.create(this.abs(run, rel))).then(r => r.value.toString(), (): undefined => undefined);
            const fp = await text(FLOORPLAN_FILE);
            const parsed = fp === undefined ? {} : parseFloorplan(fp);
            const gdsUri = FileUri.create(this.abs(run, 'pnr/6_final.gds'));
            this.view = {
                doc: parsed.doc, error: parsed.error, pnr: conclusionOf(parsed.doc, await text(PNR_STAGE_FILE)),
                gds: await this.fileService.exists(gdsUri).catch(() => false) ? this.abs(run, 'pnr/6_final.gds') : undefined,
            };
        }
        this.onDidChangeEmitter.fire();
    }

    /** 点 Run floorplan：弹 pnr 的参数表单（预填上次 floorplan 用的参数），确认后只跑到 floorplan */
    async runFloorplan(): Promise<void> {
        const stage = this.pnr, run = this.selected, root = this.root;
        if (!stage || !run || !root || this.busy) {
            return;
        }
        const prior = this.lastParams.get(run) ?? this.view?.doc?.params;
        const params = await new StageParamsDialog(stage, run, nls.localize('lightningflow/layout/runFloorplan', 'Run floorplan'),
            nls.localize('lightningflow/layout/floorplanParams', 'Floorplan: {0}', stage.id),
            prior ? { from: nls.localize('lightningflow/layout/lastFloorplan', 'the last floorplan of this run'), params: prior } : undefined).open();
        if (!params) {
            return;
        }
        const rendered = renderParams(stage.paramsSchema!, params, { run, stage: stage.id });
        if ('errors' in rendered) {
            this.error = nls.localize('lightningflow/simulation/paramsRejected', 'Parameters rejected: {0}', formatParamErrors(rendered.errors.map(withPath)));
            this.onDidChangeEmitter.fire();
            return;
        }
        this.lastParams.set(run, params);
        const key = stageKey(run, 'floorplan');
        this.busy = true;
        this.error = undefined;
        this.onDidChangeEmitter.fire();
        try {
            if (rendered.config) {
                await this.fileService.write(FileUri.create(`${root}/${rendered.config.rel}`), rendered.config.text);
            }
            await this.service.start({
                root, command: floorplanCommand(commandWithParams(commandFor(stage, run), rendered)), key, log: `${root}/out/runs/.ide-stage-${run}-floorplan.log`,
                what: `Floorplan of ${run}`, tool: { name: stage.id, run, params },
            });
            while (await this.service.isRunning(key).catch(() => false)) {
                await sleep(POLL_MS);
            }
            const ended = await this.service.ended(key).catch((): undefined => undefined);
            await this.reload();
            if (ended && ended.status !== 'done') {
                this.error = (await this.logFailure(run)) ?? ended.message ?? ended.status;
            }
        } catch (e) {
            this.error = e instanceof Error ? e.message : String(e);
        } finally {
            this.busy = false;
            this.onDidChangeEmitter.fire();
        }
    }

    /** 这次启动的日志最后一行 `pnr: <说明>`（如旁路后端不支持 --until：预检拒绝，不写 stage.json），其次环节写在 floorplan/stage.json 的 error */
    protected async logFailure(run: string): Promise<string | undefined> {
        try {
            const log = (await this.fileService.read(FileUri.create(`${this.root}/out/runs/.ide-stage-${run}-floorplan.log`))).value.toString();
            const own = stageFailureLine(log, 'pnr');
            if (own) {
                return own;
            }
        } catch {
            // 没有日志：看 stage.json
        }
        try {
            const st = JSON.parse((await this.fileService.read(FileUri.create(this.abs(run, FLOORPLAN_STAGE_FILE)))).value.toString()) as { status?: string; error?: string };
            return st.status === 'failed' ? st.error : undefined;
        } catch {
            return undefined;
        }
    }

    /** Continue to place → GDS：pnr 的普通 Run，参数取这个 floorplan 的（不变就从它续跑） */
    async continueToGds(): Promise<void> {
        const stage = this.pnr, run = this.selected, doc = this.view?.doc;
        if (!stage || !run || !doc) {
            return;
        }
        try {
            await this.stageRuns.run(stage, run, this.lastParams.get(run) ?? doc.params);
        } catch (e) {
            this.error = e instanceof Error ? e.message : String(e);
            this.onDidChangeEmitter.fire();
        }
    }
}
