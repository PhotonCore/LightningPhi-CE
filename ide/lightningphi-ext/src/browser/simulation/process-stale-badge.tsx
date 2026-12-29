import * as React from 'react';
import { StaleInfo } from '../../common/process-stale';
import { staleLabel, staleReason } from './process-stale-model';

/** “Process changed — result is stale” 标记；环节行、Timing 摘要、Layout 提示条共用（与 Floorplan 的 pnr 过期提示同一外观） */
export function ProcessStaleBadge(props: { info: StaleInfo; where: string }): React.ReactElement {
    const why = staleReason(props.info);
    return <div className='lf-warn lf-process-stale' data-testid='process-stale' data-where={props.where} title={why}>
        <span className='codicon codicon-warning' /> {staleLabel()}{why && <span className='lf-muted'> — {why}</span>}</div>;
}
