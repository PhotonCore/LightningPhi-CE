import * as React from 'react';
import { InfoTip } from '../pane/pane';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { nls } from '@theia/core/lib/common/nls';
import { GfParam } from '../../common/gdsfactory-protocol';
import { CELL_TEMPLATES } from '../../common/pds-protocol';
import { PdsMethodExtensions } from './pds-method-extension';
import { PdsModel } from './pds-model';
import { PDS_DESIGN_WIDGET_ID, PdsTabs } from './pds-tabs';
import { fill, loadingText, methodLabel, selectDeviceHint, solverLabel } from './pds-i18n';

/**
 * LightningPDS 的 Design Region 标签页：参数化方法选 gdsfactory 模板、调参数、生成版图；
 * 其它方法的内容由 PdsMethodExtension 的 renderDesign 提供。
 */
@injectable()
export class PdsDesignWidget extends ReactWidget {

    @inject(PdsModel)
    protected readonly model!: PdsModel;

    @inject(PdsTabs)
    protected readonly tabs!: PdsTabs;

    @inject(PdsMethodExtensions)
    protected readonly extensions!: PdsMethodExtensions;

    @postConstruct()
    protected init(): void {
        this.id = PDS_DESIGN_WIDGET_ID;
        this.title.label = nls.localize('lightningflow/pds/designRegionTab', 'Design Region');
        this.title.caption = nls.localize('lightningflow/pds/designRegionCaption', 'Device design: template and parameters, or the optimized design region');
        this.title.iconClass = 'codicon codicon-symbol-color';
        this.title.closable = false;
        this.addClass('lf-pds-design');
        this.toDispose.push(this.model.onDidChange(() => this.update()));
        this.toDispose.push(this.extensions.onDidChange(() => this.update()));
        this.extensions.connect();
        this.update();
    }

    protected render(): React.ReactNode {
        const m = this.model;
        const d = m.device;
        const t = m.task;
        if (!d || !t) {
            return <div className='lf-dse-empty'>{m.info ? selectDeviceHint() : loadingText()}</div>;
        }
        const building = m.building.has(d.name);
        const err = m.buildErrors.get(d.name);
        return <div className='lf-pds-page'>
            <div className='lf-pds-header'>
                <span className='lf-dse-name'>{d.name}</span>
                {t.cell && <span className='lf-tag'>{t.cell}</span>}
<span className='lf-pds-field' title={nls.localize('lightningflow/pds/chooseSolverHint', 'Choose the solver in the Solvers section of the LightningPDS™ view')}>{nls.localize('lightningflow/pds/solver', 'solver')}
                    <b>{this.solverName(m.info?.solvers.find(x => x.id === t.solver) ?? { id: t.solver, label: t.solver })}</b>
                    <span className='lf-muted'>({t.method === 'parametric' ? nls.localize('lightningflow/pds/methodParametric', 'parametric') : this.extensions.designMethodLabel(t.method) ?? methodLabel(t.method)})</span></span>
                <span className='lf-grow' />
                {!d.task && <span className='lf-muted' title={nls.localize('lightningflow/pds/notWrittenHint', 'Nothing is written until you change something or generate')}>
                    {nls.localize('lightningflow/pds/fromPicSpec', 'from the PIC spec')} · {nls.localize('lightningflow/pds/notSaved', 'not saved')}</span>}
                {d.stale && <span className='lf-warn'><span className='codicon codicon-warning' /> {d.needsFullRerun
                    ? nls.localize('lightningflow/pds/needsFullRerun', 'derived geometry is out of date — a full pic flow re-run is required')
                    : nls.localize('lightningflow/pds/paramsChangedSinceBuild', 'parameters changed since the last build')}</span>}
            </div>
            {t.method === 'parametric' ? this.renderParametric(building, err) : this.extensions.renderDesign(t) ?? this.renderUnavailable(t.method)}
        </div>;
    }

    protected solverName(s: { id: string; label: string }): string {
        return this.extensions.solverLabel(s) ?? solverLabel(s);
    }

    /** 任务用的方法这个版本里没有界面：可以改回 gdsfactory 参数化 */
    protected renderUnavailable(method: string): React.ReactNode {
        return <div className='lf-pds-body'><div className='lf-muted'>
            {nls.localize('lightningflow/pds/methodNotAvailable', 'The method "{0}" of this task is not available in this version.', method)}{' '}
            <a className='lf-link' onClick={() => this.toParametric()}>{nls.localize('lightningflow/pds/switchToParametric', 'Switch to parametric')}</a>
        </div></div>;
    }

    /** 改回 gdsfactory 参数化，有模板就带上 */
    protected toParametric(): void {
        this.model.editTask(x => {
            x.method = 'parametric';
            x.solver = 'gdsfactory';
            x.template = x.template ?? CELL_TEMPLATES[x.cell ?? x.device];
            x.params = x.params ?? {};
        });
    }

    protected renderParametric(building: boolean, err: string | undefined): React.ReactNode {
        const m = this.model;
        const t = m.task!;
        const tpl = m.template(t.template);
        return <div className='lf-pds-body'>
            <div className='lf-pds-row'>
                <label className='lf-pds-field'>{nls.localize('lightningflow/pds/template', 'template')}
                    <select className='theia-select' value={t.template ?? ''} onChange={e => m.editTask(x => { x.template = e.currentTarget.value; x.params = {}; })}>
                        {!t.template && <option value=''>{nls.localize('lightningflow/pds/pickTemplate', 'Pick a template…')}</option>}
                        {m.templates.map(c => <option key={c.name} value={c.name}>{c.name}</option>)}
                        {t.template && !m.template(t.template) && <option value={t.template}>{t.template}</option>}
                    </select>
                </label>
                {tpl?.doc && <InfoTip text={tpl.doc} />}
            </div>
            {m.templatesError && <div className='lf-error'>{m.templatesError}</div>}
            {!m.templates.length && !m.templatesError && <div className='lf-muted'>{nls.localize('lightningflow/pds/loadingTemplates', 'Loading gdsfactory templates…')}</div>}
            {tpl && <table className='lf-pds-params'><tbody>
                {tpl.params.map(p => this.renderParam(p, t.params?.[p.name]))}
            </tbody></table>}
            {tpl && tpl.params.length === 0 && <div className='lf-muted'>{nls.localize('lightningflow/pds/noEditableParams', 'This template has no editable parameters.')}</div>}
            <div className='lf-pds-actions'>
                <button className='theia-button' disabled={building || !t.template} onClick={() => { m.build(); this.tabs.show(true); }}>
                    {building ? <><span className='codicon codicon-loading codicon-modifier-spin' /> {nls.localize('lightningflow/pds/generating', 'Generating…')}</>
                        : <><span className='codicon codicon-play' /> {nls.localize('lightningflow/pds/generateLayout', 'Generate layout')}</>}
                </button>
                <span className='lf-muted'>{fill(nls.localize('lightningflow/pds/writesFile', 'Writes {0}'), <code>pic/devices/{t.device}/result/{t.device}.gds</code>)}</span>
            </div>
            {err && <div className='lf-error lf-pds-err'>{err}</div>}
        </div>;
    }

    protected renderParam(p: GfParam, value: unknown): React.ReactNode {
        const m = this.model;
        const set = (v: unknown) => m.editTask(x => {
            const params = { ...(x.params ?? {}) };
            if (v === undefined || JSON.stringify(v) === JSON.stringify(p.default)) {
                delete params[p.name];
            } else {
                params[p.name] = v;
            }
            x.params = params;
        });
        const cur = value ?? p.default;
        const changed = value !== undefined;
        let input: React.ReactNode;
        if (p.kind === 'bool') {
            input = <input type='checkbox' checked={!!cur} onChange={e => set(e.currentTarget.checked)} />;
        } else {
            const text = p.kind === 'numbers' ? (cur as number[] | null ?? []).join(', ') : cur === null ? '' : String(cur);
            input = <input className='theia-input' defaultValue={text} key={`${p.name}-${text}`}
                onBlur={e => {
                    const raw = e.currentTarget.value.trim();
                    let v: unknown = raw;
                    if (p.kind === 'number') {
                        v = raw === '' ? undefined : Number(raw);
                        if (typeof v === 'number' && isNaN(v)) {
                            return;
                        }
                    } else if (p.kind === 'numbers') {
                        v = raw === '' ? [] : raw.split(/[\s,]+/).map(Number);
                    } else if (p.kind === 'null') {
                        // The default is None, so the type is not known: a number typed into the box is a number (radius: 12), not the text "12"
                        v = raw === '' ? undefined : /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(raw) ? Number(raw) : raw;
                    }
                    if (JSON.stringify(v) !== JSON.stringify(cur)) {
                        set(v);
                    }
                }} />;
        }
        return <tr key={p.name} className={changed ? 'lf-pds-changed-row' : ''}>
            <td className='lf-code'>{p.name}</td>
            <td>{input}</td>
            <td className='lf-muted'>{changed ? <a className='lf-link' title={nls.localize('lightningflow/pds/defaultValue', 'Default: {0}', JSON.stringify(p.default))} onClick={() => set(undefined)}>{nls.localize('lightningflow/pds/reset', 'reset')}</a>
                : nls.localize('lightningflow/pds/default', 'default')}</td>
        </tr>;
    }
}
