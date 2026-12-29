/**
 * 光链路需求项 → 规范键与规范单位的取值（LightningAgent 需求表和需求检查 / 链路 DSE 之间的翻译）。
 * 键 / 别名 / 单位表都来自 photonic-req-map 快照（agentic_req_map.json，A1 单一来源）。
 * 需求检查的预填（browser/simulation/requirements-prefill.ts）与 Send to LightningDSE（requirements-handoff.ts）共用这一份。
 */

import { PHOTONIC_REQ_MAP, ReqMapKey } from './photonic-link-vocab';
import { RequirementItem } from './requirements';

export interface MapKey extends ReqMapKey {
    unit_set?: string;
    aliases?: string[];
}

export const PHOTONIC_KEYS = PHOTONIC_REQ_MAP.keys as Record<string, MapKey>;
const UNITS = (PHOTONIC_REQ_MAP as unknown as { units: Record<string, Record<string, number>> }).units;

const ALIASES = new Map<string, string>();
for (const [key, k] of Object.entries(PHOTONIC_KEYS)) {
    ALIASES.set(key, key);
    (k.aliases ?? []).forEach(a => ALIASES.set(a, key));
}

/** 需求 id（含映射表里登记的别名）对应的规范键；不认识返回 undefined */
export function canonicalKey(id: string): string | undefined {
    return ALIASES.get(id.trim().toLowerCase());
}

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** 需求表里的比较符与映射表规定的比较符是否同向（max 键收 <= / <，min 键收 >= / >，等式键收 = / ≈；没写比较符按 =） */
export function opFits(want: string | null | undefined, op: string | undefined): boolean {
    const o = op ?? '=';
    if (o === '=' || o === '≈') {
        return true;
    }
    return want === '<=' ? o === '<=' || o === '<' : want === '>=' ? o === '>=' || o === '>' : false;
}

export type Taken = { value: number | string } | { why: string };

/** 一项的值换成规范单位（不看比较符）；做不到时给出原因 */
export function convertValue(key: MapKey, item: RequirementItem): Taken {
    const v = item.value;
    if (key.type === 'enum') {
        const found = typeof v === 'string' ? Object.entries(key.values ?? {}).find(([name, aliases]) => norm(name) === norm(v) || aliases.includes(norm(v)))?.[0] : undefined;
        return found ? { value: found } : { why: 'value' };
    }
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    if (!isFinite(n)) {
        return { why: 'value' };
    }
    const unit = (item.unit ?? '').trim();
    const factor = unit === '' ? 1 : UNITS[key.unit_set ?? 'none']?.[unit];
    if (factor === undefined) {
        return { why: `unit ${unit}` };
    }
    const out = Number((n * factor).toPrecision(12));
    return key.type === 'int' && !Number.isInteger(out) ? { why: 'value' } : { value: out };
}

/** 一条已确认的需求 → 需求检查的一个取值（换成规范单位）；比较符与映射表不同向时不取 */
export function takeValue(key: MapKey, item: RequirementItem): Taken {
    return opFits(key.op, item.op) ? convertValue(key, item) : { why: `comparison ${item.op}` };
}
