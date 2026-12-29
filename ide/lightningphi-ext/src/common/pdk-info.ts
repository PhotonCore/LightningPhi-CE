/**
 * pdk_info（CE 与 Pro 共用的只读工具）的结果与工具定义：已装 PDK、各芯片当前选的 PDK、profile 摘要（芯片框、可用单元库、是否可流片）。
 * 只读：Agent 可以建议换 PDK，但不写 chips.json / process_plan；换 PDK 由用户在视图顶部的 “Change…” 做。
 * 不含 PDK 文件内容：只来自能力表（只 stat 目录）、chips.json 与 profile 快照里的摘要字段。纯函数，前后端共用。
 */
import { ChipContext, noticeText } from './chip-process-view';
import { PdkCapability } from './pdk-capabilities';
import { ProfileSummary, profileSummary } from './pdk-layout-profile';

/** 工具 id 带 lightningagent_ 前缀，同 flow 工具（lightningagent_flow_*）；“pdk_info”是它的名字 */
export const PDK_INFO_FUNCTION_ID = 'lightningagent_pdk_info';

export const PDK_INFO_DEFINITION = {
    id: PDK_INFO_FUNCTION_ID,
    description: 'Read-only: the PDKs (fabrication processes) installed on this machine, the PDK each chip of this workspace currently uses (chips.json), and a layout-profile summary '
        + 'for each (chip frame, cell library / platform, whether it can be taped out). No PDK file content is returned. You cannot change the choice: if another PDK would fit better, '
        + 'say so and tell the user to press "Change…" in the Chips row at the top of this view. Facts marked verified=false are not established; do not quote them as facts.',
    parameters: { type: 'object', properties: {}, required: [] },
};

export interface PdkInfoInstalled {
    id: string;
    kinds: string[];
    fabricable: boolean;
    classification: string;
    variants: string[];
    /** 没有 profile 条目（如保密 PDK）= 缺省不出该字段 */
    layout_profile?: ProfileSummary;
}

export interface PdkInfoSelected {
    chip: string;
    kind: string;
    pdk: string;
    variant?: string;
    /** 选择的来源文字：confirmed / user / legacy / hand / unconfirmed */
    source: string;
    installed: boolean | 'unknown';
    fabricable?: boolean;
    layout_profile?: ProfileSummary;
    /** 提示（PDK 未装、PDK 内容变了等） */
    notices: string[];
}

export interface PdkInfoResult {
    installed: PdkInfoInstalled[];
    not_installed: string[];
    selected: PdkInfoSelected[];
    /** 读 chips.json 失败的原因（有则 selected 可能不全） */
    chips_error?: string;
    note: string;
}

export const PDK_INFO_NOTE = 'Read-only summary. To change a chip\'s PDK the user presses "Change…" in the Chips row at the top of the Agent view; you cannot write chips.json. '
    + 'After a change, conclusions that depend on the old process are marked out of date.';

export function buildPdkInfo(caps: readonly PdkCapability[], chips: readonly ChipContext[], chipsError?: string): PdkInfoResult {
    const byId = new Map(caps.map(c => [c.id, c]));
    const out: PdkInfoResult = {
        installed: caps.filter(c => c.installed).map(c => ({
            id: c.id, kinds: [...c.kinds], fabricable: c.fabricable, classification: c.classification, variants: c.variants.map(v => v.id),
            ...optional('layout_profile', profileSummary(c.id)),
        })),
        not_installed: caps.filter(c => !c.installed).map(c => c.id),
        selected: chips.map(c => {
            const cap = byId.get(c.pdk);
            return {
                chip: c.chip, kind: c.kind, pdk: c.pdk, ...optional('variant', c.variant), source: c.source,
                installed: cap ? cap.installed : 'unknown' as const,
                ...optional('fabricable', cap?.fabricable),
                ...optional('layout_profile', profileSummary(c.pdk)),
                notices: c.notices.map(noticeText),
            };
        }),
        note: PDK_INFO_NOTE,
    };
    if (chipsError) {
        out.chips_error = chipsError;
    }
    return out;
}

function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
    return value === undefined ? {} : { [key]: value } as { [P in K]?: V };
}

/** 提示词里这一工具的规则（基础侧追加段） */
export const PDK_INFO_PROMPT = `# PDK information (read-only)

- \`${PDK_INFO_FUNCTION_ID}\` tells you which PDKs are installed and which PDK each chip of this workspace uses now. Call it before you talk about the process of a chip; do not guess PDK properties.
- You cannot change the PDK or write chips.json. If another PDK fits the request better, say why and tell the user to press "Change…" in the Chips row at the top of this view.
- Layout-profile fields with verified=false are not established facts; do not quote them as such.`;
