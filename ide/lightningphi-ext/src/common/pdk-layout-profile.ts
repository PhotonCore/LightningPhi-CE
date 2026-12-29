/**
 * PDK 版图配置（profile）的 TS 读取（CE 设计稿 ce-physical-design-and-pdk-layout.md §3）。
 * 读 pdk-layout-profiles.snapshot.json：accel-dse pic/common/pdk_layout_profiles.json 的逐字节快照（npm run sync:pdk-profiles），
 * 与 Py 读取（scripts/common/pdk_layout_profile.py）同一份内容；这里不手写第二份事实。
 * 只出摘要（芯片框、单元库、可流片线索），不含任何 PDK 文件内容。纯函数，前后端共用。
 */
import * as snapshot from './pdk-layout-profiles.snapshot.json';

export type ProfileVerified = 'repo' | 'doc' | false;

export interface ProfileSource {
    kind?: string;
    ref?: string;
    verified?: ProfileVerified;
}

export interface ProfileSummary {
    kind: string;
    layers_ref: string;
    chip_frame: { required: boolean; default_um: number[] | null; layer: string | null; verified: ProfileVerified };
    /** 光子 PDK：版图里用的光栅耦合器单元；电子 PDK：没有 */
    grating_coupler?: { cell: string; pitch_um: number; verified: ProfileVerified };
    /** 电子 PDK：ORFS 平台名（标准单元库由平台决定）；verified=false 时只表示“登记了名字”，没核对镜像里有没有 */
    pnr_platform?: { name: string; verified: ProfileVerified };
    drc?: { tool: string | null; deck: string | null; signoff: boolean };
}

interface RawEntry {
    kind: string;
    layers_ref: string;
    chip_frame: { layer?: string | null; required: boolean; default_um?: number[] | null; source?: ProfileSource };
    io?: { grating_coupler?: { cell: string; pitch_um: number; source?: ProfileSource } | null };
    pnr?: { platform?: string; source?: ProfileSource };
    drc?: { tool?: string | null; deck?: string | null; signoff?: boolean };
}

const profiles = (): Record<string, RawEntry> => ((snapshot as unknown as { profiles?: Record<string, RawEntry> }).profiles ?? {});
const verifiedOf = (s?: ProfileSource): ProfileVerified => s?.verified === 'repo' || s?.verified === 'doc' ? s.verified : false;

/** 有 profile 的 PDK id（按字母序） */
export function profilePdkIds(): string[] {
    return Object.keys(profiles()).sort();
}

/** 该 PDK 的 profile 摘要；没有条目（含保密 PDK）返回 undefined，不回退到写死值 */
export function profileSummary(pdk: string): ProfileSummary | undefined {
    const e = Object.prototype.hasOwnProperty.call(profiles(), pdk) ? profiles()[pdk] : undefined;
    if (!e) {
        return undefined;
    }
    const out: ProfileSummary = {
        kind: e.kind,
        layers_ref: e.layers_ref,
        chip_frame: { required: e.chip_frame.required, default_um: e.chip_frame.default_um ?? null, layer: e.chip_frame.layer ?? null, verified: verifiedOf(e.chip_frame.source) },
    };
    const gc = e.io?.grating_coupler;
    if (gc) {
        out.grating_coupler = { cell: gc.cell, pitch_um: gc.pitch_um, verified: verifiedOf(gc.source) };
    }
    if (e.pnr?.platform) {
        out.pnr_platform = { name: e.pnr.platform, verified: verifiedOf(e.pnr.source) };
    }
    if (e.drc) {
        out.drc = { tool: e.drc.tool ?? null, deck: e.drc.deck ?? null, signoff: e.drc.signoff === true };
    }
    return out;
}
