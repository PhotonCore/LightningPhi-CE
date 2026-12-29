/**
 * 混合结构：链路含所选光子 PDK 不含的器件（典型：siepic-ebeam 没有 PN 调制器与光电探测器）时，
 * 允许“PDK 里有的器件用所选 PDK、没有的用理论模型（ring_flow，基于 gdsfactory 通用工艺）”，但必须经用户确认，且结果不可流片。
 * 纯函数，前后端共用。判定只看能力表（devices[*].available）与本次需要的器件集合之差。
 */
import { nls } from '@theia/core/lib/common/nls';
import { PdkCapability } from './pdk-capabilities';

/** 理论模型所在的 PDK 条目（只读它的 devices 判定“理论模型有没有这个器件”） */
export const THEORY_PDK = 'gdsfactory-generic';
export const THEORY_SOURCE = 'theory:ring_flow';
/** 选择框里可勾选的器件；缺省需要的是调制器与探测器（光链路必有），加热器按需求勾选 */
export const SELECTABLE_DEVICES = ['pn_modulator', 'photodetector', 'heater'] as const;
export const DEFAULT_REQUIRED_DEVICES: readonly string[] = ['pn_modulator', 'photodetector'];

export interface HybridPlan {
    /** 所选 PDK 没有、改用理论模型的器件（有序） */
    theory: string[];
    /** 所选 PDK 没有、理论模型也没有的器件：不允许 */
    unsupported: string[];
    /** 每个需要的器件来自哪里：PDK id 或 theory:ring_flow */
    sources: Record<string, string>;
}

export function planHybrid(cap: PdkCapability, required: readonly string[], theoryCap: PdkCapability | undefined): HybridPlan {
    const plan: HybridPlan = { theory: [], unsupported: [], sources: {} };
    if (cap.id === THEORY_PDK || !cap.kinds.includes('pic')) {
        return plan;
    }
    for (const d of [...new Set(required)].sort()) {
        if (cap.devices[d]?.available) {
            plan.sources[d] = cap.id;
        } else if (theoryCap?.devices[d]?.available) {
            plan.theory.push(d);
            plan.sources[d] = THEORY_SOURCE;
        } else {
            plan.unsupported.push(d);
        }
    }
    return plan;
}

export function deviceLabel(d: string): string {
    switch (d) {
        case 'pn_modulator': return nls.localize('lightningflow/hybrid/devModulator', 'PN modulator');
        case 'photodetector': return nls.localize('lightningflow/hybrid/devDetector', 'photodetector');
        case 'heater': return nls.localize('lightningflow/hybrid/devHeater', 'heater');
        case 'waveguide': return nls.localize('lightningflow/hybrid/devWaveguide', 'waveguide');
        case 'ring_resonator': return nls.localize('lightningflow/hybrid/devRing', 'ring resonator');
        default: return d;
    }
}

const list = (ds: readonly string[]): string => ds.map(deviceLabel).join(', ');

/** 警告全文：缺哪些器件、由理论模型代替、仅用于系统级仿真、不可流片 */
export function hybridWarning(pdk: string, theory: readonly string[]): string {
    return nls.localize('lightningflow/hybrid/warning',
        '{0} has no {1}. In a hybrid structure these devices are theory models (ring_flow, generic 220 nm SOI) and the rest uses {0}. The hybrid is for system-level simulation only and cannot be taped out.',
        pdk, list(theory));
}

export function hybridBadgeTip(theory: readonly string[]): string {
    return nls.localize('lightningflow/hybrid/badgeTip', 'Hybrid: {0} are theory models; the rest uses the selected PDK. System-level simulation only, cannot be taped out.', list(theory));
}

export function unsupportedText(pdk: string, devs: readonly string[]): string {
    return nls.localize('lightningflow/hybrid/unsupported', '{0} has no {1}, and no theory model covers it either; this selection is not allowed.', pdk, list(devs));
}

export const hybridFlag = (): string => nls.localize('lightningflow/hybrid/flag', 'Hybrid');
export const HYBRID_PRODUCT_MARK = 'Hybrid: active devices are theory models, not fabricable';

export const hybridConfirmTitle = (): string => nls.localize('lightningflow/hybrid/confirmTitle', 'Hybrid structure');
export const hybridUseAnyway = (): string => nls.localize('lightningflow/hybrid/useAnyway', 'Use anyway');
export const hybridRequiredLabel = (): string => nls.localize('lightningflow/hybrid/required', 'Link needs');

/** 运行页 / 环节结果 / 报告 / 版图旁的标识文字（界面语言随 nls；后端 hybrid_notice 只作悬停补充） */
export const hybridStageMark = (): string => nls.localize('lightningflow/hybrid/stageMark', 'Hybrid: active devices are theory models, not fabricable');
export const hybridShortMark = (): string => nls.localize('lightningflow/hybrid/shortMark', 'Hybrid · not fabricable');
