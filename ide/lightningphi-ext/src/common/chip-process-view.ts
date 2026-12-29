/**
 * 视图里“当前 PDK 及来源”的只读显示模型（设计稿 pdk-selection-and-siepic.md §4）。
 * 纯函数：输入已解析的 chips.json 与（可选）本机 PDK 状态，输出每颗芯片的一行文字、依据与提示。不做任何选择 / 写入。
 */
import { nls } from '@theia/core/lib/common/nls';
import { ChipDef, ChipKind, ChipsConfig, PdkCapability } from './chips';

/** confirmed：process 块有确认记录且未被手改（Agent 提议经需求表确认）；user：用户在界面里选的（process.source = "ui"）；legacy：没有 process 块；unconfirmed：有 process 块但没有确认记录；hand：digest 缺失 / 不符（手改过） */
export type ChipProcessSource = 'confirmed' | 'user' | 'legacy' | 'hand' | 'unconfirmed';

export type ChipNoticeKind = 'pdk-not-installed' | 'pdk-changed';

export interface ChipNotice {
    kind: ChipNoticeKind;
    pdk: string;
    pdkRoot?: string;
}

export interface ChipContext {
    chip: string;
    kind: ChipKind;
    pdk: string;
    variant?: string;
    source: ChipProcessSource;
    /** source = confirmed 时的确认记录 */
    confirmed?: { by: string; rev: number };
    /** 点开后的只读依据 */
    detail: Array<{ id: 'basis' | 'allowed' | 'options' | 'confirmed'; value: string }>;
    /** 需求表 process_plan 里该芯片未通过的可行性项（gap / violated / unknown），原样显示 */
    gaps: string[];
    notices: ChipNotice[];
    /** 混合结构：这些器件用理论模型（process.hybrid）；不可流片 */
    hybrid?: { theory: string[] };
}

/** 本机 PDK 状态：缺省 = 不知道，不出相应提示（宁可不提示，也不误报） */
export interface PdkEnv {
    /** PDK 根目录（提示里显示）；空 = 没配置 */
    pdkRoot?: string;
    /** 已知的已装 PDK id；undefined = 没法判断 */
    installed?: ReadonlySet<string>;
    /** 能力表（只用 tree_digest 判 pdk_digest 是否一致） */
    capabilities?: PdkCapability[];
    /** 每颗芯片在需求文件 process_plan 里的未通过项（gap / violated / unknown），按芯片名 */
    gaps?: Record<string, string[]>;
}

/** 不需要装进 PDK 根的内置条目（gdsfactory 通用，理论模型，没有代工 PDK 目录） */
const BUILTIN_PDKS = new Set(['gdsfactory-generic']);

export function sourceLabel(c: Pick<ChipContext, 'source' | 'confirmed'>): string {
    switch (c.source) {
        case 'confirmed': return c.confirmed
            ? nls.localize('lightningflow/chipContext/srcConfirmed', 'confirmed (requirements rev {0}, {1})', c.confirmed.rev, c.confirmed.by)
            : nls.localize('lightningflow/chipContext/srcConfirmedPlain', 'confirmed');
        case 'user': return c.confirmed
            ? nls.localize('lightningflow/chipContext/srcUser', 'selected by {0} in the IDE', c.confirmed.by)
            : nls.localize('lightningflow/chipContext/srcUserPlain', 'selected by you in the IDE');
        case 'legacy': return nls.localize('lightningflow/chipContext/srcLegacy', 'legacy configuration, not confirmed');
        case 'unconfirmed': return nls.localize('lightningflow/chipContext/srcUnconfirmed', 'not confirmed');
        default: return nls.localize('lightningflow/chipContext/srcHand', 'edited by hand');
    }
}

export function noticeText(n: ChipNotice): string {
    return n.kind === 'pdk-not-installed'
        ? n.pdkRoot
            ? nls.localize('lightningflow/chipContext/notInstalledRoot', 'PDK {0} is registered but not installed (root {1})', n.pdk, n.pdkRoot)
            : nls.localize('lightningflow/chipContext/notInstalled', 'PDK {0} is registered but not installed', n.pdk)
        : nls.localize('lightningflow/chipContext/changed', 'PDK content has changed; conclusions that depend on it are out of date');
}

export function detailLabel(id: ChipContext['detail'][number]['id']): string {
    switch (id) {
        case 'basis': return nls.localize('lightningflow/chipContext/basis', 'Basis');
        case 'allowed': return nls.localize('lightningflow/chipContext/allowed', 'Allowed');
        case 'options': return nls.localize('lightningflow/chipContext/options', 'Options');
        default: return nls.localize('lightningflow/chipContext/confirmed', 'Confirmed');
    }
}

export function describeChip(chip: ChipDef, env: PdkEnv = {}): ChipContext {
    const p = chip.process;
    const pdk = p?.pdk ?? chip.pdk;
    const source: ChipProcessSource = !p ? 'legacy' : p.handEdited ? 'hand' : !p.confirmed ? 'unconfirmed' : p.extra?.source === 'ui' ? 'user' : 'confirmed';
    const detail: ChipContext['detail'] = [];
    if (p) {
        if (p.basis_ref) {
            detail.push({ id: 'basis', value: p.basis_ref });
        }
        const allow = Object.entries(p.allow).map(([k, v]) => `${k} ∈ {${v.join(', ')}}`).join('; ');
        if (allow) {
            detail.push({ id: 'allowed', value: allow });
        }
        const opts = Object.entries(p.options).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', ');
        if (opts) {
            detail.push({ id: 'options', value: opts });
        }
        if (p.confirmed) {
            detail.push({ id: 'confirmed', value: p.extra?.source === 'ui' ? `${p.confirmed.by}, ${p.confirmed.at}` : `${p.confirmed.by}, ${p.confirmed.at} (rev ${p.confirmed.rev})` });
        }
    } else {
        detail.push({ id: 'basis', value: nls.localize('lightningflow/chipContext/noBasis', 'none: chips.json has no process block for this chip (the PDK comes from its legacy "pdk" field)') });
    }
    const notices: ChipNotice[] = [];
    if (env.installed && !BUILTIN_PDKS.has(pdk) && !env.installed.has(pdk)) {
        notices.push({ kind: 'pdk-not-installed', pdk, pdkRoot: env.pdkRoot });
    }
    const cap = env.capabilities?.find(c => c.id === pdk);
    if (p?.pdk_digest && cap?.tree_digest && p.pdk_digest !== cap.tree_digest) {
        notices.push({ kind: 'pdk-changed', pdk });
    }
    return {
        chip: chip.name, kind: chip.kind, pdk, variant: p?.variant ?? undefined, source, confirmed: p?.confirmed ? { by: p.confirmed.by, rev: p.confirmed.rev } : undefined,
        detail, gaps: env.gaps?.[chip.name] ?? [], notices,
        hybrid: p?.extra?.hybrid === true && Array.isArray(p.extra.theory_devices) ? { theory: (p.extra.theory_devices as unknown[]).filter((d): d is string => typeof d === 'string') } : undefined,
    };
}

export function describeChips(config: ChipsConfig | undefined, env: PdkEnv = {}): ChipContext[] {
    return (config?.chips ?? []).map(c => describeChip(c, env));
}

/** 一行文字：`PDK <名> [变体] · Source: …`（PDK 名取显示名） */
export function contextLine(c: ChipContext): string {
    return nls.localize('lightningflow/chipContext/line', 'PDK {0} · Source: {1}', `${c.pdk}${c.variant ? ` ${c.variant}` : ''}`, sourceLabel(c));
}
