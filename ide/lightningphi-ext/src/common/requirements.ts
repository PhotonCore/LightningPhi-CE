/**
 * LightningAgent 的产物：需求规格 `requirements/<session>.req.json`。
 * 放在工作区、进 git，是项目产物；同时生成一份 `.md` 给人读。
 */

import { nls } from '@theia/core/lib/common/nls';
import { ProcessPlan, parseProcessPlan } from './process-plan';

export type RequirementGroup = 'workload' | 'performance' | 'area-power' | 'platform' | 'interfaces' | 'photonic' | 'other';

export const REQUIREMENT_GROUPS: Array<{ id: RequirementGroup; label: string }> = [
    { id: 'workload', label: 'Workload' },
    { id: 'performance', label: 'Performance' },
    { id: 'area-power', label: 'Area & power' },
    { id: 'platform', label: 'Platform' },
    { id: 'interfaces', label: 'Interfaces' },
    // 光子器件 / 链路（交给 Agent_EPDA）：wavelength_nm、insertion_loss_db、port_count……
    { id: 'photonic', label: 'Photonic' },
    { id: 'other', label: 'Other' },
];

/** 界面上显示的分类名（按界面语言翻译）；label 本身是英文，写进 .md 的仍用 label */
export function requirementGroupLabel(id: RequirementGroup | string): string {
    switch (id) {
        case 'workload': return nls.localize('lightningflow/agent/groupWorkload', 'Workload');
        case 'performance': return nls.localize('lightningflow/agent/groupPerformance', 'Performance');
        case 'area-power': return nls.localize('lightningflow/agent/groupAreaPower', 'Area & power');
        case 'platform': return nls.localize('lightningflow/agent/groupPlatform', 'Platform');
        case 'interfaces': return nls.localize('lightningflow/agent/groupInterfaces', 'Interfaces');
        case 'photonic': return nls.localize('lightningflow/agent/groupPhotonic', 'Photonic');
        case 'other': return nls.localize('lightningflow/agent/groupOther', 'Other');
        default: return id;
    }
}

/** confirmed：用户确认过；proposed：agent 提的、还没确认；open：知道要有这一项，值还没定 */
export type RequirementStatus = 'confirmed' | 'proposed' | 'open';

export type RequirementOp = '=' | '>=' | '<=' | '<' | '>' | '≈';
export const REQUIREMENT_OPS: RequirementOp[] = ['=', '>=', '<=', '>', '<', '≈'];

export interface RequirementItem {
    /** 同一份规格内唯一；能映射到 DSE 探索规格的项用约束的键名（fps_per_core_min……） */
    id: string;
    group: RequirementGroup;
    label?: string;
    op?: RequirementOp;
    value?: number | string | boolean | null;
    unit?: string;
    status: RequirementStatus;
    /** 从哪来：对话里的哪条消息（消息原文的开头），或人工编辑 */
    source?: { kind: 'chat' | 'manual'; message?: string; request?: string; at?: string };
    /** 非数值项（枚举 / 自由文本）的 quote 只验了出处、没法确定性地验它是否陈述了这个值：用户确认 / 手工编辑前显示醒目标记 */
    quote_unverified?: boolean;
    note?: string;
    /** agent 改了一项已有的需求：改之前的样子（Reject 时恢复它；新提的项没有这个字段，Reject 就删掉） */
    previous?: Omit<RequirementItem, 'previous'>;
}

export interface OpenQuestion {
    question: string;
    /** 不回答就没法往下走 */
    blocking?: boolean;
}

export interface RequirementsDoc {
    schema: 1;
    name: string;
    workload?: string;
    items: RequirementItem[];
    open: OpenQuestion[];
    updated?: string;
    /** 最近一次 Send to LightningDSE：写到了哪个探索规格（相对工作区根）、什么时候 */
    handoff?: { spec: string; at: string };
    /** 工艺选择（设计稿 pdk-selection-and-siepic.md §2.2）：Agent 提议、用户确认，确认后由后端写 chips.json */
    process_plan?: ProcessPlan;
    /** 交给 Agent_EPDA 的设计运行（Send to Agent_EPDA），最近的在后 */
    runs?: RequirementsRun[];
}

export interface RequirementsRun {
    backend: 'agent_epda';
    run_id: string;
    at: string;
    /** 提交时 / 最近一次看到的状态 */
    status?: string;
    /** 产物导入到的目录（相对工作区根，#18） */
    imported?: string;
}

export const REQUIREMENTS_DIR = 'requirements';
export const REQUIREMENTS_EXT = '.req.json';

export function emptyRequirements(name: string): RequirementsDoc {
    return { schema: 1, name, items: [], open: [] };
}

/** 会话名 → 文件名（小写、空白换成 -） */
export function requirementsSlug(name: string): string {
    return name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'requirements';
}

/** 按文件内容宽松地读；缺的字段补默认值，读不懂返回 undefined */
export function parseRequirements(text: string, fallbackName: string): RequirementsDoc | undefined {
    let raw: Partial<RequirementsDoc>;
    try {
        raw = JSON.parse(text);
    } catch {
        return undefined;
    }
    if (!raw || typeof raw !== 'object') {
        return undefined;
    }
    const groups = new Set(REQUIREMENT_GROUPS.map(g => g.id));
    return {
        schema: 1,
        name: typeof raw.name === 'string' && raw.name ? raw.name : fallbackName,
        workload: typeof raw.workload === 'string' ? raw.workload : undefined,
        items: (Array.isArray(raw.items) ? raw.items : []).filter(i => i && typeof i.id === 'string').map(i => ({
            ...i,
            group: groups.has(i.group) ? i.group : 'other',
            status: i.status === 'confirmed' || i.status === 'proposed' ? i.status : 'open',
        })),
        open: (Array.isArray(raw.open) ? raw.open : []).filter(q => q && typeof q.question === 'string'),
        updated: typeof raw.updated === 'string' ? raw.updated : undefined,
        handoff: raw.handoff && typeof raw.handoff.spec === 'string' && typeof raw.handoff.at === 'string' ? { spec: raw.handoff.spec, at: raw.handoff.at } : undefined,
        process_plan: parseProcessPlan((raw as { process_plan?: unknown }).process_plan),
        runs: Array.isArray(raw.runs) ? raw.runs.filter(r => r && typeof r.run_id === 'string' && typeof r.at === 'string')
            .map(r => ({ ...r, backend: 'agent_epda' as const })) : undefined,
    };
}

export function formatValue(i: RequirementItem): string {
    if (i.value === undefined || i.value === null || i.value === '') {
        return '—';
    }
    return `${i.op && i.op !== '=' ? `${i.op} ` : ''}${i.value}${i.unit ? ` ${i.unit}` : ''}`;
}

export function openCount(doc: RequirementsDoc): number {
    return doc.items.filter(i => i.status !== 'confirmed').length + doc.open.length;
}

/** 给人读的 Markdown（和 .req.json 一起写） */
export function requirementsMarkdown(doc: RequirementsDoc): string {
    const lines = [`# ${doc.name}`, ''];
    if (doc.workload) {
        lines.push(`Workload: \`${doc.workload}\``, '');
    }
    const mark: Record<RequirementStatus, string> = { confirmed: '✓', proposed: '?', open: '…' };
    for (const g of REQUIREMENT_GROUPS) {
        const items = doc.items.filter(i => i.group === g.id);
        if (!items.length) {
            continue;
        }
        lines.push(`## ${g.label}`, '', '| | Requirement | Value | Note |', '|---|---|---|---|');
        for (const i of items) {
            lines.push(`| ${mark[i.status]} | ${i.label ?? i.id} | ${formatValue(i)} | ${(i.note ?? '').replace(/\|/g, '\\|')} |`);
        }
        lines.push('');
    }
    if (doc.open.length) {
        lines.push('## Open questions', '');
        doc.open.forEach(q => lines.push(`- ${q.blocking ? '**(blocking)** ' : ''}${q.question}`));
        lines.push('');
    }
    lines.push(`_Generated from ${requirementsSlug(doc.name)}${REQUIREMENTS_EXT}; edit that file or use the LightningAgent view._`, '');
    return lines.join('\n');
}
