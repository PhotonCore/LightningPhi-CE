/**
 * 电子 floorplan（`pnr --until floorplan`，dse docs/pnr-floorplan.md）的类型与纯函数。
 * 数值只读 `<运行>/floorplan/floorplan.json`（schema floorplan/1）；前台不解析 ORFS 报告，也不自己算面积或利用率。
 */
export const FLOORPLAN_FILE = 'floorplan/floorplan.json';
export const FLOORPLAN_STAGE_FILE = 'floorplan/stage.json';
export const PNR_STAGE_FILE = 'pnr/stage.json';
export const FLOORPLAN_UNTIL_ARG = '--until floorplan';

export interface PnrRect {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
}

/** floorplan.json（schema floorplan/1）里界面用到的部分 */
export interface PnrFloorplanDoc {
    schema: string;
    top: string;
    pdk: string;
    params: Record<string, unknown>;
    die: PnrRect;
    core: PnrRect;
    rows: { count: number; site?: string; height_um?: number };
    io_pins: Array<{ name: string; direction?: string; x0: number; y0: number; x1: number; y1: number }>;
    area: { design_um2?: number; core_um2?: number; utilization_pct?: number; instance_count?: number };
    orfs_check?: { match: boolean | null; design_area_um2?: number | null; utilization_pct?: number | null };
    floorplan_digest: string;
}

/** 完整 pnr 结论相对当前 floorplan 的状态：none = 还没有完整 pnr 结论；current = 基于当前 floorplan；stale = floorplan 变了、结论过期 */
export type PnrConclusion = 'none' | 'current' | 'stale';

export const rectW = (r: PnrRect): number => Math.round((r.x1 - r.x0) * 1000) / 1000;
export const rectH = (r: PnrRect): number => Math.round((r.y1 - r.y0) * 1000) / 1000;
export const rectArea = (r: PnrRect): number => Math.round(rectW(r) * rectH(r) * 1000) / 1000;

/** 读 floorplan.json 的文本；不合格返回原因（界面原样显示，不猜） */
export function parseFloorplan(text: string): { doc?: PnrFloorplanDoc; error?: string } {
    let d: Partial<PnrFloorplanDoc>;
    try {
        d = JSON.parse(text);
    } catch (e) {
        return { error: `floorplan.json: ${e instanceof Error ? e.message : e}` };
    }
    if (d?.schema !== 'floorplan/1') {
        return { error: `floorplan.json: unsupported schema ${JSON.stringify(d?.schema)}` };
    }
    const rect = (r: unknown): boolean => !!r && ['x0', 'y0', 'x1', 'y1'].every(k => typeof (r as Record<string, unknown>)[k] === 'number');
    if (!rect(d.die) || !rect(d.core) || typeof d.floorplan_digest !== 'string') {
        return { error: 'floorplan.json: die / core / floorplan_digest missing' };
    }
    return { doc: d as PnrFloorplanDoc };
}

/** 完整 pnr 的 stage.json（<运行>/pnr/stage.json）相对 floorplan 的结论状态 */
export function conclusionOf(doc: PnrFloorplanDoc | undefined, pnrStageText: string | undefined): PnrConclusion {
    if (!doc || !pnrStageText) {
        return 'none';
    }
    try {
        const st = JSON.parse(pnrStageText) as { status?: string; metrics?: { floorplan_digest?: string } };
        const rec = st.status === 'ok' ? st.metrics?.floorplan_digest : undefined;
        return !rec ? 'none' : rec === doc.floorplan_digest ? 'current' : 'stale';
    } catch {
        return 'none';
    }
}

/** 环节命令后面接 `--until floorplan`：只到 floorplan 停（环节记在 <运行>/floorplan/，不覆盖 pnr 的结论） */
export function floorplanCommand(base: string): string {
    return `${base} ${FLOORPLAN_UNTIL_ARG}`;
}

/** 参数里“只和几何有关”的项（给界面摘要用）；die_area 给了就是它们 */
export function paramSummary(p: Record<string, unknown>): string {
    const parts: string[] = [];
    if (typeof p.die_area === 'string') {
        parts.push(`die ${p.die_area}`, `core ${p.core_area}`);
    } else {
        if (p.utilization !== undefined) {
            parts.push(`utilization ${p.utilization}%`);
        }
        if (p.aspect_ratio !== undefined) {
            parts.push(`aspect ${p.aspect_ratio}`);
        }
        if (p.core_margin_um !== undefined) {
            parts.push(`margin ${p.core_margin_um} µm`);
        }
    }
    if (p.io_placement !== undefined) {
        parts.push(`IO ${p.io_placement}`);
    }
    return parts.join(' · ');
}
