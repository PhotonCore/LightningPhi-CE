import * as React from 'react';
import { inject, injectable, named } from '@theia/core/shared/inversify';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { PdsSolver, PdsTask } from '../../common/pds-protocol';

/**
 * LightningPDS 前端的扩展点：公开版只有参数化（gdsfactory）；别的设计方法由扩展补进界面。
 * 扩展经 bind(PdsMethodExtension).toService(...) 登记，界面经 PdsMethodExtensions 读；一个扩展都没有时就是纯参数化。
 * 所有成员都可缺省：返回 undefined = 不管，交给下一个扩展或公开版的缺省行为。
 */
export const PdsMethodExtension = Symbol('PdsMethodExtension');
export interface PdsMethodExtension {
    /** 扩展自己的数据变了，界面重绘 */
    readonly onDidChange?: Event<void>;
    /** 方法在列表里的名字 */
    methodLabel?(method: string): string | undefined;
    /** 求解器的显示名 / 说明（后端给的是英文原文） */
    solverLabel?(solver: { id: string; label: string }): string | undefined;
    solverDetail?(detail: string | undefined): string | undefined;
    /** 求解器 → 任务的方法（solver.kind 为键） */
    methodOfSolver?(kind: string): string | undefined;
    /** 这个任务现在不能选这个求解器时的原因（如器件类型表达不了）；可以选返回 undefined */
    solverBlockedReason?(task: PdsTask, solver: PdsSolver): string | undefined;
    /** Solvers 分节顶部、对选中任务的提示 */
    solverNote?(task: PdsTask): React.ReactNode;
    /** 选了求解器之后补任务里该方法的配置（method / solver 已由界面设好） */
    prepareTask?(task: PdsTask, solver: PdsSolver): void;
    /** Design Region 标签页里这个任务的内容（方法不是 parametric 时）；undefined = 不认识这个方法 */
    renderDesign?(task: PdsTask): React.ReactNode | undefined;
    /** 方法在 Design Region 页头里的说明 */
    designMethodLabel?(method: string): string | undefined;
    /** Runs 分节里扩展的运行记录行 */
    renderRuns?(): React.ReactNode;
    /** 有没有扩展的运行（有就不显示“没有运行”的提示） */
    hasRuns?(): boolean;
    /** 没有任何运行时的提示 */
    noRunsHint?(): React.ReactNode | undefined;
    /** Structure 页还没有版图时，对非参数化任务的提示 */
    noLayoutHint?(task: PdsTask): string | undefined;
    /** 列表里器件行的补充说明（如“逆向设计”）；只在任务没有 template 时用 */
    deviceDetail?(task: PdsTask): string | undefined;
    /** 按运行加载 PIC spec 时，除 dse / pic 外还有哪些环节的运行目录可能带 spec */
    specStages?(): string[];
}

/** 汇总所有 PdsMethodExtension，供界面按“第一个认识的扩展”取值 */
@injectable()
export class PdsMethodExtensions {

    @inject(ContributionProvider) @named(PdsMethodExtension)
    protected readonly provider!: ContributionProvider<PdsMethodExtension>;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    /** 任何扩展的数据变了 */
    readonly onDidChange = this.onDidChangeEmitter.event;
    protected hooked = false;

    protected get list(): PdsMethodExtension[] {
        const list = this.provider.getContributions();
        if (!this.hooked) {
            this.hooked = true;
            list.forEach(e => e.onDidChange?.(() => this.onDidChangeEmitter.fire()));
        }
        return list;
    }

    /** 有没有任何扩展（没有 = 纯参数化） */
    get any(): boolean {
        return this.list.length > 0;
    }

    /** 提前挂上各扩展的变化通知（界面在订阅 onDidChange 之前调一次） */
    connect(): void {
        void this.list;
    }

    protected first<T>(pick: (e: PdsMethodExtension) => T | undefined): T | undefined {
        for (const e of this.list) {
            const v = pick(e);
            if (v !== undefined) {
                return v;
            }
        }
        return undefined;
    }

    methodLabel(method: string): string | undefined { return this.first(e => e.methodLabel?.(method)); }
    solverLabel(s: { id: string; label: string }): string | undefined { return this.first(e => e.solverLabel?.(s)); }
    solverDetail(detail: string | undefined): string | undefined { return this.first(e => e.solverDetail?.(detail)); }
    methodOfSolver(kind: string): string | undefined { return this.first(e => e.methodOfSolver?.(kind)); }
    solverBlockedReason(task: PdsTask, solver: PdsSolver): string | undefined { return this.first(e => e.solverBlockedReason?.(task, solver)); }
    solverNote(task: PdsTask): React.ReactNode[] { return this.list.map(e => e.solverNote?.(task)).filter(n => n !== undefined && n !== null && n !== false); }
    prepareTask(task: PdsTask, solver: PdsSolver): void { this.list.forEach(e => e.prepareTask?.(task, solver)); }
    renderDesign(task: PdsTask): React.ReactNode | undefined { return this.first(e => e.renderDesign?.(task)); }
    designMethodLabel(method: string): string | undefined { return this.first(e => e.designMethodLabel?.(method)); }
    renderRuns(): React.ReactNode[] { return this.list.map(e => e.renderRuns?.()).filter(n => n !== undefined && n !== null && n !== false); }
    noRunsHint(): React.ReactNode | undefined { return this.first(e => e.noRunsHint?.()); }
    hasRuns(): boolean { return this.list.some(e => e.hasRuns?.()); }
    noLayoutHint(task: PdsTask): string | undefined { return this.first(e => e.noLayoutHint?.(task)); }
    deviceDetail(task: PdsTask): string | undefined { return this.first(e => e.deviceDetail?.(task)); }
    specStages(): string[] { return this.list.flatMap(e => e.specStages?.() ?? []); }
}
