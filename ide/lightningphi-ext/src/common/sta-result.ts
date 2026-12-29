/**
 * 静态时序结果 sta.json（accel-dse scripts/Netlist/sta_json.py 写出，schema 1）的读取与展示用的纯函数。
 * 前台只读这份 JSON，不解析 OpenSTA 的文本报告；没有的字段显示为没有，不补 0。
 */

export interface StaStage {
    pin: string;
    instance: string | null;
    cell: string | null;
    port: boolean;
    edge: 'rise' | 'fall';
    delay_ns: number;
    arrival_ns: number;
    x_um: number | null;
    y_um: number | null;
}

export interface StaPath {
    rank: number;
    kind: 'setup' | 'hold';
    startpoint: string;
    endpoint: string;
    start_clock?: string | null;
    end_clock?: string | null;
    group?: string;
    slack_ns: number;
    met: boolean;
    delay_ns: number | null;
    arrival_ns?: number;
    required_ns?: number;
    stages: StaStage[];
}

export interface StaClock {
    name: string;
    period_ns: number;
    setup_worst_slack_ns: number | null;
    hold_worst_slack_ns: number | null;
    fmax_mhz: number | null;
}

export interface StaSide {
    wns_ns: number;
    tns_ns?: number | null;
    worst_slack_ns: number;
    min_period_ns?: number | null;
    fmax_mhz?: number | null;
    critical_clock?: string | null;
}

export interface StaOk {
    status: 'ok';
    stage: string;
    pdk: string;
    corner?: string | null;
    /** 实际用的工艺角的条件（PDK 描述里的温度 / 电压 / liberty 文件名）；旧结果没有 */
    corner_info?: { temp_c?: number | null; vdd?: number | null; liberty?: string | null } | null;
    params: Record<string, unknown>;
    setup: StaSide;
    hold: StaSide | null;
    clocks: StaClock[];
    paths: { setup: StaPath[]; hold: StaPath[] };
    coordinates: boolean;
    report?: string | null;
}

export interface StaUnavailable {
    status: 'unavailable';
    stage: string;
    reason: string;
    corner?: string | null;
    params?: Record<string, unknown> | null;
}

export type StaResult = StaOk | StaUnavailable;

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** 解析 sta.json 文本。不是 schema 1 的结果或缺必需字段时抛出带原因的 Error（界面原样显示，不当成“没有时序结果”） */
export function parseSta(text: string): StaResult {
    let d: unknown;
    try {
        d = JSON.parse(text);
    } catch (e) {
        throw new Error(`not valid JSON (${e instanceof Error ? e.message : String(e)})`);
    }
    if (!isObj(d) || d.schema !== 1) {
        throw new Error(`unsupported schema ${isObj(d) ? JSON.stringify(d.schema) : 'none'} (expected 1)`);
    }
    const stage = typeof d.stage === 'string' ? d.stage : '';
    if (d.status === 'unavailable') {
        return { status: 'unavailable', stage, reason: typeof d.reason === 'string' && d.reason ? d.reason : 'no reason given',
            corner: typeof d.corner === 'string' ? d.corner : null, params: isObj(d.params) ? d.params : null };
    }
    const setup = d.setup;
    if (d.status !== 'ok' || !isObj(setup) || !isNum(setup.wns_ns) || !isNum(setup.worst_slack_ns) || !isObj(d.paths) || !Array.isArray(d.clocks)) {
        throw new Error('missing setup result, clocks or paths');
    }
    const paths = d.paths as Record<string, unknown>;
    for (const k of ['setup', 'hold']) {
        if (!Array.isArray(paths[k])) {
            throw new Error(`paths.${k} is not a list`);
        }
    }
    return d as unknown as StaOk;
}

/** 工艺角的显示文字：`tt (25 °C, 5 V)`；没有条件时只显示名字，没有名字显示破折号 */
export function cornerLabel(corner: string | null | undefined, info?: StaOk['corner_info']): string {
    if (!corner) {
        return '—';
    }
    const cond = [isNum(info?.temp_c) ? `${info!.temp_c} °C` : '', isNum(info?.vdd) ? `${info!.vdd} V` : ''].filter(Boolean).join(', ');
    return cond ? `${corner} (${cond})` : corner;
}

/** 数值显示：保留 3 位小数；没有的值显示 “—”，不显示 0 */
export function fmtNs(v: number | null | undefined): string {
    return isNum(v) ? v.toFixed(3) : '—';
}

export function fmtMhz(v: number | null | undefined): string {
    return isNum(v) ? v.toFixed(1) : '—';
}

/** 一侧（setup / hold）的结论：最差 slack ≥ 0 满足，否则不满足 */
export function sideMet(side: Pick<StaSide, 'worst_slack_ns'> | null | undefined): boolean | undefined {
    return side ? side.worst_slack_ns >= 0 : undefined;
}

export function pathLabel(p: StaPath): string {
    return `${p.kind} #${p.rank}: ${p.startpoint} → ${p.endpoint}`;
}

/** 路径在 Layout 里能标出的点：有坐标的逐级实例，相邻同一实例合并 */
export function pathPoints(p: StaPath): Array<{ name: string; cell: string | null; x: number; y: number; arrival_ns: number }> {
    const out: Array<{ name: string; cell: string | null; x: number; y: number; arrival_ns: number }> = [];
    for (const s of p.stages) {
        if (!isNum(s.x_um) || !isNum(s.y_um)) {
            continue;
        }
        const name = s.instance ?? s.pin;
        if (out.length && out[out.length - 1].name === name) {
            out[out.length - 1].arrival_ns = s.arrival_ns;
            continue;
        }
        out.push({ name, cell: s.cell, x: s.x_um, y: s.y_um, arrival_ns: s.arrival_ns });
    }
    return out;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = (v: number) => String(Math.round(v * 1000) / 1000);
/** 标记框边长（µm）：sta.json 只给实例中心点，所以标出的是中心点处的小框，不是单元外形 */
export const MARKER_SIZE_UM = 1;

/**
 * 一条路径的 KLayout 报告库（.lyrdb）：路径上每个有坐标的实例一个小框（带名字、单元、累计时间），再加一条按顺序连起来的折线。
 * 一个文件一条路径：Layout 查看器每次只显示被点的那条。没有任何坐标时返回 undefined（调用方说明原因，不生成空文件）
 */
export function staPathLyrdb(p: StaPath, topCell: string): string | undefined {
    const pts = pathPoints(p);
    if (!pts.length) {
        return undefined;
    }
    // KLayout reads the item's category as a path: only identifier-like names (no spaces, '#', '-') are accepted; the readable text is the description
    const cat = `${p.kind}_${p.rank}`;
    const h = MARKER_SIZE_UM / 2;
    const items = pts.map(q => `<item><tags/><category>${esc(cat)}</category><cell>${esc(topCell)}</cell><visited>false</visited><multiplicity>1</multiplicity><image/><values>`
        + `<value>text: ${esc(JSON.stringify(`${q.name}${q.cell ? ` (${q.cell})` : ''} @ ${num(q.arrival_ns)} ns`))}</value>`
        + `<value>box: (${num(q.x - h)},${num(q.y - h)};${num(q.x + h)},${num(q.y + h)})</value></values></item>`);
    if (pts.length > 1) {
        items.push(`<item><tags/><category>${esc(cat)}</category><cell>${esc(topCell)}</cell><visited>false</visited><multiplicity>1</multiplicity><image/><values>`
            + `<value>path: (${pts.map(q => `${num(q.x)},${num(q.y)}`).join(';')}) w=${MARKER_SIZE_UM / 5} bx=0 ex=0 r=false</value></values></item>`);
    }
    return `<?xml version="1.0" encoding="utf-8"?>\n<report-database>\n <description>${esc(pathLabel(p))} (slack ${fmtNs(p.slack_ns)} ns)</description>\n`
        + ` <original-file/>\n <generator>LightningPhi STA</generator>\n <top-cell>${esc(topCell)}</top-cell>\n <tags/>\n`
        + ` <categories><category><name>${esc(cat)}</name><description>${esc(pathLabel(p))}: slack ${fmtNs(p.slack_ns)} ns</description><categories/></category></categories>\n`
        + ` <cells><cell><name>${esc(topCell)}</name><variant/><references/></cell></cells>\n <items>\n${items.join('\n')}\n </items>\n</report-database>\n`;
}

/** 路径 lyrdb 的文件名（环节目录下） */
export function staLyrdbName(p: Pick<StaPath, 'kind' | 'rank'>): string {
    return `sta_${p.kind}_${p.rank}.lyrdb`;
}
