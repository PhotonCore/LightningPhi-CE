import { ToolRequest } from '@theia/ai-core';

/**
 * LightningAgent 工具面的扩展点。基础侧只定义接口并用 `bindContributionProvider(bind, AgentToolGroup)` 汇集；
 * 每一组工具（环节运行、需求会话、设计文件生成、设计代理 …）各自是一个贡献，商业侧的贡献在 lightningphi-pro-* 里绑定。
 * LightningAgent 的 `functions`、系统提示词的拼装都遍历贡献，不认识任何一组的内容。
 */
export const AgentToolGroup = Symbol('AgentToolGroup');

/** 一组工具这一次请求的加载结果 */
export interface AgentToolLoad {
    /** 这次请求提供的工具（每次请求现取：定义随环节注册表变，不写进单例 agent） */
    tools: ToolRequest[];
    /** 这一组读不出来的原因：写进系统提示词（unavailableNote），模型据此如实告诉用户；没有 = 可用 */
    error?: string;
    /** false = 这一组的静态工具（functions）这次不可用，由 prune 撤掉；缺省 true */
    available?: boolean;
}

/** 系统消息里贡献可以改的部分（prune 就地修改） */
export interface AgentPromptParts {
    text: string;
    functionDescriptions: Map<string, ToolRequest>;
}

export interface AgentToolGroup {
    readonly id: string;
    /** 系统提示词里追加段与不可用提示的顺序（小的在前） */
    readonly order: number;
    /** 工具与静态 functions 的顺序，缺省 = order */
    readonly toolOrder?: number;
    /** true = 追加段放在所有不可用提示之后 */
    readonly sectionAfterNotes?: boolean;
    /** 启动时静态注册的工具 id（bindToolProvider 绑定的那些）：并入 LightningAgent.functions */
    readonly functions?: readonly string[];
    /** 系统提示词模板（角色与工具清单，`~{id}` 引用）；没有任何贡献给时用基础模板，多个时取 order 最大的 */
    promptTemplate?(): string;
    /** 这一次请求的工具；不抛异常（失败写进 error） */
    tools(): Promise<AgentToolLoad>;
    /** 追加到系统提示词的这一组的规则；`loads` 是本次所有组的加载结果（按组 id）。没有规则返回空串 */
    promptSection(load: AgentToolLoad, loads: ReadonlyMap<string, AgentToolLoad>): string;
    /** 这一组不可用时追加的一句；可用返回空串 */
    unavailableNote(load: AgentToolLoad): string;
    /** 撤掉这次不可用的静态工具、改写模板里的相应段；在追加段之前调用 */
    prune?(parts: AgentPromptParts, load: AgentToolLoad): void;
}

const byOrder = <T>(items: readonly T[], key: (t: T) => number): T[] => items.map((t, i) => [t, i] as const).sort((a, b) => key(a[0]) - key(b[0]) || a[1] - b[1]).map(([t]) => t);

/** 静态 functions：按 toolOrder 排各组的 id，去重（后出现的略去） */
export function groupFunctions(groups: readonly AgentToolGroup[]): string[] {
    return [...new Set(byOrder(groups, g => g.toolOrder ?? g.order).flatMap(g => [...g.functions ?? []]))];
}

/** 系统提示词模板：贡献给的最后一个（order 最大）；没有贡献给时 undefined（用基础模板） */
export function groupTemplate(groups: readonly AgentToolGroup[]): string | undefined {
    const given = byOrder(groups, g => g.order).map(g => g.promptTemplate?.()).filter((t): t is string => typeof t === 'string');
    return given.length ? given[given.length - 1] : undefined;
}

/** 在基础系统消息上叠加各组的这一次请求：工具、撤销、追加段、不可用提示。顺序见 AgentToolGroup 各字段的说明 */
export async function applyToolGroups(groups: readonly AgentToolGroup[], parts: AgentPromptParts): Promise<AgentPromptParts> {
    const loads = new Map<string, AgentToolLoad>();
    for (const g of groups) {
        let load: AgentToolLoad;
        try {
            load = await g.tools();
        } catch (e) {
            load = { tools: [], error: e instanceof Error ? e.message : String(e) };
        }
        loads.set(g.id, load);
    }
    const text = { ...parts, functionDescriptions: new Map(parts.functionDescriptions) };
    for (const g of byOrder(groups, g => g.toolOrder ?? g.order)) {
        for (const tool of loads.get(g.id)!.tools) {
            text.functionDescriptions.set(tool.id ?? tool.name, tool);
        }
    }
    const ordered = byOrder(groups, g => g.order);
    for (const g of ordered) {
        g.prune?.(text, loads.get(g.id)!);
    }
    const sections = (after: boolean): string => ordered.filter(g => !!g.sectionAfterNotes === after).map(g => g.promptSection(loads.get(g.id)!, loads)).join('');
    text.text = text.text + sections(false) + ordered.map(g => g.unavailableNote(loads.get(g.id)!)).join('') + sections(true);
    return text;
}
