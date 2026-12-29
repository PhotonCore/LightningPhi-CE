import * as React from 'react';
import { nls } from '@theia/core/lib/common/nls';
import { InfoTip } from '../pane/pane';
import { FormField, FormValues } from './stage-params-form';

export interface StageParamsFieldsProps {
    fields: readonly FormField[];
    values: Readonly<FormValues>;
    /** FormResult.fieldErrors：字段路径 → 错误 */
    fieldErrors: Readonly<Record<string, string[]>>;
    onChange(path: string, value: string): void;
    /** 第一个字段自动取得焦点（对话框用；常驻面板不要） */
    autoFocusFirst?: boolean;
}

const name = (f: FormField): React.ReactNode =>
    f.label ? <>{f.label} <span className='lf-code lf-muted lf-stage-params-key'>{f.key}</span></> : f.key;

/** params_schema 生成的表单控件（Run 前的参数对话框与 LightningDSE 光链路面板共用）；校验结果由调用方的 evaluateForm 给出 */
export function StageParamsFields(props: StageParamsFieldsProps): React.ReactElement {
    return <>{props.fields.map((f, i) => renderField(props, f, props.autoFocusFirst === true && i === 0))}</>;
}

function renderField(props: StageParamsFieldsProps, f: FormField, first = false): React.ReactNode {
    const { values, fieldErrors, onChange } = props;
    const errors = fieldErrors[f.path] ?? [];
    const label = <span className='lf-stage-params-label' title={f.label ? f.key : undefined}>{name(f)}{f.required && <span className='lf-bad' title={nls.localize('lightningflow/simulation/paramsRequired', 'Required')}> *</span>}{f.description && <InfoTip text={f.description} />}</span>;
    const notes = <>
        {errors.map(e => <div key={e} className='lf-bad lf-stage-params-err' data-testid='stage-params-error'>{e}</div>)}
    </>;
    if (f.kind === 'group') {
        return <fieldset key={f.path} className='lf-stage-params-group' data-param={f.path}>
            <legend>{name(f)}{f.required && <span className='lf-bad'> *</span>}{f.description && <InfoTip text={f.description} />} {f.as && <span className='lf-muted'>{f.as === 'kv'
                ? nls.localize('lightningflow/simulation/paramsKv', 'KEY=value pairs, one {0} each', f.flag ?? '') : nls.localize('lightningflow/simulation/paramsFile', 'saved with the run')}</span>}</legend>
            {notes}
            {f.children!.map(c => renderField(props, c))}
        </fieldset>;
    }
    const value = values[f.path] ?? '';
    let control: React.ReactNode;
    switch (f.kind) {
        case 'boolean':
            control = f.nested
                ? <select className='theia-select' value={value} onChange={e => onChange(f.path, e.currentTarget.value)}>
                    <option value=''>{nls.localize('lightningflow/simulation/paramsNotSet', '(not set)')}</option>
                    <option value='true'>true</option><option value='false'>false</option></select>
                : <input type='checkbox' checked={value === 'true'} onChange={e => onChange(f.path, e.currentTarget.checked ? 'true' : '')} />;
            break;
        case 'enum':
            control = <select className='theia-select' value={value} onChange={e => onChange(f.path, e.currentTarget.value)}>
                <option value=''>{f.required ? nls.localize('lightningflow/simulation/paramsPick', '(choose)') : nls.localize('lightningflow/simulation/paramsNotSet', '(not set)')}</option>
                {f.options!.map(o => <option key={o} value={o}>{o}</option>)}
            </select>;
            break;
        default:
            control = <input className='theia-input' type='text' value={value} autoFocus={first} spellCheck={false}
                inputMode={f.kind === 'integer' || f.kind === 'number' ? 'decimal' : undefined} placeholder={f.hint}
                onChange={e => onChange(f.path, e.currentTarget.value)} />;
    }
    return <div key={f.path} className={`lf-stage-params-row ${errors.length ? 'lf-stage-params-invalid' : ''}`} data-param={f.path}>
        <label className='lf-sim-launch-row'>
            {label}
            <span className='lf-stage-params-control'>{control}{f.hint && f.kind !== 'text' && f.kind !== 'list' && <span className='lf-muted lf-stage-params-hint'> {f.hint}</span>}</span>
        </label>
        {(f.kind === 'text' || f.kind === 'list') && f.hint && <div className='lf-muted lf-stage-params-desc'>{f.hint}</div>}
        {notes}
    </div>;
}
