/**
 * 第 1 层面积 / fmax 模型的标定（DSE 仓库）：
 *   arch/<arch>/calib/<口径>.json   系数、fmax 路径上限、有效范围、来源与拟合质量
 *   arch/<arch>/calib/index.json    {"active": "<文件名>"}，当前生效的那份（换了要重编 DSE）
 * 参数出了标定的 valid 范围，DSE 不外推：那一点的 fmax_known = false。
 */

export interface CalibProvenance {
    yosys?: string;
    liberty?: string;
    liberty_sha256?: string;
    abc_effort?: string;
    fmax_source?: string;
    points?: number;
    grid?: string[];
    circuit?: string;
    results?: string;
    date?: string;
    [key: string]: unknown;
}

export interface CalibInfo {
    /** 绝对路径 */
    file: string;
    /** JSON 里的 name，没有时是文件名去掉 .json */
    name: string;
    /** index.json 指定的那份 */
    active: boolean;
    provenance: CalibProvenance;
    /** 面积系数（项名 → µm²） */
    area: Record<string, number>;
    /** 各路径的 fmax 上限（MHz） */
    fmaxCeil: Record<string, number>;
    /** 每个参数标定过的取值 */
    valid: Record<string, Array<number | string | boolean>>;
    quality: { looMeanPct?: number; looMaxPct?: number; spearman?: number };
    notes: string[];
    /** 读不了 / 格式不对 */
    error?: string;
}

/** 约定的标定口径（2026-09-25 起一律 best_timing）；生效标定不是这一档时界面提示 */
export const PREFERRED_ABC_EFFORT = 'best_timing';

/** 把 calib JSON 解析成 CalibInfo（后端读文件后调用） */
export function parseCalib(file: string, raw: unknown, active: boolean): CalibInfo {
    const base = file.split('/').pop()!.replace(/\.json$/, '');
    const d = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const num = (o: unknown): Record<string, number> => Object.fromEntries(Object.entries(o && typeof o === 'object' ? o as object : {})
        .filter(([, v]) => typeof v === 'number') as Array<[string, number]>);
    const info: CalibInfo = {
        file, active,
        name: typeof d.name === 'string' ? d.name : base,
        provenance: d.provenance && typeof d.provenance === 'object' ? d.provenance : {},
        area: num(d.area?.coef_um2),
        fmaxCeil: fmaxTable(d.fmax),
        valid: Object.fromEntries(Object.entries(d.valid && typeof d.valid === 'object' ? d.valid : {}).filter(([, v]) => Array.isArray(v))) as CalibInfo['valid'],
        quality: {
            looMeanPct: typeof d.area?.loo_mean_abs_pct === 'number' ? d.area.loo_mean_abs_pct : undefined,
            looMaxPct: typeof d.area?.loo_max_abs_pct === 'number' ? d.area.loo_max_abs_pct : undefined,
            spearman: typeof d.area?.spearman === 'number' ? d.area.spearman : undefined,
        },
        notes: Array.isArray(d.notes) ? d.notes.filter((n: unknown) => typeof n === 'string') : [],
    };
    if (!Object.keys(info.area).length && !Object.keys(info.fmaxCeil).length) {
        info.error = 'no area.coef_um2 / fmax.ceil_mhz';
    }
    return info;
}

/**
 * fmax 路径上限拍平成一张表。两种格式：
 *   旧（7453b27）：{"ceil_mhz": {"base": 93.79, "prog": 63.83, …}}
 *   新（6c8818e）：{"base_mhz": 93.79, "dims": [{"key": "mac_pipe", "path": "data", "base": 3, "ceil_mhz": {"0": 55.05, …}}, …]}
 *     ——按参数取值查表；拍平成 base、<key>=<取值> 两类项
 */
function fmaxTable(f: any): Record<string, number> {
    if (!f || typeof f !== 'object') {
        return {};
    }
    const out: Record<string, number> = {};
    if (f.ceil_mhz && typeof f.ceil_mhz === 'object') {
        for (const [k, v] of Object.entries(f.ceil_mhz)) {
            if (typeof v === 'number') {
                out[k] = v;
            }
        }
    }
    if (typeof f.base_mhz === 'number') {
        out.base = f.base_mhz;
    }
    for (const dim of Array.isArray(f.dims) ? f.dims : []) {
        if (dim && typeof dim.key === 'string' && dim.ceil_mhz && typeof dim.ceil_mhz === 'object') {
            for (const [v, mhz] of Object.entries(dim.ceil_mhz)) {
                if (typeof mhz === 'number') {
                    out[`${dim.key}=${v}`] = mhz;
                }
            }
        }
    }
    return out;
}

/** fmax 是签核（OpenSTA / OpenROAD）量的，还是综合器估计（ABC stime 等） */
export function fmaxBasis(c: CalibInfo | undefined): 'signoff' | 'estimate' | undefined {
    const s = String(c?.provenance.fmax_source ?? '');
    if (!s) {
        return undefined;
    }
    return /opensta|openroad|sign-?off|签核/i.test(s) ? 'signoff' : 'estimate';
}

/** values 里不在标定 valid 范围内的取值；这个参数标定没管（不在 valid 里）时返回空 */
export function outsideCalib(c: CalibInfo | undefined, param: string, values: Array<number | string | boolean>): Array<number | string | boolean> {
    const ok = c?.valid[param];
    return ok ? values.filter(v => !ok.includes(v)) : [];
}

const round2 = (v: number) => Math.round(v * 100) / 100;

/**
 * 运行结果里没记标定名时，用点里出现过的 fmax 值推断：第 1 层的 fmax 取的就是标定里某条路径的上限，
 * 所以一次运行出现过的 fmax 值都应该是某份标定的 ceil_mhz 里的数。恰好一份对得上才算推断出来。
 */
export function inferCalib(calibs: CalibInfo[], fmaxValues: Iterable<number | null | undefined>): CalibInfo | undefined {
    const seen = new Set<number>();
    for (const v of fmaxValues) {
        if (typeof v === 'number' && isFinite(v)) {
            seen.add(round2(v));
        }
    }
    if (!seen.size) {
        return undefined;
    }
    const hits = calibs.filter(c => {
        const ceil = new Set(Object.values(c.fmaxCeil).map(round2));
        return ceil.size > 0 && [...seen].every(v => ceil.has(v));
    });
    return hits.length === 1 ? hits[0] : undefined;
}

/** 一次运行用的标定：DSE 写了 params.calib 就用它（recorded），否则按 fmax 值推断（inferred） */
export interface RunCalib {
    name: string;
    how: 'recorded' | 'inferred';
    /** 和当前生效的标定是不是同一份 */
    current: boolean;
}

export function runCalib(recorded: string | undefined, calibs: CalibInfo[], fmaxValues: Iterable<number | null | undefined>): RunCalib | undefined {
    const active = calibs.find(c => c.active);
    if (recorded) {
        const name = recorded.replace(/\.json$/, '');
        return { name, how: 'recorded', current: !!active && (active.name === name || active.file.endsWith(`/${name}.json`)) };
    }
    const c = inferCalib(calibs, fmaxValues);
    return c ? { name: c.name, how: 'inferred', current: c.active } : undefined;
}

/**
 * 预测 vs 实测：ui/scripts/calib_check.py 的输出。误差都是 (预测 − 实测) / 实测。
 * 实测按标定的口径取：签核口径是 OpenROAD repair 后面积 + OpenSTA fmax（不布局），其余是综合面积 + 1/ABC stime。
 */
export interface CalibPair {
    measured: number | null;
    predicted: number | null;
    error: number | null;
}

export interface CalibFitPoint {
    /** 网格点名 */
    tag: string;
    /** 结果目录（相对仓库根） */
    dir: string;
    area: CalibPair;
    fmax: CalibPair;
}

export interface CalibDesignPoint {
    /** out/runs/ 下的运行 id */
    run: string;
    design: string;
    top: string;
    finished?: string;
    area: CalibPair;
    fmax: CalibPair;
    /** place 环节的布局后签核（参考，不是标定口径） */
    place: { area?: number; fmax?: number } | null;
    /** 取值不在标定 valid 范围里的参数 */
    outside: Array<{ key: string; value: number | string | boolean; valid: Array<number | string | boolean> }>;
}

export interface CalibCheckEntry {
    file: string;
    name: string;
    basis: 'signoff' | 'abc';
    loo: { mean?: number; max?: number };
    fit: CalibFitPoint[];
    fitError?: string | null;
    designs: CalibDesignPoint[];
}

export interface CalibCheck {
    arch: string;
    active?: string;
    calibs: CalibCheckEntry[];
}
