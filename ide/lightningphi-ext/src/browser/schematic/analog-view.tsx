import * as React from 'react';
import { nls } from '@theia/core/lib/common/nls';
import { Prim, pathD, railPrims, shortDetail } from './analog-symbols';
import { Cluster } from './analog-layout';
import { RNode } from './schematic-graph';

export interface ClusterViewProps {
    n: RNode;
    /** 选中的部分器件名 */
    selectedPart: string | undefined;
    selected: boolean;
    onSelect(part: string | undefined): (e: React.MouseEvent) => void;
}

function PrimView({ p }: { p: Prim }): React.ReactElement {
    return p.t === 'circle'
        ? <circle cx={p.x} cy={p.y} r={p.r} className={p.fill ? 'lf-sch-fill' : undefined} />
        : <path d={pathD(p)} className={p.fill ? 'lf-sch-fill' : undefined} />;
}

const groupCaption = (c: Cluster): string => c.kind === 'diffpair'
    ? nls.localize('lightningflow/schematic/diffPair', 'diff pair')
    : nls.localize('lightningflow/schematic/mirror', 'mirror');

/** 一个簇：器件符号、簇内连线、电源 / 地短线；坐标是簇坐标，整体平移到块的位置 */
export function ClusterView(props: ClusterViewProps): React.ReactElement {
    const { n, selected, selectedPart } = props;
    const c = n.cluster!;
    return <g className={`lf-sch-cluster ${selected ? 'lf-sch-selected' : ''}`} transform={`translate(${n.x},${n.y})`}
        data-testid='schematic-cluster' data-cluster-kind={c.kind} data-cluster-id={c.id}>
        {c.group && <g data-testid='schematic-group' data-group-kind={c.group.kind}>
            <rect x={1} y={1} width={c.w - 2} height={c.h - 2} rx={6} className='lf-sch-group'>
                <title>{groupCaption(c)}</title></rect>
            <text x={5} y={c.h - 4} className='lf-sch-sub'>{groupCaption(c)}</text>
        </g>}
        {c.wires.map((w, i) => <path key={i} className='lf-sch-edge' d={w.map((p, j) => `${j ? 'L' : 'M'}${p.x},${p.y}`).join(' ')} />)}
        {c.dots.map((d, i) => <circle key={i} cx={d.x} cy={d.y} r={2.4} className='lf-sch-dot' />)}
        {c.parts.map(part => <g key={part.inst}
            className={`lf-sch-part ${selectedPart === part.inst ? 'lf-sch-selected' : ''}`}
            data-testid='schematic-device' data-inst={part.inst} data-symbol={part.symbol}
            transform={`translate(${part.x},${part.y})`} onMouseUp={props.onSelect(part.inst)}>
            <rect x={0} y={0} width={part.w} height={part.h} className='lf-sch-part-hit'><title>{part.title}</title></rect>
            {part.shape.prims.map((p, i) => <PrimView key={i} p={p} />)}
            <text x={part.shape.label.x} y={part.shape.label.name} textAnchor={part.shape.label.anchor} className='lf-sch-label'>{part.name}</text>
            {part.detail && <text x={part.shape.label.x} y={part.shape.label.detail} textAnchor={part.shape.label.anchor} className='lf-sch-sub'>
                {shortDetail(part.detail)}</text>}
            {Object.entries(part.pins).map(([pin, pp]) => {
                if (!pp.supply) {
                    return undefined;
                }
                const r = railPrims({ x: pp.x, y: pp.y }, pp.side, pp.supply);
                return <g key={pin} data-testid='schematic-supply' data-net={pp.net} data-kind={pp.supply} className='lf-sch-supply'
                    transform={`translate(${-part.x},${-part.y})`}>
                    {r.prims.map((p, i) => <PrimView key={i} p={p} />)}
                    <text x={r.text.x} y={r.text.y} textAnchor={r.text.anchor}>{pp.net}</text>
                </g>;
            })}
        </g>)}
    </g>;
}
