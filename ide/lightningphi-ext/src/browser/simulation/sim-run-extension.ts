import * as React from 'react';
import { inject, injectable, named } from '@theia/core/shared/inversify';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { FlowStage } from '../../common/flow-stages';
import { StageRead, StageView } from '../../common/run-stage';
import { PrefillResult } from './stage-prefill';

/**
 * Simulation 运行页的扩展点。基础侧只有 SiEPIC 四个环节、参数化设计、序列发生器和放大器的 Run 页（参数表、运行、结果、产物、日志）；
 * 判分、器件求解结果、条目库、转到别的视图去填参数等随商业绑定带来的部分由实现了本接口的贡献补进来，基础侧不 import 它们。
 *
 * 绑定：`bind(SimRunExtension).toService(X)` 或 `toConstantValue`（贡献点本身在基础装配模块里 bindContributionProvider）。
 * 没有任何贡献时所有钩子都是空操作，Simulation 视图照常装配运行。
 * 钩子都是可选的；多个贡献时：渲染类钩子的结果依次排列，异步判定类钩子取第一个给出结果的。
 */
export const SimRunExtension = Symbol('SimRunExtension');
export interface SimRunExtension {
    /** 贡献自己的状态变了（需要重画运行页） */
    readonly onDidChange?: Event<void>;

    /** 不在 out/runs/<run>/ 下、但有 manifest.json 的结果目录（相对仓库根），列在 Runs 的 Result folders 里 */
    resultDirs?(): readonly string[];

    // ---- Run 页渲染 ----
    /** 环节表“状态”列里、状态徽标后面追加的内容（环节的结论、来源说明等） */
    stageStatus?(stage: string, read: StageRead | undefined): React.ReactNode;
    /** 环节表下面整宽的内容（表放不下的结果） */
    stageTableFooter?(run: string, entries: ReadonlyArray<{ id: string; read?: StageRead; view: StageView }>): React.ReactNode;
    /** “Stages”小标题右边的按钮 */
    stagesToolbar?(run: string, stages: readonly FlowStage[]): React.ReactNode;
    /** “其它运行”（环节里没有 sim / rtl / spice 的运行）页上、结果区之前的面板 */
    runPanels?(run: string): React.ReactNode;
    /** 运行页选中了一个“其它运行”（贡献据此预加载自己的数据） */
    otherRunSelected?(run: string): void;

    // ---- 启动环节 ----
    /** 点环节的 Run / Run to here 之前：返回 true 表示贡献已经接手（不再弹参数表单、不启动） */
    beforeLaunch?(stage: FlowStage, run: string, to: boolean): Promise<boolean>;
    /** 参数表单的预填；没有意见返回 undefined（交给下一个贡献，都没有就用基础侧的缺省） */
    prefill?(stage: FlowStage, run: string, entries: ReadonlyArray<{ id: string; read?: StageRead }>): Promise<PrefillResult | undefined>;
    /**
     * Run to here 的前置环节参数：返回 undefined 表示没有意见；
     * 有意见时逐个前置环节给参数，照抄不了的抛异常（整体拒绝，不悄悄用缺省参数跑出一个不一样的运行）
     */
    priorParams?(target: FlowStage, run: string, prior: readonly FlowStage[]): Promise<Map<string, Record<string, unknown>> | undefined>;

    // ---- 运行的建立与环节的启动 ----
    /** 新建了一个空运行（origin 是建立方给的来源，基础侧不解释） */
    runCreated?(run: string, origin: unknown): void;
    /** 环节进程拉起之前（运行目录可写之后）：贡献可以记下这次启动的参数、来源等 */
    beforeStageStart?(stage: FlowStage, run: string, params: Record<string, unknown> | undefined): Promise<void>;

    // ---- Run Simulation 对话框与 RTL 分节 ----
    /** 工作区是带 DSE 的完整版：提供整网仿真（Network，第 1–5 层）与 test/RTL/ 下的 RTL 测试。公开版没有任何贡献，恒为 false */
    dseSimulation?(): boolean;
    /** Stage run 可选的参照来源（条目库等）；没有来源返回 undefined 或空 */
    stageRunSources?(): Promise<StageRunSources | undefined>;
}

/** Stage run 的参照来源：选了一项，各环节的参数对话框按它预填 */
export interface StageRunSources {
    /** 下拉框与说明行的 data-testid（端到端用例定位用） */
    testId?: { select: string; note: string };
    /** 下拉框标题 */
    label: string;
    /** “不选”那一项的文字 */
    none: string;
    options: Array<{ id: string; label: string }>;
    /** 选中某一项后的说明行 */
    note(id: string): string | undefined;
    /** 选中后建立的运行的来源（交给 SimRunExtension.runCreated） */
    origin(id: string): unknown;
}

/** 汇总所有贡献的入口：基础侧的运行页、环节运行模型、启动对话框都只经它访问扩展 */
@injectable()
export class SimRunExtensions {

    @inject(ContributionProvider) @named(SimRunExtension)
    protected readonly provider!: ContributionProvider<SimRunExtension>;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    protected wired = false;

    /**
     * 贡献在第一次用到时才取（不在构造时取：贡献自己会注入 StageRunModel 等依赖本服务的类，构造期取会成环），取到时顺手接上它们的变更事件
     */
    protected get all(): SimRunExtension[] {
        const all = this.provider.getContributions();
        if (!this.wired) {
            this.wired = true;
            for (const e of all) {
                e.onDidChange?.(() => this.onDidChangeEmitter.fire());
            }
        }
        return all;
    }

    /** 任一贡献的内容变了；订阅时才取贡献 */
    get onDidChange(): Event<void> {
        void this.all;
        return this.onDidChangeEmitter.event;
    }

    /** 渲染类钩子的结果依次排列（每个贡献一个带 key 的片段） */
    protected render(f: (e: SimRunExtension) => React.ReactNode): React.ReactNode[] {
        return this.all.map((e, i) => React.createElement(React.Fragment, { key: i }, f(e)));
    }

    resultDirs(): string[] {
        return [...new Set(this.all.flatMap(e => e.resultDirs?.() ?? []))];
    }

    stageStatus(stage: string, read: StageRead | undefined): React.ReactNode[] {
        return this.render(e => e.stageStatus?.(stage, read));
    }

    stageTableFooter(run: string, entries: ReadonlyArray<{ id: string; read?: StageRead; view: StageView }>): React.ReactNode[] {
        return this.render(e => e.stageTableFooter?.(run, entries));
    }

    stagesToolbar(run: string, stages: readonly FlowStage[]): React.ReactNode[] {
        return this.render(e => e.stagesToolbar?.(run, stages));
    }

    runPanels(run: string): React.ReactNode[] {
        return this.render(e => e.runPanels?.(run));
    }

    otherRunSelected(run: string): void {
        this.all.forEach(e => e.otherRunSelected?.(run));
    }

    async beforeLaunch(stage: FlowStage, run: string, to: boolean): Promise<boolean> {
        for (const e of this.all) {
            if (await e.beforeLaunch?.(stage, run, to)) {
                return true;
            }
        }
        return false;
    }

    async prefill(stage: FlowStage, run: string, entries: ReadonlyArray<{ id: string; read?: StageRead }>): Promise<PrefillResult> {
        for (const e of this.all) {
            const r = await e.prefill?.(stage, run, entries);
            if (r) {
                return r;
            }
        }
        return {};
    }

    async priorParams(target: FlowStage, run: string, prior: readonly FlowStage[]): Promise<Map<string, Record<string, unknown>> | undefined> {
        for (const e of this.all) {
            const r = await e.priorParams?.(target, run, prior);
            if (r) {
                return r;
            }
        }
        return undefined;
    }

    runCreated(run: string, origin: unknown): void {
        this.all.forEach(e => e.runCreated?.(run, origin));
    }

    async beforeStageStart(stage: FlowStage, run: string, params: Record<string, unknown> | undefined): Promise<void> {
        for (const e of this.all) {
            await e.beforeStageStart?.(stage, run, params);
        }
    }

    dseSimulation(): boolean {
        return this.all.some(e => e.dseSimulation?.());
    }

    async stageRunSources(): Promise<StageRunSources | undefined> {
        for (const e of this.all) {
            const s = await e.stageRunSources?.();
            if (s?.options.length) {
                return s;
            }
        }
        return undefined;
    }
}
