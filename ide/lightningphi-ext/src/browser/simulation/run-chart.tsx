import * as React from 'react';
import { nls } from '@theia/core/lib/common/nls';
import { SERIES_COLORS, formatTick, niceTicks } from '../charts/chart-style';
import { ChartData } from './run-artifacts';

const W = 640;
const H = 300;
const PAD = { l: 56, r: 16, t: 12, b: 38 };

/** 谱图 / BER 曲线（每条曲线一种颜色）和眼图（所有 trace 叠在一起）共用的折线图；BER 的纵轴是对数 */
export function RunChart(props: { data: ChartData }): React.ReactElement {
    const { data } = props;
    const eye = data.kind === 'eye';
    const usable = data.series.map(s => ({ ...s, points: data.yLog ? s.points.filter(p => p[1] > 0) : s.points }));
    const pts = usable.flatMap(s => s.points);
    if (!pts.length) {
        return <div className='lf-muted'>{nls.localize('lightningflow/simulation/chartEmpty', 'The data file has no plottable points.')}</div>;
    }
    const ty = (v: number) => data.yLog ? Math.log10(v) : v;
    let x0 = Math.min(...pts.map(p => p[0])), x1 = Math.max(...pts.map(p => p[0]));
    let y0 = Math.min(...pts.map(p => ty(p[1]))), y1 = Math.max(...pts.map(p => ty(p[1])));
    if (x1 === x0) { x0 -= 1; x1 += 1; }
    if (y1 === y0) { y0 -= 1; y1 += 1; }
    if (data.yLog) {
        y0 = Math.floor(y0);
        y1 = Math.ceil(y1);
    } else {
        const m = (y1 - y0) * 0.05;
        y0 -= m;
        y1 += m;
    }
    const x = (v: number) => PAD.l + (W - PAD.l - PAD.r) * (v - x0) / (x1 - x0);
    const y = (v: number) => PAD.t + (H - PAD.t - PAD.b) * (1 - (ty(v) - y0) / (y1 - y0));
    const yTicks = data.yLog
        ? Array.from({ length: Math.min(y1 - y0, 12) + 1 }, (_, i) => y0 + i * Math.max(1, Math.ceil((y1 - y0) / 12)))
            .filter(e => e <= y1).map(e => ({ at: e, label: `1e${e}` }))
        : niceTicks(y0, y1).map(v => ({ at: v, label: formatTick(v) }));
    const py = (at: number) => PAD.t + (H - PAD.t - PAD.b) * (1 - (at - y0) / (y1 - y0));
    const path = (points: Array<[number, number]>) => points.map((p, k) => `${k ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('');
    return <div>
        {!eye && usable.length > 1 && <div className='lf-pds-legend'>
            {usable.map((s, k) => <span key={s.label}><i className='lf-pds-swatch' style={{ background: SERIES_COLORS[k % SERIES_COLORS.length] }} />{s.label}</span>)}
        </div>}
        <svg className='lf-pds-chart' viewBox={`0 0 ${W} ${H}`} width={W} height={H} style={{ width: '100%', height: 'auto' }}>
            {yTicks.map(t => <g key={t.at}>
                <line x1={PAD.l} x2={W - PAD.r} y1={py(t.at)} y2={py(t.at)} className='lf-pds-grid' />
                <text x={PAD.l - 6} y={py(t.at) + 3} textAnchor='end' className='lf-pds-axis'>{t.label}</text>
            </g>)}
            {niceTicks(x0, x1).map(v => <text key={v} x={x(v)} y={H - 22} textAnchor='middle' className='lf-pds-axis'>{formatTick(v)}</text>)}
            <text x={(W + PAD.l) / 2} y={H - 6} textAnchor='middle' className='lf-pds-axis'>{data.xLabel}</text>
            <text transform={`translate(12 ${(H - PAD.b) / 2}) rotate(-90)`} textAnchor='middle' className='lf-pds-axis'>{data.yLabel}</text>
            {usable.map((s, k) => <path key={s.label} d={path(s.points)} className='lf-pds-series'
                stroke={SERIES_COLORS[(eye ? 0 : k) % SERIES_COLORS.length]} strokeOpacity={eye ? 0.35 : 1} />)}
        </svg>
    </div>;
}
