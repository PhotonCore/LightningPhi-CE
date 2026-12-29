import * as React from 'react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { Message } from '@theia/core/lib/browser';
import { LayoutManager } from '../layout/layout-manager';
import { FloorplanBuildResult, FloorplanDoc, FloorplanViolation } from '../../common/pds-floorplan';
import { PdsService } from '../../common/pds-protocol';
import { profileSummary } from '../../common/pdk-layout-profile';
import { PdsModel } from './pds-model';
import { PDS_FLOORPLAN_WIDGET_ID } from './pds-tabs';
import { FloorplanForm, FloorplanRow, PHOTONIC_FLOORPLAN_PDK, docToForm, emptyForm, formMatchesDoc, formHints, formToSpec, newRow, previewGc } from './pds-floorplan-model';

const ROTATIONS = ['0', '90', '180', '270'];

/**
 * PDS 视图的 “Chip frame” 标签页（设计稿 §5.3 光子 P2-b）：取 PDK 版图配置的芯片框，摆放器件、按 profile 间距排光栅耦合器阵列、
 * 一键检查（不越框 / 不重叠 / GC 间距）与 siepic_drc；保存为 floorplan/<chip>.json + .gds。不做自动布线与自动布局。
 */
@injectable()
export class PdsFloorplanWidget extends ReactWidget {

    @inject(PdsModel)
    protected readonly model!: PdsModel;

    @inject(PdsService)
    protected readonly service!: PdsService;

    @inject(LayoutManager)
    protected readonly layouts!: LayoutManager;

    protected form: FloorplanForm = emptyForm();
    protected doc: FloorplanDoc | undefined;
    protected gds: string | undefined;
    protected violations: FloorplanViolation[] | undefined;
    protected error: string | undefined;
    protected note: string | undefined;
    protected busy = false;
    protected runDrc = true;
    protected loadedChip: string | undefined;

    @postConstruct()
    protected init(): void {
        this.id = PDS_FLOORPLAN_WIDGET_ID;
        this.title.label = nls.localize('lightningflow/pds/chipFrameTab', 'Chip frame');
        this.title.caption = nls.localize('lightningflow/pds/chipFrameCaption', 'Chip frame, device placement and grating coupler array');
        this.title.iconClass = 'codicon codicon-symbol-ruler';
        this.title.closable = false;
        this.addClass('lf-pds-floorplan');
        this.toDispose.push(this.model.onDidChange(() => this.update()));
        this.update();
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        this.model.ensureLoaded();
        void this.loadSaved();
    }

    protected get root(): string | undefined {
        return this.model.info?.root;
    }

    /** 打开面板 / 换芯片名时读已保存的 floorplan，恢复上次的摆放 */
    protected async loadSaved(): Promise<void> {
        const root = this.root;
        if (!root || this.loadedChip === `${root}:${this.form.chip}`) {
            return;
        }
        this.loadedChip = `${root}:${this.form.chip}`;
        const r = await this.service.floorplanRead(root, this.form.chip);
        this.doc = r.doc;
        this.gds = r.gds;
        if (r.doc) {
            this.form = docToForm(r.doc);
            this.violations = r.doc.checks.violations;
        }
        this.error = r.error;
        this.update();
    }

    protected set(patch: Partial<FloorplanForm>): void {
        this.form = { ...this.form, ...patch };
        this.update();
    }

    protected setRow(i: number, patch: Partial<FloorplanRow>): void {
        this.set({ rows: this.form.rows.map((r, j) => j === i ? { ...r, ...patch } : r) });
    }

    protected async build(allowViolations: boolean): Promise<void> {
        const root = this.root;
        if (!root || this.busy) {
            return;
        }
        this.busy = true;
        this.error = this.note = undefined;
        this.update();
        let r: FloorplanBuildResult;
        try {
            r = await this.service.floorplanBuild(root, formToSpec(this.form), { drc: this.runDrc, allowViolations });
        } catch (e) {
            r = { error: e instanceof Error ? e.message : String(e) };
        }
        this.busy = false;
        if (r.doc) {
            this.doc = r.doc;
            this.gds = r.gds;
            this.violations = r.doc.checks.violations;
            this.note = [r.drc, r.verify].filter(Boolean).join(' · ') || undefined;
            this.loadedChip = `${root}:${this.form.chip}`;
        } else {
            this.violations = r.violations;
            this.error = r.error;
        }
        this.update();
    }

    protected render(): React.ReactNode {
        const profile = profileSummary(PHOTONIC_FLOORPLAN_PDK);
        const frame = profile?.chip_frame.default_um ?? undefined;
        const gc = profile?.grating_coupler;
        const hints = formHints(this.form);
        const hintFor = (field: string) => hints.find(h => h.field === field)?.message;
        const stale = !!this.doc && !formMatchesDoc(this.form, this.doc);
        const input = (value: string, onChange: (v: string) => void, field: string, width = 70) =>
            <input className='theia-input' style={{ width }} value={value} title={hintFor(field)} aria-invalid={!!hintFor(field)}
                data-field={field} onChange={e => onChange(e.target.value)} />;
        return <div className='lf-pds-floorplan-body' style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12, overflow: 'auto' }}>
            <div className='lf-pds-floorplan-frame'>
                <b>{nls.localize('lightningflow/pds/chipFrame', 'Chip frame')}</b>{' '}
                {frame ? <span className='lf-muted'>{PHOTONIC_FLOORPLAN_PDK}: {frame[0]} × {frame[1]} µm
                    {gc ? ` · ${nls.localize('lightningflow/pds/gcPitchInfo', 'grating coupler pitch {0} µm (from the PDK layout profile)', gc.pitch_um)}` : ''}</span>
                    : <span className='lf-warn'>{nls.localize('lightningflow/pds/noFrame', 'The PDK layout profile has no chip frame.')}</span>}
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <label>{nls.localize('lightningflow/pds/floorplanChip', 'Chip')} {input(this.form.chip, v => { this.set({ chip: v }); this.loadedChip = undefined; void this.loadSaved(); }, 'chip', 120)}</label>
            </div>
            <table className='lf-pds-floorplan-devices'>
                <thead><tr>
                    <th>{nls.localize('lightningflow/pds/fpName', 'Name')}</th><th>{nls.localize('lightningflow/pds/fpCell', 'Library cell')}</th>
                    <th>x (µm)</th><th>y (µm)</th><th>{nls.localize('lightningflow/pds/fpRotation', 'Rotation')}</th><th /></tr></thead>
                <tbody>{this.form.rows.map((r, i) => <tr key={i} data-row={i}>
                    <td>{input(r.name, v => this.setRow(i, { name: v }), `devices[${i}].name`, 90)}</td>
                    <td>{input(r.cell, v => this.setRow(i, { cell: v }), `devices[${i}].cell`, 160)}</td>
                    <td>{input(r.x, v => this.setRow(i, { x: v }), `devices[${i}].x_um`)}</td>
                    <td>{input(r.y, v => this.setRow(i, { y: v }), `devices[${i}].y_um`)}</td>
                    <td><select className='theia-select' value={r.rotation} onChange={e => this.setRow(i, { rotation: e.target.value })}>
                        {ROTATIONS.map(o => <option key={o} value={o}>{o}°</option>)}</select></td>
                    <td><button className='theia-button secondary lf-small' title={nls.localize('lightningflow/pds/fpRemove', 'Remove device')}
                        onClick={() => this.set({ rows: this.form.rows.filter((_, j) => j !== i) })}><span className='codicon codicon-trash' /></button></td>
                </tr>)}</tbody>
            </table>
            <div><button className='theia-button secondary lf-small' onClick={() => this.set({ rows: [...this.form.rows, newRow(this.form.rows)] })}>
                <span className='codicon codicon-add' /> {nls.localize('lightningflow/pds/fpAddDevice', 'Add device')}</button></div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <label><input type='checkbox' checked={this.form.gcOn} onChange={e => this.set({ gcOn: e.target.checked })} /> {nls.localize('lightningflow/pds/fpGcArray', 'Grating coupler array')}</label>
                {this.form.gcOn && <>
                    <label>N {input(this.form.gcN, v => this.set({ gcN: v }), 'gc_array.n', 50)}</label>
                    <label>x (µm) {input(this.form.gcX, v => this.set({ gcX: v }), 'gc_array.x_um')}</label>
                    <label>y0 (µm) {input(this.form.gcY0, v => this.set({ gcY0: v }), 'gc_array.y0_um')}</label>
                    {gc && <span className='lf-muted'>{nls.localize('lightningflow/pds/gcFixedPitch', 'pitch {0} µm along {1}', gc.pitch_um, 'y')}</span>}
                </>}
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <button className='theia-button lf-small' disabled={this.busy || !this.root || hints.length > 0} data-action='build' onClick={() => this.build(false)}>
                    {this.busy ? <><span className='codicon codicon-loading codicon-modifier-spin' /> {nls.localize('lightningflow/pds/fpBuilding', 'Checking…')}</>
                        : <><span className='codicon codicon-check' /> {nls.localize('lightningflow/pds/fpBuild', 'Build and check')}</>}</button>
                <label><input type='checkbox' checked={this.runDrc} onChange={e => { this.runDrc = e.target.checked; this.update(); }} /> {nls.localize('lightningflow/pds/fpDrc', 'Run siepic_drc')}</label>
                {this.violations?.length && !this.busy ? <button className='theia-button secondary lf-small' data-action='build-anyway' onClick={() => this.build(true)}>
                    {nls.localize('lightningflow/pds/fpBuildAnyway', 'Build anyway')}</button> : undefined}
                {this.gds && <button className='theia-button secondary lf-small' data-action='open-layout' onClick={() => this.layouts.open({ file: this.gds! })}>
                    <span className='codicon codicon-layers' /> {nls.localize('lightningflow/pds/openInLayout', 'Open in Layout')}</button>}
                {stale && <span className='lf-warn' data-status='stale'><span className='codicon codicon-warning' /> {nls.localize('lightningflow/pds/fpStale', 'Edited since the last build')}</span>}
            </div>
            {hints.length > 0 && <ul className='lf-warn' data-role='hints'>{hints.map(h => <li key={h.field}>{h.message} ({h.field})</li>)}</ul>}
            {this.error && <div className='lf-error' data-role='error'>{this.error}</div>}
            {this.violations && <div data-role='checks' data-ok={this.violations.length === 0}>
                {this.violations.length === 0
                    ? <span className='lf-ok'><span className='codicon codicon-pass' /> {nls.localize('lightningflow/pds/fpChecksOk', 'Frame, overlap and grating coupler checks passed')}</span>
                    : <ul className='lf-error'>{this.violations.map((v, i) => <li key={i} data-code={v.code}>{v.message}</li>)}</ul>}
            </div>}
            {this.note && <div className='lf-muted' data-role='note'>{this.note}</div>}
            {frame && <svg className='lf-pds-floorplan-preview' data-role='preview' viewBox={`-10 -10 ${frame[0] + 20} ${frame[1] + 20}`} style={{ maxWidth: 640, border: '1px solid var(--theia-panel-border)' }}>
                <g transform={`translate(0 ${frame[1]}) scale(1 -1)`}>
                    <rect x={0} y={0} width={frame[0]} height={frame[1]} fill='none' stroke='currentColor' strokeWidth={1.5} />
                    {(this.doc?.placements ?? []).map(p => <rect key={p.name} x={p.bbox_um[0]} y={p.bbox_um[1]} width={p.bbox_um[2] - p.bbox_um[0]} height={p.bbox_um[3] - p.bbox_um[1]}
                        fill='rgba(80,140,220,0.35)' stroke='currentColor' strokeWidth={0.6} />)}
                    {(this.doc?.gc_array?.positions_um ?? previewGc(this.form, gc?.pitch_um)).map(([x, y], i) => <circle key={i} cx={x} cy={y} r={4} fill='currentColor' />)}
                </g>
            </svg>}
        </div>;
    }
}
