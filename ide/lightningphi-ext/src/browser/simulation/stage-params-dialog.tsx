import * as React from 'react';
import { ReactDialog } from '@theia/core/lib/browser/dialogs/react-dialog';
import { DialogError } from '@theia/core/lib/browser/dialogs';
import { nls } from '@theia/core/lib/common/nls';
import { FlowStage, commandFor } from '../../common/flow-stages';
import {
    FormField, FormResult, FormValues, commandWithParams, configPreview, evaluateForm, exclusiveNotes, formFields, valuesOf,
} from './stage-params-form';
import { StagePrefill } from './stage-prefill';
import { StageParamsFields } from './stage-params-fields';

/**
 * Run 前的参数表单：按环节注册表的 params_schema 生成，校验与渲染全部来自 common/flow-params.ts。
 * 底部显示确认后将执行的完整命令（与 agent 审批框同口径：命令 + config 的路径与内容）；取消不落任何文件，config 在 Run 之后才写。
 * 值是通过校验的 params 对象（可以是 {}）；取消返回 undefined。
 */
export class StageParamsDialog extends ReactDialog<Record<string, unknown> | undefined> {

    protected readonly fields: FormField[];
    protected readonly values: FormValues = {};
    protected readonly prefill?: StagePrefill & { dropped: string[] };
    protected result!: FormResult;

    /**
     * prefill：别的环节交接过来的 params、需求表或参照条目 / 来源运行的参数（由 SimRunExtension 给出）；表单放不下的键不丢，列在对话框顶部。
     * gap：来源本该给出参数但没法照抄的原因，原样显示
     */
    constructor(protected readonly stage: FlowStage, protected readonly run: string, acceptLabel: string, title: string, prefill?: StagePrefill, protected readonly gap?: string) {
        super({ title });
        this.fields = formFields(stage.paramsSchema!);
        if (prefill) {
            const { values, dropped } = valuesOf(this.fields, prefill.params);
            Object.assign(this.values, values);
            this.prefill = { ...prefill, dropped: [...dropped, ...prefill.unmapped ?? []] };
        }
        this.appendCloseButton(nls.localize('lightningflow/simulation/cancel', 'Cancel'));
        this.appendAcceptButton(acceptLabel);
        this.node.classList.add('lf-sim-launch', 'lf-stage-params');
        this.evaluate();
        this.update();
    }

    get value(): Record<string, unknown> | undefined {
        return this.result.rendered ? this.result.params : undefined;
    }

    protected evaluate(): void {
        this.result = evaluateForm(this.stage.paramsSchema!, this.fields, this.values, { run: this.run, stage: this.stage.id });
    }

    protected override isValid(): DialogError {
        if (this.result.rendered) {
            return '';
        }
        const n = Object.keys(this.result.fieldErrors).length + this.result.general.length;
        return nls.localize('lightningflow/simulation/paramsInvalid', 'Fix the parameters marked in red ({0}).', String(n));
    }

    protected set(path: string, value: string): void {
        this.values[path] = value;
        this.evaluate();
        this.update();
        this.validate();
    }

    protected render(): React.ReactNode {
        const notes = exclusiveNotes(this.stage.paramsSchema!);
        const base = commandFor(this.stage, this.run);
        const rendered = this.result.rendered;
        const config = rendered?.config ? configPreview(rendered.config) : undefined;
        return <div className='lf-sim-launch-body'>
            <div className='lf-stage-params-head'>
                <span className='lf-code'>{this.stage.id}</span> <span className='lf-muted'>{this.stage.label} · {this.run}</span>
            </div>
            {this.prefill && <div className='lf-muted lf-sim-launch-note' data-testid='stage-params-prefill'>
                <span className='codicon codicon-info' /> {nls.localize('lightningflow/simulation/paramsPrefilled', 'Prefilled from {0}; check the values before you click Run.', this.prefill.from)}</div>}
            {this.prefill && this.prefill.dropped.length > 0 && <div className='lf-bad lf-sim-launch-note' data-testid='stage-params-prefill-dropped'>
                <span className='codicon codicon-warning' /> {nls.localize('lightningflow/simulation/paramsPrefillDropped', 'Not taken over (this stage has no such parameter): {0}.', this.prefill.dropped.join(', '))}</div>}
            {this.prefill?.unusable?.length ? <div className='lf-bad lf-sim-launch-note' data-testid='stage-params-prefill-unusable'>
                <span className='codicon codicon-warning' /> {nls.localize('lightningflow/simulation/paramsPrefillUnusable', 'Not taken over (fill in by hand): {0}.', this.prefill.unusable.join(', '))}</div> : undefined}
            {this.gap && <div className='lf-bad lf-sim-launch-note' data-testid='stage-params-gap'><span className='codicon codicon-warning' /> {this.gap}</div>}
            {this.prefill?.reference && this.renderMatch()}
            {notes.map(g => <div key={g.join()} className='lf-muted lf-sim-launch-note'>
                <span className='codicon codicon-info' /> {nls.localize('lightningflow/simulation/paramsExclusive', 'Give at most one of: {0}.', g.join(', '))}</div>)}
            <div className='lf-stage-params-fields'>
                <StageParamsFields fields={this.fields} values={this.values} fieldErrors={this.result.fieldErrors} onChange={(p, v) => this.set(p, v)} autoFocusFirst />
            </div>
            {this.result.general.map(e => <div key={e} className='lf-bad lf-stage-params-err'>{e}</div>)}
            <div className='lf-stage-params-cmd'>
                <div className='lf-muted'>{nls.localize('lightningflow/simulation/paramsCommand', 'Command to run')}</div>
                <pre className='lf-code lf-stage-params-pre' data-testid='stage-params-command'>{commandWithParams(base, rendered)}</pre>
                {!rendered && <div className='lf-muted lf-sim-launch-note'>{nls.localize('lightningflow/simulation/paramsCommandPending',
                    'Shown without the parameters until they are valid.')}</div>}
                {config && <>
                    <div className='lf-muted'>{nls.localize('lightningflow/simulation/paramsConfig', 'Written to {0} when you click Run:', config.path)}</div>
                    <pre className='lf-code lf-stage-params-pre' data-testid='stage-params-config'>{config.content}{config.truncated
                        ? `\n… ${nls.localize('lightningflow/simulation/paramsTruncated', 'truncated; the file has the full content')}` : ''}</pre>
                </>}
            </div>
        </div>;
    }

    /** 取值仍与来源（条目 / 来源运行）一致吗：改动后立刻看得出 */
    protected renderMatch(): React.ReactNode {
        const same = this.prefill!.reference!.matches(this.result.rendered ? this.result.params : undefined);
        if (same === undefined) {
            return undefined;
        }
        const label = this.prefill!.reference!.label;
        return same
            ? <div className='lf-good lf-sim-launch-note' data-testid='stage-params-match' data-match='same'><span className='codicon codicon-pass-filled' /> {nls.localize('lightningflow/simulation/paramsSame', 'Same parameters as {0}.', label)}</div>
            : <div className='lf-bad lf-sim-launch-note' data-testid='stage-params-match' data-match='differs'><span className='codicon codicon-warning' /> {nls.localize('lightningflow/simulation/paramsDiffer', 'These parameters differ from {0}{1}', label, this.prefill!.reference!.differNote ?? '.')}</div>;
    }
}
