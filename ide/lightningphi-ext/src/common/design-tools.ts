/**
 * LightningAgent 聊天回路上的 flow 工具面（基础部分）：工具定义只有一个来源（FlowToolService.definitions，即 common/flow-tools.ts 里生成的那一份），
 * 聊天与无头 harness（node/agentic）各自拿它建工具；这里的 compareToolSurfaces 是两条回路一致性冒烟的比较器。
 * 纯数据 / 纯函数，不依赖 Theia。各组编排规则的提示词在 design-tools-pro.ts（商业侧，不导出）。
 */

/** 一个工具对模型可见的全部内容：名字、说明、参数 schema */
export interface ToolSurfaceEntry {
    id: string;
    description: string;
    parameters: unknown;
}

export interface CompareOptions {
    /** 一侧的说明在送给模型前有已知的、有意的改写（harness 的外发过滤器改写 get_stage / get_artifact 的说明）时，把它套到另一侧再比 */
    describe?: (id: string, description: string) => string;
}

const canonical = (v: unknown): string => JSON.stringify(v, (_k, x) => x && typeof x === 'object' && !Array.isArray(x)
    ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : x);

/**
 * 比较两个工具面（`chat` 与 `harness`）：返回差异清单，空 = 一致。比：工具集合（含重复、多出、缺少）、每个工具的参数 schema（键序无关）、
 * 说明（`describe` 套在 chat 一侧）。顺序不比：聊天的工具顺序由 Theia 决定，不属于契约。
 */
export function compareToolSurfaces(chat: readonly ToolSurfaceEntry[], harness: readonly ToolSurfaceEntry[], opts: CompareOptions = {}): string[] {
    const diffs: string[] = [];
    const index = (side: string, list: readonly ToolSurfaceEntry[]): Map<string, ToolSurfaceEntry> => {
        const m = new Map<string, ToolSurfaceEntry>();
        for (const t of list) {
            if (m.has(t.id)) {
                diffs.push(`${side}: tool ${t.id} is listed twice`);
            }
            m.set(t.id, t);
        }
        return m;
    };
    const c = index('chat', chat);
    const h = index('harness', harness);
    for (const id of c.keys()) {
        if (!h.has(id)) {
            diffs.push(`${id}: in the chat but not in the harness`);
        }
    }
    for (const id of h.keys()) {
        if (!c.has(id)) {
            diffs.push(`${id}: in the harness but not in the chat`);
        }
    }
    for (const [id, a] of c) {
        const b = h.get(id);
        if (!b) {
            continue;
        }
        if (canonical(a.parameters) !== canonical(b.parameters)) {
            diffs.push(`${id}: parameter schema differs`);
        }
        if ((opts.describe ? opts.describe(id, a.description) : a.description) !== b.description) {
            diffs.push(`${id}: description differs`);
        }
    }
    return diffs;
}

/** 某一组工具不可用时追加的一句：模型据此告诉用户，而不是猜 */
export const unavailableNote = (what: string, reason: string): string =>
    `\n(The ${what} tools are unavailable in this chat: ${reason}. Say so if the user asks for them; do not guess their results.)\n`;
