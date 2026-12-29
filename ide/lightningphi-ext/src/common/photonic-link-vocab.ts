/**
 * 光子需求键映射表（键名 / 类型 / 比较 / 单位 / 用户用语）。
 * 基础快照 photonic-req-map.snapshot.json 只含器件级的最小键集，由 `npm run sync:req-map` 从 accel-dse 的映射表机械生成；
 * 商业侧另有完整快照 photonic-req-map.full.snapshot.json（含链路级键，同一个脚本生成，不导出）：在场时整体取代基础快照。
 * 链路级键词汇表的提示词与抽取细则在 photonic-link-vocab-pro.ts。
 */

import * as baseSnapshot from './photonic-req-map.snapshot.json';
import { isMissingModule } from './optional-module';

let snapshot: unknown = baseSnapshot;
try {
    // 必须是 try 块里直接写的 require("字面量")：esbuild 只对这种写法放行缺失的模块（见 optional-module.ts）
    snapshot = require('./photonic-req-map.full.snapshot.json');
} catch (e) {
    if (!isMissingModule(e, 'photonic-req-map.full.snapshot')) {
        throw e;
    }
}

export interface ReqMapKey {
    role: string;
    type: string;
    op: string | null;
    unit?: string;
    values?: Record<string, string[]>;
    terms?: string[];
}

export interface ReqMap {
    keys: Record<string, ReqMapKey>;
}

export const PHOTONIC_REQ_MAP = snapshot as ReqMap;
