/** 折线图共用的纯件：PDS 的优化曲线 / 谱图和 Simulation 的 Results 折线都从这里取色与刻度 */

/** 曲线颜色（取主题的图表色，缺省用固定值） */
export const SERIES_COLORS = ['var(--theia-charts-blue, #3794ff)', 'var(--theia-charts-orange, #d18616)', 'var(--theia-charts-purple, #a371f7)', 'var(--theia-charts-red, #f14c4c)'];

/** 在 [lo, hi] 里取约 n 个整齐的刻度 */
export function niceTicks(lo: number, hi: number, n = 5): number[] {
    if (!(hi > lo)) {
        return [lo];
    }
    const raw = (hi - lo) / n;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = ([1, 2, 5, 10].find(m => m * mag >= raw) ?? 10) * mag;
    const out: number[] = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) {
        out.push(Number(v.toPrecision(12)));
    }
    return out;
}

/** 刻度标签：很大 / 很小的数用科学计数法，其余最多 6 位有效数字 */
export function formatTick(v: number): string {
    return Math.abs(v) >= 1e5 || (v !== 0 && Math.abs(v) < 1e-3) ? v.toExponential(0) : String(Number(v.toPrecision(6)));
}
