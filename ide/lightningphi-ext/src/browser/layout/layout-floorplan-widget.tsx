import { ProcessStaleModel } from '../simulation/process-stale-model';
import { ProcessStaleBadge } from '../simulation/process-stale-badge';
import * as React from 'react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { Message } from '@theia/core/lib/browser';
import { EmptyState, Pane } from '../pane/pane';
import { PnrFloorplanDoc, paramSummary, rectArea, rectH, rectW } from '../../common/pnr-floorplan';
import { LayoutManager } from './layout-manager';
import { LayoutFloorplanModel } from './layout-floorplan-model';

const fmt = (v: number | undefined | null, unit = ''): string => v === undefined || v === null ? '—' : `${v}${unit}`;

/** die / core / IO 引脚的示意图（µm，y 向上）；只画 floorplan.json 里的几何，不推算任何数值 */
function Sketch(props: { doc: PnrFloorplanDoc }): React.ReactElement {
    const { die, core, io_pins } = props.doc;
    const w = rectW(die), h = rectH(die), pad = Math.max(w, h) * 0.04;
    return <svg data-testid='floorplan-sketch' viewBox={`${die.x0 - pad} ${die.y0 - pad} ${w + 2 * pad} ${h + 2 * pad}`} style={{ width: '100%', maxHeight: 220, border: '1px solid var(--theia-panel-border)' }}>
        <g transform={`translate(0 ${die.y0 + die.y1}) scale(1 -1)`}>
            <rect x={die.x0} y={die.y0} width={w} height={h} fill='none' stroke='currentColor' strokeWidth={pad / 4} />
            <rect x={core.x0} y={core.y0} width={rectW(core)} height={rectH(core)} fill='rgba(80,140,220,0.25)' stroke='currentColor' strokeWidth={pad / 8} />
            {io_pins.map(p => <rect key={p.name} x={p.x0} y={p.y0} width={Math.max(p.x1 - p.x0, pad / 3)} height={Math.max(p.y1 - p.y0, pad / 3)} fill='currentColor' />)}
        </g>
    </svg>;
}

/**
 * Layout 视图的 Floorplan 部分（电子）：选一个运行，用 `pnr` 的参数表单只跑到 floorplan，看 die / core / 行 / 引脚 / 面积，
 * 再 “Continue to place → GDS” 接着跑完整 pnr。参数变了（floorplan_digest 变）之后，依赖它的 pnr 结论显示过期。
 */
@injectable()
export class LayoutFloorplanWidget extends ReactWidget {

    static readonly ID = 'lightningflow:layout-floorplan';
    static readonly LABEL = 'Floorplan';

    @inject(LayoutFloorplanModel)
    protected readonly model!: LayoutFloorplanModel;

    @inject(LayoutManager)
    protected readonly manager!: LayoutManager;

    @inject(ProcessStaleModel)
    protected readonly processStale!: ProcessStaleModel;

    @postConstruct()
    protected init(): void {
        this.id = LayoutFloorplanWidget.ID;
        this.title.label = nls.localize('lightningflow/layout/floorplanSection', LayoutFloorplanWidget.LABEL);
        this.title.caption = this.title.label;
        this.title.closable = false;
        this.addClass('lf-layout-floorplan');
        this.toDispose.push(this.model.onDidChange(() => this.update()));
        this.toDispose.push(this.processStale.onDidChange(() => this.update()));
        this.update();
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        void this.model.reload();
    }

    protected render(): React.ReactNode {
        const m = this.model;
        if (!m.pnr) {
            return <Pane><EmptyState icon='codicon-symbol-ruler'>
                {nls.localize('lightningflow/layout/floorplanNoPnr', 'Physical implementation (pnr) is not in the stage registry of this workspace.')}</EmptyState></Pane>;
        }
        const runs = m.runIds;
        const v = m.view, d = v?.doc;
        return <Pane>
            <div style={{ padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <label>{nls.localize('lightningflow/layout/floorplanRun', 'Run')}{' '}
                    <select className='theia-select' data-testid='floorplan-run' value={m.selected ?? ''} onChange={e => void m.select(e.currentTarget.value || undefined)}>
                        <option value=''>{nls.localize('lightningflow/layout/floorplanPickRun', 'Select a run…')}</option>
                        {runs.map(r => <option key={r} value={r}>{r}</option>)}
                    </select></label>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button className='theia-button lf-small' data-testid='floorplan-run-button' disabled={!m.selected || m.busy} onClick={() => void m.runFloorplan()}>
                        {m.busy ? <><span className='codicon codicon-loading codicon-modifier-spin' /> {nls.localize('lightningflow/layout/floorplanRunning', 'Running floorplan…')}</>
                            : <><span className='codicon codicon-play' /> {nls.localize('lightningflow/layout/runFloorplan', 'Run floorplan')}</>}</button>
                    <button className='theia-button secondary lf-small' data-testid='floorplan-continue' disabled={!d || m.busy} onClick={() => void m.continueToGds()}>
                        {nls.localize('lightningflow/layout/continueToGds', 'Continue to place → GDS')}</button>
                    {v?.gds && <button className='theia-button secondary lf-small' data-testid='floorplan-open-gds' onClick={() => void this.manager.open({ file: v.gds! })}>
                        <span className='codicon codicon-layers' /> {nls.localize('lightningflow/simulation/openInLayout', 'Open in Layout')}</button>}
                </div>
                {m.error && <div className='lf-error' data-testid='floorplan-error'>{m.error}</div>}
                {v?.error && <div className='lf-error' data-testid='floorplan-doc-error'>{v.error}</div>}
                {m.selected && ['floorplan', 'pnr'].map(st => this.processStale.staleOf(m.selected!).get(st) && <ProcessStaleBadge key={st} info={this.processStale.staleOf(m.selected!).get(st)!} where={`floorplan-${st}`} />)}
                {d && <div data-testid='floorplan-result' data-digest={d.floorplan_digest} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {v!.pnr === 'stale' && <div className='lf-warn lf-process-stale' data-testid='floorplan-pnr-stale'><span className='codicon codicon-warning' /> {nls.localize('lightningflow/layout/pnrStale', 'The place & route result was made from an older floorplan: it is out of date.')}</div>}
                    {v!.pnr === 'current' && <div className='lf-muted' data-testid='floorplan-pnr-current'>{nls.localize('lightningflow/layout/pnrCurrent', 'The place & route result matches this floorplan.')}</div>}
                    <div className='lf-muted'>{d.pdk} · {d.top} · {paramSummary(d.params)}</div>
                    <table className='lf-kv'><tbody>
                        <tr><td>{nls.localize('lightningflow/layout/fpDie', 'Die')}</td><td data-testid='floorplan-die'>{rectW(d.die)} × {rectH(d.die)} µm ({rectArea(d.die)} µm²)</td></tr>
                        <tr><td>{nls.localize('lightningflow/layout/fpCore', 'Core')}</td><td data-testid='floorplan-core'>{rectW(d.core)} × {rectH(d.core)} µm ({rectArea(d.core)} µm²)</td></tr>
                        <tr><td>{nls.localize('lightningflow/layout/fpRows', 'Rows')}</td><td>{d.rows.count}{d.rows.site ? ` (${d.rows.site})` : ''}</td></tr>
                        <tr><td>{nls.localize('lightningflow/layout/fpPins', 'IO pins')}</td><td>{d.io_pins.length}</td></tr>
                        <tr><td>{nls.localize('lightningflow/layout/fpUtil', 'Utilization (ORFS report)')}</td><td data-testid='floorplan-util'>{fmt(d.area.utilization_pct, '%')}</td></tr>
                        <tr><td>{nls.localize('lightningflow/layout/fpDesignArea', 'Design area')}</td><td>{fmt(d.area.design_um2, ' µm²')} · {fmt(d.area.instance_count)} {nls.localize('lightningflow/layout/fpInstances', 'instances')}</td></tr>
                    </tbody></table>
                    {d.orfs_check?.match === false && <div className='lf-warn' data-testid='floorplan-orfs-mismatch'>{nls.localize('lightningflow/layout/orfsMismatch', 'The numbers differ from the ORFS floorplan log.')}</div>}
                    <Sketch doc={d} />
                </div>}
                {!d && !v?.error && m.selected && <div className='lf-muted'>{nls.localize('lightningflow/layout/noFloorplan', 'No floorplan for this run yet. Run floorplan to preview the die and core.')}</div>}
            </div>
        </Pane>;
    }
}
