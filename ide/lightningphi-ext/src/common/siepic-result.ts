/**
 * SiEPIC EBeam 四个环节（siepic_drc / siepic_verify / siepic_netlist / siepic_sim）的结果读取（设计稿 pdk-selection-and-siepic.md §5.2 / §5.3）。
 * 纯函数，不依赖 Theia：Layout（DRC 入口）与 Simulation（环节结果、S 参数曲线）共用。字段名取自环节写出的 stage.json metrics 与 drc.json / sparams.json，只读。
 */
import type { StageRead } from './run-stage';

export const SIEPIC_PDK = 'siepic-ebeam';
export const SIEPIC_DRC_STAGE = 'siepic_drc';
export const SIEPIC_SIM_STAGE = 'siepic_sim';
export const SIEPIC_STAGES: readonly string[] = [SIEPIC_DRC_STAGE, 'siepic_verify', 'siepic_netlist', SIEPIC_SIM_STAGE];

/** 环节目录里 siepic_drc 的两个产物 */
export const SIEPIC_DRC_JSON = 'drc.json';
export const SIEPIC_DRC_LYRDB = 'drc.lyrdb';

export interface SiepicRuleCount {
    rule: string;
    count: number;
    description?: string;
}

export interface SiepicDrcRecord {
    total: number;
    byRule: SiepicRuleCount[];
    rulesTotal?: number;
    topCell?: string;
    /** 检查的版图内容的 sha256（环节写的 input_sha256） */
    inputSha256?: string;
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const num = (x: unknown): number | undefined => typeof x === 'number' && Number.isFinite(x) ? x : undefined;

/** 解析 siepic_drc 的 drc.json；形状不对返回 undefined（不当作 0 个违规） */
export function parseSiepicDrc(text: string): SiepicDrcRecord | undefined {
    let v: unknown;
    try {
        v = JSON.parse(text);
    } catch {
        return undefined;
    }
    if (!isRecord(v) || !Number.isInteger(v.violations_total) || (v.violations_total as number) < 0 || !Array.isArray(v.by_rule)) {
        return undefined;
    }
    const byRule = v.by_rule.filter(isRecord).filter(r => typeof r.rule === 'string').map((r): SiepicRuleCount => ({
        rule: r.rule as string, count: num(r.count) ?? 0, description: typeof r.description === 'string' ? r.description : undefined,
    }));
    return {
        total: v.violations_total as number, byRule, rulesTotal: num(v.rules_total),
        topCell: typeof v.top_cell === 'string' ? v.top_cell : undefined,
        inputSha256: typeof v.input_sha256 === 'string' ? v.input_sha256 : undefined,
    };
}

export type SiepicTone = 'good' | 'bad' | 'none';

/** 环节结果的一行摘要（Simulation 状态列）；stage 不是这四个、stage.json 不可读或没有 metrics.verdict（没跑完 / 失败）时 undefined */
export type SiepicSummary =
    | { stage: 'siepic_drc'; tone: SiepicTone; violations: number; rules: string[] }
    | { stage: 'siepic_verify'; tone: SiepicTone; errors: number; components: number; connected: boolean }
    | { stage: 'siepic_netlist'; tone: SiepicTone; components: number; nets: number; wgLengthUm: number; offProcess: string[] }
    | { stage: 'siepic_sim'; tone: SiepicTone; points: number; rangeNm: [number, number] | undefined; ports: number };

export function siepicSummary(stage: string, read: StageRead): SiepicSummary | undefined {
    if (!SIEPIC_STAGES.includes(stage) || !read || 'unreadable' in read || read.status !== 'ok') {
        return undefined;
    }
    const m = read.metrics;
    if (!m || typeof m.verdict !== 'string') {
        return undefined;
    }
    const tone: SiepicTone = m.verdict === 'pass' ? 'good' : m.verdict === 'fail' ? 'bad' : 'none';
    switch (stage) {
        case 'siepic_drc': {
            const v = num(m.violations_total);
            const rules = Array.isArray(m.by_rule) ? m.by_rule.filter(isRecord).filter(r => typeof r.rule === 'string' && (num(r.count) ?? 0) > 0).map(r => `${r.rule}: ${num(r.count)}`) : [];
            return v === undefined ? undefined : { stage, tone, violations: v, rules };
        }
        case 'siepic_verify': {
            const e = num(m.errors_total), c = num(m.components);
            return e === undefined || c === undefined ? undefined : { stage, tone, errors: e, components: c, connected: m.connectivity_ok === true };
        }
        case 'siepic_netlist': {
            const c = num(m.n_components), n = num(m.n_nets), l = num(m.total_wg_length_um);
            return c === undefined || n === undefined || l === undefined ? undefined
                : { stage, tone, components: c, nets: n, wgLengthUm: l, offProcess: Array.isArray(m.offprocess_components) ? m.offprocess_components.filter((x): x is string => typeof x === 'string') : [] };
        }
        default: {
            const p = num(m.n_points), q = num(m.n_ports);
            const r = Array.isArray(m.wavelength_range_nm) && m.wavelength_range_nm.length === 2 && m.wavelength_range_nm.every(x => num(x) !== undefined) ? m.wavelength_range_nm as [number, number] : undefined;
            return p === undefined || q === undefined ? undefined : { stage: 'siepic_sim', tone, points: p, rangeNm: r, ports: q };
        }
    }
}

export interface SparamsSeries {
    label: string;
    points: Array<[number, number]>;
}

export interface SparamsChart {
    xLabel: string;
    yLabel: string;
    series: SparamsSeries[];
}

/** siepic_sim 的 sparams.json（schema siepic_sparams/1）→ 曲线：每个端口对一条，横轴波长（nm），纵轴传输（dB）；形状不对抛错，界面显示原因 */
export function buildSparamsChart(text: string): SparamsChart {
    let v: unknown;
    try {
        v = JSON.parse(text);
    } catch (e) {
        throw new Error(`sparams.json is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!isRecord(v) || !Array.isArray(v.wavelength_nm) || !isRecord(v.pairs)) {
        throw new Error('sparams.json: expected wavelength_nm[] and pairs{}');
    }
    const lam = v.wavelength_nm as unknown[];
    const series: SparamsSeries[] = [];
    for (const [key, p] of Object.entries(v.pairs)) {
        if (!isRecord(p) || !Array.isArray(p.t_db) || p.t_db.length !== lam.length) {
            throw new Error(`sparams.json: pair ${key} has no t_db matching wavelength_nm`);
        }
        const points: Array<[number, number]> = [];
        lam.forEach((x, i) => {
            const y = (p.t_db as unknown[])[i];
            if (typeof x === 'number' && typeof y === 'number') {
                points.push([x, y]);
            }
        });
        series.push({ label: `S${num(p.i) ?? '?'}${num(p.j) ?? '?'}`, points });
    }
    return { xLabel: 'Wavelength (nm)', yLabel: 'Transmission (dB)', series };
}
