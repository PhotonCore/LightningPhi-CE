/**
 * 界面“更换 PDK”的选项模型（纯函数，前后端共用）：每种芯片类别的下拉里列哪些 PDK、每项旁的一行工艺说明与已知限制。
 * 选项只来自后端给的能力表：已装（installed）、类别相容、且表里有条目；已装但能力表缺条目的目录根本不在表里，所以不列。
 * 说明文字：内置 PDK 有中英文两份（nls）；管理员给的保密 PDK 摘要只有它自己写的那一种语言，原样显示。
 * 不含任何 PDK / 模型卡内容。
 */
import { nls } from '@theia/core/lib/common/nls';
import { ChipKind } from './chips';
import { CapLimit, PdkCapability } from './pdk-capabilities';

export const KIND_ORDER: readonly ChipKind[] = ['digital', 'analog', 'pic'];

/** chips.json 不存在 / 没登记某类芯片时，对话框给的缺省芯片名（与需求表确认新芯片时的缺省 paths 一致） */
export const DEFAULT_CHIP_NAMES: Record<ChipKind, string> = { digital: 'eic', analog: 'afe', pic: 'pic' };

export function kindLabel(kind: ChipKind): string {
    switch (kind) {
        case 'digital': return nls.localize('lightningflow/pdkChoice/kindDigital', 'Digital EIC');
        case 'analog': return nls.localize('lightningflow/pdkChoice/kindAnalog', 'Analog front end');
        default: return nls.localize('lightningflow/pdkChoice/kindPic', 'Photonic PIC');
    }
}

/** 内置 PDK 的一行工艺说明（中英文） */
function builtinSummary(id: string): string | undefined {
    switch (id) {
        case 'sky130A': return nls.localize('lightningflow/pdkChoice/sky130A', '130 nm CMOS, open-source; no SiGe HBT');
        case 'gf180mcuD': return nls.localize('lightningflow/pdkChoice/gf180mcuD', '180 nm CMOS, open-source (metal option D); no SiGe HBT');
        case 'ihp-sg13g2': return nls.localize('lightningflow/pdkChoice/ihpSg13g2', '130 nm SiGe BiCMOS, open-source; "bicmos" uses the HBT, "cmos" uses MOS devices only');
        case 'gdsfactory-generic': return nls.localize('lightningflow/pdkChoice/gdsfactoryGeneric', 'Generic 220 nm SOI with theory models; no foundry behind it');
        case 'siepic-ebeam': return nls.localize('lightningflow/pdkChoice/siepicEbeam', '220 nm SOI, electron-beam lithography (SiEPIC EBeam); passive devices and thermal tuning');
        default: return undefined;
    }
}

/** 内置 PDK 的已知限制（中英文）；没有则空 */
function builtinLimits(id: string): string[] {
    switch (id) {
        case 'sky130A':
        case 'gf180mcuD':
            return [nls.localize('lightningflow/pdkChoice/limitNoHbt', 'No HBT: drivers and TIAs that need a bipolar device cannot be built')];
        case 'ihp-sg13g2':
            return [nls.localize('lightningflow/pdkChoice/limitIhp', 'HBT fT 350 GHz / fmax 450 GHz (documented); only the "bicmos" variant has the HBT')];
        case 'gdsfactory-generic':
            return [
                nls.localize('lightningflow/pdkChoice/limitTheory', 'Every device is a theory model (not foundry data)'),
                nls.localize('lightningflow/pdkChoice/limitNoTapeout', 'Simulation only: cannot be taped out'),
            ];
        case 'siepic-ebeam':
            return [nls.localize('lightningflow/pdkChoice/limitEbeam', 'No PN modulator and no photodetector in this process; they stay theory models and are shown as outside the process')];
        default: return [];
    }
}

const limitText = (l: CapLimit): string => `${l.key} ${l.value}${l.unit ? ' ' + l.unit : ''} (${l.kind})`;

export interface PdkChoice {
    id: string;
    /** 一行工艺说明 */
    summary: string;
    /** 已知限制，每条一行 */
    limits: string[];
    variants: Array<{ id: string; note?: string }>;
    fabricable: boolean;
    confidential: boolean;
    /** 登记项的上游使用声明（原文）；没有不出现 */
    notice?: string;
}

export function toChoice(cap: PdkCapability): PdkChoice {
    const builtin = cap.classification === 'public' ? builtinSummary(cap.id) : undefined;
    // 内置 PDK：中英文文本；其余（保密摘要 / 新登记的公开 PDK）：能力表自带的 node / note / limits 原样
    const summary = builtin ?? [cap.node, cap.note].filter(Boolean).join(' — ');
    const limits = cap.classification === 'public' && builtin ? builtinLimits(cap.id) : cap.limits.map(limitText);
    return {
        id: cap.id, summary, limits, fabricable: cap.fabricable, confidential: cap.classification === 'confidential',
        ...cap.notice ? { notice: cap.notice } : {},
        variants: cap.variants.map(v => ({ id: v.id, note: v.note })),
    };
}

/** 一种芯片类别的下拉选项：已装 + 类别相容，按 id 排序 */
export function choicesFor(kind: ChipKind, caps: readonly PdkCapability[]): PdkChoice[] {
    return caps.filter(c => c.installed && c.kinds.includes(kind)).map(toChoice).sort((a, b) => a.id.localeCompare(b.id));
}

/** 能力表里没有任何已装 PDK（对话框显示空状态） */
export function hasAnyInstalled(caps: readonly PdkCapability[]): boolean {
    return caps.some(c => c.installed && c.kinds.length > 0);
}

export function emptyKindText(kind: ChipKind): string {
    return nls.localize('lightningflow/pdkChoice/noneForKind', 'No installed PDK is registered for {0}', kindLabel(kind));
}
