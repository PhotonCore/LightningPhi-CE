/**
 * AI 提交的流程计划的只读视图用的纯函数（补充设计）。
 * 读计划快照 `agentic_flowplan.<run>.json` 与注册表里的 inputs / outputs / artifacts，逐步算出「缺哪个输入」。
 * 只给人看：结果不回灌给模型，计划提交工具也不返回它（避免提示答案、污染评分）。
 * 依赖判定就是登记表 preflight 用的共享 `satisfied`（flow-stages.ts，与 DSE 侧同一份真值表），这里只负责把计划里「前面的步骤已经产出了什么」喂给它，不另写第二份判断。
 */

import { ArtifactKind, FlowStage, parseRegistry, satisfied } from './flow-stages';

export const FLOW_PLAN_SCHEMA = 1;
export const FLOW_PLAN_KIND = 'flow_plan_snapshot';

/** 界面路径的计划快照与需求会话同目录（requirements/），`run` 取需求会话名；无头路径的 `<run>` 是回放 run id */
export const flowPlanFile = (run: string): string => `agentic_flowplan.${run}.json`;
const PLAN_FILE_RE = /^agentic_flowplan\.(.+)\.json$/;
export const flowPlanRun = (fileName: string): string | undefined => PLAN_FILE_RE.exec(fileName)?.[1];

export interface PlanUse {
    kind: string;
    /** 环节 id，或 'user' / 'param' */
    from: string;
}

export interface PlanStep {
    stage: string;
    uses: PlanUse[];
    params?: Record<string, unknown>;
}

export interface FlowPlan {
    /** 提交次数（后者覆盖前者，显示最新的一份） */
    submissions: number;
    /** 最新一次提交的 turn */
    turn?: number;
    steps: PlanStep[];
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function parseSteps(raw: unknown, where: string): PlanStep[] | string {
    if (!Array.isArray(raw)) {
        return `${where} is not an array`;
    }
    const steps: PlanStep[] = [];
    for (const [i, r] of raw.entries()) {
        if (!isObject(r) || typeof r.stage !== 'string' || !r.stage) {
            return `${where}[${i}]: stage must be a non-empty string`;
        }
        const uses: PlanUse[] = [];
        if (r.uses !== undefined) {
            if (!Array.isArray(r.uses)) {
                return `${where}[${i}]: uses must be an array`;
            }
            for (const u of r.uses) {
                if (!isObject(u) || typeof u.kind !== 'string' || typeof u.from !== 'string') {
                    return `${where}[${i}]: each use needs string kind and from`;
                }
                uses.push({ kind: u.kind, from: u.from });
            }
        }
        if (r.params !== undefined && !isObject(r.params)) {
            return `${where}[${i}]: params must be an object`;
        }
        steps.push({ stage: r.stage, uses, ...(r.params ? { params: r.params } : {}) });
    }
    return steps;
}

/**
 * 解析计划快照 `{schema:1, kind:'flow_plan_snapshot', submissions:[{turn, steps}], final}`：
 * 显示最后一次提交（= 后者覆盖前者）；没有提交记录时退到 `final`（契约 `{turn, steps}`，无提交为 null = 没有计划）。形状不对整体不采用，错误原因给人看。
 */
export function parseFlowPlan(text: string): { plan: FlowPlan } | { error: string } {
    let doc: unknown;
    try {
        doc = JSON.parse(text);
    } catch (e) {
        return { error: `not valid JSON: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (!isObject(doc) || doc.schema !== FLOW_PLAN_SCHEMA || doc.kind !== FLOW_PLAN_KIND) {
        return { error: `not a flow plan snapshot (schema ${FLOW_PLAN_SCHEMA}, kind ${FLOW_PLAN_KIND})` };
    }
    const subs = doc.submissions === undefined ? [] : doc.submissions;
    if (!Array.isArray(subs)) {
        return { error: 'submissions is not an array' };
    }
    const last = subs[subs.length - 1];
    if (last !== undefined) {
        if (!isObject(last)) {
            return { error: `submissions[${subs.length - 1}] is not an object` };
        }
        const steps = parseSteps(last.steps, `submissions[${subs.length - 1}].steps`);
        return typeof steps === 'string' ? { error: steps }
            : { plan: { submissions: subs.length, ...(typeof last.turn === 'number' ? { turn: last.turn } : {}), steps } };
    }
    if (doc.final !== undefined && doc.final !== null) {
        if (!isObject(doc.final)) {
            return { error: 'final is not an object' };
        }
        const steps = parseSteps(doc.final.steps, 'final.steps');
        return typeof steps === 'string' ? { error: steps }
            : { plan: { submissions: 0, ...(typeof doc.final.turn === 'number' ? { turn: doc.final.turn } : {}), steps } };
    }
    return { plan: { submissions: 0, steps: [] } };
}

export interface PlanRegistry {
    stages: readonly FlowStage[];
    artifacts: Readonly<Record<string, ArtifactKind>>;
}

/**
 * 读登记表：与环节运行同一个 `parseRegistry`（任何一项不合格整体不采用）。
 * 登记表还没有声明 artifacts / inputs / outputs（旧版）时返回 undefined：视图照常列出步骤，只是不检查输入。
 */
export function parsePlanRegistry(text: string): { registry: PlanRegistry | undefined } | { error: string } {
    const reg = parseRegistry(text);
    if ('error' in reg) {
        return { error: reg.error };
    }
    const declares = Object.keys(reg.artifacts).length > 0 && reg.stages.some(s => s.inputs.length > 0 || s.outputs.length > 0);
    return { registry: declares ? reg : undefined };
}

export interface MissingInput {
    kind: string;
    label: string;
    /** 注册表里产出这个种类的环节（缺口的补法）；空 = 没有环节产出它（用户给，或登记表缺口） */
    producedBy: string[];
    /** producedBy 里已经在计划里、但排在这一步后面的环节 */
    laterInPlan: string[];
    /** 这个种类由用户给（origin=user）：补法是 params，不是别的环节 */
    userProvided: boolean;
    /** 也可以在 params 的这个键里直接给 */
    param?: string;
}

export interface DefaultedInput {
    kind: string;
    label: string;
    defaultDesc?: string;
}

/**
 * AI 在计划里自己声明的来源（`uses[].from`）与登记表算出的不一致：
 * not_an_input = 这个环节在登记表里没有这种输入；unknown_stage = from 不是登记表里的环节；not_output = 该环节不产出这个种类；
 * not_before = 该环节没排在这一步之前；param_not_given = 声明从 params 给，但这一步没给（或该输入没有 param）；user_but_stage_output = 声明由用户给，登记表说它由环节产出
 */
export type UsesMismatchReason = 'not_an_input' | 'unknown_stage' | 'not_output' | 'not_before' | 'param_not_given' | 'user_but_stage_output';

export interface UsesMismatch {
    kind: string;
    from: string;
    reason: UsesMismatchReason;
    /** not_an_input / not_output / user_but_stage_output 时：登记表里产出这个种类的环节 */
    producedBy: string[];
    /** param_not_given 时：该输入声明的 param 键（没有则 undefined） */
    param?: string;
}

/** ok = 所有 required 输入有着落；missing = 至少缺一个；unknown_stage = 注册表里没有这个环节；unchecked = 登记表没声明输入输出，没法检查 */
export type StepState = 'ok' | 'missing' | 'unknown_stage' | 'unchecked';

export interface StepDiagnosis {
    index: number;
    stage: string;
    label: string;
    state: StepState;
    missing: MissingInput[];
    defaulted: DefaultedInput[];
    /** 只读提示，不影响 state：声明的来源与登记表不一致 */
    usesMismatch: UsesMismatch[];
}

const hasValue = (v: unknown): boolean => v !== undefined && v !== null && v !== '';

/**
 * 逐步检查计划：顺序就是计划里的顺序，每一步把「前序步骤的 outputs」当作已有的产物，交给共享 `satisfied` 判定（params 里的 `param` 同样由它认）。
 * 依赖只按登记表算：`uses` 是 AI 自己声明的来源，不拿它当满足依据，只拿来和登记表算出的来源比对（usesMismatch，给人看，不回灌给模型）。
 */
export function diagnosePlan(steps: readonly PlanStep[], registry: PlanRegistry | undefined): StepDiagnosis[] {
    const available = new Set<string>();
    return steps.map((step, index) => {
        const decl = registry?.stages.find(s => s.id === step.stage);
        const base = { index, stage: step.stage, label: decl?.label ?? step.stage, missing: [] as MissingInput[], defaulted: [] as DefaultedInput[], usesMismatch: [] as UsesMismatch[] };
        if (!registry) {
            return { ...base, state: 'unchecked' as const };
        }
        if (!decl) {
            return { ...base, state: 'unknown_stage' as const };
        }
        const labelOf = (kind: string): string => registry.artifacts[kind]?.label ?? kind;
        const params = step.params ?? {};
        const check = satisfied(decl, available, params, registry);
        const later = new Set(steps.slice(index + 1).map(s => s.stage));
        for (const m of check.missing) {
            const input = decl.inputs.find(i => i.kind === m.kind);
            base.missing.push({
                kind: m.kind, label: labelOf(m.kind), producedBy: m.produced_by, laterInPlan: m.produced_by.filter(id => later.has(id)),
                userProvided: registry.artifacts[m.kind]?.origin === 'user' && !m.produced_by.length,
                ...(input?.param ? { param: input.param } : {}),
            });
        }
        for (const d of check.inputs_defaulted) {
            base.defaulted.push({ kind: d.kind, label: labelOf(d.kind), ...(d.default_desc ? { defaultDesc: d.default_desc } : {}) });
        }
        const before = new Set(steps.slice(0, index).map(s => s.stage));
        for (const u of step.uses) {
            const bad = mismatchOf(u, decl, params, before, registry);
            if (bad) {
                base.usesMismatch.push(bad);
            }
        }
        decl.outputs.forEach(o => available.add(o.kind));
        return { ...base, state: base.missing.length ? 'missing' as const : 'ok' as const };
    });
}

function mismatchOf(u: PlanUse, decl: FlowStage, params: Record<string, unknown>, before: ReadonlySet<string>, registry: PlanRegistry): UsesMismatch | undefined {
    const producedBy = registry.stages.filter(s => s.id !== decl.id && s.outputs.some(o => o.kind === u.kind)).map(s => s.id);
    const input = decl.inputs.find(i => i.kind === u.kind);
    const out = (reason: UsesMismatchReason, extra: Partial<UsesMismatch> = {}): UsesMismatch => ({ kind: u.kind, from: u.from, reason, producedBy, ...extra });
    if (!input) {
        return out('not_an_input');
    }
    if (u.from === 'param') {
        return input.param !== undefined && hasValue(params[input.param]) ? undefined : out('param_not_given', input.param ? { param: input.param } : {});
    }
    if (u.from === 'user') {
        return registry.artifacts[u.kind]?.origin === 'user' ? undefined : out('user_but_stage_output');
    }
    const from = registry.stages.find(s => s.id === u.from);
    if (!from) {
        return out('unknown_stage');
    }
    if (!from.outputs.some(o => o.kind === u.kind)) {
        return out('not_output');
    }
    return before.has(from.id) ? undefined : out('not_before');
}
