/**
 * “工艺已变，结论过期”的界面判定（设计稿 pdk-selection-and-siepic.md §2.3）。
 * 环节开始时 dse 在 stage.json 记 `process_digest`（权威判定，含已装 PDK 的树摘要）与 `process_basis`（各芯片当时的 pdk / variant / digest / pdk_digest）。
 * 界面不复算摘要，只把 process_basis 与当前 chips.json 里同名芯片的工艺逐项比，得到“哪颗芯片的什么变了”；依赖过期环节的下游（inputs_consumed）连带过期。
 * 没有 chips.json（或读不出来）/ 环节没记 process_basis（旧文件、不依赖工艺的环节）= 不判过期，与 dse 的 process_check.stale_stages 一致。
 */
import { ChipsConfig } from './chips';

export interface ProcessBasisEntry {
    pdk: string;
    variant: string | null;
    digest: string | null;
    pdk_digest: string | null;
}
export type ProcessBasis = Record<string, ProcessBasisEntry>;

/** 单项变化：kind 决定文案，from / to 是变前变后的取值 */
export interface ProcessChange {
    chip: string;
    kind: 'pdk' | 'variant' | 'settings' | 'pdk-content' | 'chip-removed';
    from?: string | null;
    to?: string | null;
}

export interface StaleInfo {
    /** 自己记的工艺与当前不同 */
    own: boolean;
    changes: ProcessChange[];
    /** 依赖的、已过期的上游环节 */
    upstream: string[];
}

/** 一个环节读出来的、判过期要用的两项 */
export interface StageProcessInfo {
    basis?: ProcessBasis;
    /** inputs_consumed 里引用的上游环节 */
    consumed?: string[];
}

export const PROCESS_STALE_TEXT = 'Process changed — result is stale';

const strOrNull = (v: unknown): string | null => typeof v === 'string' ? v : null;

export function parseProcessBasis(v: unknown): ProcessBasis | undefined {
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
        return undefined;
    }
    const out: ProcessBasis = {};
    for (const [chip, e] of Object.entries(v as Record<string, unknown>)) {
        if (!e || typeof e !== 'object' || typeof (e as { pdk?: unknown }).pdk !== 'string') {
            continue;
        }
        const r = e as Record<string, unknown>;
        out[chip] = { pdk: r.pdk as string, variant: strOrNull(r.variant), digest: strOrNull(r.digest), pdk_digest: strOrNull(r.pdk_digest) };
    }
    return Object.keys(out).length ? out : undefined;
}

export function parseConsumedStages(v: unknown): string[] | undefined {
    if (!Array.isArray(v)) {
        return undefined;
    }
    const names = v.flatMap(c => c && typeof c === 'object' && typeof (c as { stage?: unknown }).stage === 'string' ? [(c as { stage: string }).stage] : []);
    return names.length ? [...new Set(names)] : undefined;
}

/** chips.json 里一颗芯片当前的工艺，与 dse build_snapshot 同一口径：已确认的 process 块，其余（旧版配置）只有 PDK 名 */
function currentOf(config: ChipsConfig, chip: string): ProcessBasisEntry | undefined {
    const c = config.chips.find(x => x.name === chip);
    if (!c) {
        return undefined;
    }
    const p = c.process;
    return p && p.confirmed ? { pdk: p.pdk, variant: p.variant, digest: p.digest ?? null, pdk_digest: p.pdk_digest ?? null }
        : { pdk: c.pdk, variant: null, digest: null, pdk_digest: null };
}

export function processChanges(basis: ProcessBasis, config: ChipsConfig): ProcessChange[] {
    const out: ProcessChange[] = [];
    for (const [chip, was] of Object.entries(basis)) {
        const now = currentOf(config, chip);
        if (!now) {
            out.push({ chip, kind: 'chip-removed', from: was.pdk });
        } else if (now.pdk !== was.pdk) {
            out.push({ chip, kind: 'pdk', from: was.pdk, to: now.pdk });
        } else if (now.variant !== was.variant) {
            out.push({ chip, kind: 'variant', from: was.variant, to: now.variant });
        } else if (now.digest !== was.digest) {
            out.push({ chip, kind: 'settings', from: was.digest, to: now.digest });
        } else if (now.pdk_digest && was.pdk_digest && now.pdk_digest !== was.pdk_digest) {
            out.push({ chip, kind: 'pdk-content', from: was.pdk_digest, to: now.pdk_digest });
        }
    }
    return out;
}

/** 各环节的过期情况（只含过期的）；config 为 undefined（没有 chips.json / 有错误）= 空 */
export function staleStages(stages: ReadonlyMap<string, StageProcessInfo>, config: ChipsConfig | undefined): Map<string, StaleInfo> {
    const out = new Map<string, StaleInfo>();
    if (!config) {
        return out;
    }
    for (const [id, s] of stages) {
        const changes = s.basis ? processChanges(s.basis, config) : [];
        if (changes.length) {
            out.set(id, { own: true, changes, upstream: [] });
        }
    }
    for (let changed = true; changed;) {
        changed = false;
        for (const [id, s] of stages) {
            const ups = (s.consumed ?? []).filter(u => u !== id && out.has(u)).sort();
            const hit = out.get(id);
            if (ups.length && (!hit || hit.upstream.join() !== ups.join())) {
                out.set(id, { own: hit?.own ?? false, changes: hit?.changes ?? [], upstream: ups });
                changed = true;
            }
        }
    }
    return out;
}
