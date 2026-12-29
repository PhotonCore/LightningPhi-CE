import * as React from 'react';
import { inject, injectable } from '@theia/core/shared/inversify';
import { ReactDialog } from '@theia/core/lib/browser/dialogs/react-dialog';
import { DialogError } from '@theia/core/lib/browser/dialogs';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { nls } from '@theia/core/lib/common/nls';
import { ConfirmDialog } from '@theia/core/lib/browser/dialogs';
import { Command, CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { ChipKind, PDK_ROOT_DEFAULT, PDK_ROOT_PREF } from '../../common/chips';
import { PdkCapability } from '../../common/pdk-capabilities';
import { DEFAULT_CHIP_NAMES, KIND_ORDER, choicesFor, emptyKindText, kindLabel } from '../../common/pdk-choice';
import { DEFAULT_REQUIRED_DEVICES, SELECTABLE_DEVICES, THEORY_PDK, deviceLabel, hybridConfirmTitle, hybridRequiredLabel, hybridUseAnyway, hybridWarning, planHybrid, unsupportedText } from '../../common/hybrid';
import { ProcessService } from '../../common/process-protocol';
import { RequirementsModel } from '../agent/requirements-model';
import { backendFsPath } from '../backend-fs-path';
import { ChipContextModel } from './chip-context';

export const PROCESS_SELECT_COMMAND: Command = { id: 'lightningflow.process.select' };

interface Sel { pdk: string; variant: string | null }

export interface Row {
    chip: string;
    kind: ChipKind;
    /** 已登记（chips.json 里有这颗芯片） */
    registered: boolean;
    current: Sel | undefined;
    sel: Sel | undefined;
    error?: string;
    done?: boolean;
    /** 光子芯片本次链路需要的器件（判定混合结构用） */
    required: string[];
}

const same = (a: Sel | undefined, b: Sel | undefined): boolean => (!a && !b) || (!!a && !!b && a.pdk === b.pdk && a.variant === b.variant);

/**
 * “芯片与 PDK”选择：每颗芯片一个下拉，选项来自已装且登记的 PDK（能力表）。入口：三个视图芯片行的 Change、需求表“工艺选择”段、命令面板。
 * 写入只经后端 ProcessService.selectProcess（确定性动作，模型没有这个入口），与 Agent 提议并存；改选后依赖该工艺的既有结论判为过期（重算后更新）。
 */
@injectable()
export class ProcessSelect {

    @inject(RequirementsModel)
    protected readonly requirements!: RequirementsModel;

    @inject(ChipContextModel)
    protected readonly chipContext!: ChipContextModel;

    @inject(ProcessService)
    protected readonly processService!: ProcessService;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    @inject(PreferenceService)
    protected readonly preferences!: PreferenceService;

    async open(): Promise<void> {
        const roots = (await this.workspace.roots).map(r => backendFsPath(r.resource));
        const pdkRoot = this.preferences.get<string>(PDK_ROOT_PREF, PDK_ROOT_DEFAULT) || PDK_ROOT_DEFAULT;
        await this.chipContext.refresh();
        const report = this.chipContext.report;
        const root = report?.root ?? roots[0];
        let caps: PdkCapability[] = [];
        let loadError: string | undefined;
        try {
            caps = await this.processService.listPdks(pdkRoot);
        } catch (e) {
            loadError = e instanceof Error ? e.message : String(e);
        }
        const rows: Row[] = (report?.chips ?? []).map(c => {
            const cur = { pdk: c.pdk, variant: c.variant ?? null };
            return { chip: c.chip, kind: c.kind, registered: true, current: cur, sel: cur, required: [...DEFAULT_REQUIRED_DEVICES] };
        });
        for (const kind of KIND_ORDER) {
            if (!rows.some(r => r.kind === kind)) {
                rows.push({ chip: DEFAULT_CHIP_NAMES[kind], kind, registered: false, current: undefined, sel: undefined, required: [...DEFAULT_REQUIRED_DEVICES] });
            }
        }
        rows.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
        if (!root) {
            return;
        }
        const dialog = new ProcessSelectDialog(rows, caps, loadError, async (r, confirm) => {
            const res = await this.requirements.selectProcess(root, r.chip, r.kind, r.sel!.pdk, r.sel!.variant, { required: r.required, confirm });
            await this.chipContext.refresh();
            return res;
        });
        await dialog.open();
    }
}

type ApplyFn = (row: Row, confirmHybrid: boolean) => ReturnType<RequirementsModel['selectProcess']>;

export class ProcessSelectDialog extends ReactDialog<void> {

    protected status: { kind: 'saved' | 'unchanged'; changed: number } | undefined;
    protected busy = false;

    constructor(protected readonly rows: Row[], protected readonly caps: PdkCapability[], protected readonly loadError: string | undefined, protected readonly applyRow: ApplyFn) {
        super({ title: nls.localize('lightningflow/pdkSelect/title', 'Chips and PDK') });
        this.node.classList.add('lf-pdk-select-dialog');
        this.appendCloseButton(nls.localize('lightningflow/pdkSelect/close', 'Close'));
        this.appendAcceptButton(nls.localize('lightningflow/pdkSelect/apply', 'Apply'));
    }

    get value(): void {
        return undefined;
    }

    protected hybridOf(r: Row): ReturnType<typeof planHybrid> | undefined {
        const cap = r.kind === 'pic' && r.sel ? this.caps.find(c => c.id === r.sel!.pdk) : undefined;
        return cap ? planHybrid(cap, r.required, this.caps.find(c => c.id === THEORY_PDK)) : undefined;
    }

    protected blocked(): boolean {
        return this.pending().some(r => this.hybridOf(r)?.unsupported.length);
    }

    protected pending(): Row[] {
        return this.rows.filter(r => r.sel && !same(r.sel, r.current));
    }

    protected override isValid(): DialogError {
        if (this.blocked()) {
            return nls.localize('lightningflow/pdkSelect/blocked', 'A selection is not allowed; see the message under the chip.');
        }
        return this.busy || this.pending().length ? '' : nls.localize('lightningflow/pdkSelect/nothingToApply', 'Nothing to apply: no selection differs from the current one.');
    }

    protected override async accept(): Promise<void> {
        if (this.busy) {
            return;
        }
        this.busy = true;
        this.status = undefined;
        this.update();
        let changed = 0;
        for (const r of this.pending()) {
            const h = this.hybridOf(r);
            let confirmed = false;
            if (h?.theory.length) {
                // 会产生混合结构：必须弹确认，用户点“仍然使用”才写入；取消 = 这一行不写
                const ok = await new ConfirmDialog({
                    title: hybridConfirmTitle(), msg: hybridWarning(r.sel!.pdk, h.theory), ok: hybridUseAnyway(), cancel: nls.localize('lightningflow/pdkSelect/close', 'Close'),
                }).open();
                if (!ok) {
                    r.error = nls.localize('lightningflow/pdkSelect/hybridCancelled', 'Not written: the hybrid structure was not confirmed.');
                    continue;
                }
                confirmed = true;
            }
            const res = await this.applyRow(r, confirmed);
            if (res.ok && 'needsConfirm' in res) {
                r.error = hybridWarning(res.pdk, res.theoryDevices);
                continue;
            }
            if (!res.ok) {
                r.error = res.error;
                continue;
            }
            r.error = undefined;
            r.current = r.sel;
            r.registered = true;
            r.done = true;
            changed += 'changed' in res && res.changed ? 1 : 0;
        }
        this.busy = false;
        this.status = this.rows.some(r => r.error) ? undefined : { kind: changed ? 'saved' : 'unchanged', changed };
        this.update();
    }

    protected setSel(r: Row, sel: Sel | undefined): void {
        r.sel = sel;
        r.error = undefined;
        r.done = false;
        this.status = undefined;
        this.update();
        this.validate();
    }

    protected renderRow(r: Row): React.ReactNode {
        const choices = choicesFor(r.kind, this.caps);
        const cur = choices.find(c => c.id === r.sel?.pdk);
        // 当前登记的 PDK 不在选项里（未装 / 类别不符 / 能力表没有条目）：保留一项只读的“当前”，不假装它可选
        const orphan = r.sel && !cur ? r.sel.pdk : undefined;
        return <div key={r.chip} className='lf-pdk-select-row' data-pdk-chip={r.chip} data-pdk-kind={r.kind}>
            <div className='lf-pdk-select-head'>
                <span className='lf-pdk-select-name'>{r.chip}</span>
                <span className='lf-muted'>{kindLabel(r.kind)}{r.registered ? '' : ` · ${nls.localize('lightningflow/pdkSelect/notRegistered', 'not registered yet')}`}</span>
            </div>
            {choices.length === 0 && !orphan
                ? <p className='lf-pane-hint' data-pdk-empty>{emptyKindText(r.kind)}</p>
                : <div className='lf-pdk-select-controls'>
                    <select data-pdk-select={r.chip} value={r.sel?.pdk ?? ''} disabled={this.busy}
                        onChange={e => {
                            const id = e.target.value;
                            const c = choices.find(x => x.id === id);
                            this.setSel(r, id && c ? { pdk: id, variant: c.variants[0]?.id ?? null } : undefined);
                        }}>
                        {!r.current && <option value=''>{nls.localize('lightningflow/pdkSelect/choose', '— choose a PDK —')}</option>}
                        {orphan && <option value={orphan}>{`${orphan} (${nls.localize('lightningflow/pdkSelect/unavailable', 'not available')})`}</option>}
                        {choices.map(c => <option key={c.id} value={c.id}>{c.summary ? `${c.id} — ${c.summary}` : c.id}</option>)}
                    </select>
                    {cur && cur.variants.length > 0 && <select data-pdk-variant={r.chip} value={r.sel?.variant ?? ''} disabled={this.busy}
                        title={nls.localize('lightningflow/pdkSelect/variantTip', 'Process variant')}
                        onChange={e => this.setSel(r, { pdk: cur.id, variant: e.target.value || null })}>
                        {cur.variants.map(v => <option key={v.id} value={v.id}>{v.note ? `${v.id} — ${v.note}` : v.id}</option>)}
                    </select>}
                </div>}
            {r.kind === 'pic' && r.sel && <div className='lf-pdk-select-required' data-pdk-required={r.chip}>
                <span className='lf-muted'>{hybridRequiredLabel()}:</span>
                {SELECTABLE_DEVICES.map(d => <label key={d}><input type='checkbox' data-pdk-device={d} checked={r.required.includes(d)} disabled={this.busy}
                    onChange={e => { r.required = e.target.checked ? [...r.required, d] : r.required.filter(x => x !== d); r.error = undefined; this.status = undefined; this.update(); this.validate(); }} /> {deviceLabel(d)}</label>)}
            </div>}
            {(() => {
                const h = this.hybridOf(r);
                return <>
                    {h?.theory.length ? <p className='lf-pane-hint' data-pdk-hybrid-warning><span className='codicon codicon-warning' /> {hybridWarning(r.sel!.pdk, h.theory)}</p> : undefined}
                    {h?.unsupported.length ? <p className='lf-error' data-pdk-unsupported>{unsupportedText(r.sel!.pdk, h.unsupported)}</p> : undefined}
                </>;
            })()}
            {cur && <div className='lf-pdk-select-info' data-pdk-info={cur.id}>
                {cur.limits.map((l, i) => <div key={i} className='lf-muted'><span className='codicon codicon-info' /> {l}</div>)}
                {cur.notice && <div className='lf-muted' data-pdk-notice={cur.id}><span className='codicon codicon-warning' /> {cur.notice}</div>}
                {cur.confidential && <div className='lf-muted'>{nls.localize('lightningflow/pdkSelect/confidential', 'Confidential PDK: only the administrator-supplied capability summary is shown.')}</div>}
            </div>}
            {r.error && <p className='lf-error' data-pdk-error>{r.error}</p>}
            {r.done && !r.error && <p className='lf-muted' data-pdk-done>{nls.localize('lightningflow/pdkSelect/rowDone', 'Written to chips.json')}</p>}
        </div>;
    }

    protected render(): React.ReactNode {
        return <div className='lf-pdk-select' data-pdk-select-dialog>
            <p className='lf-muted'>{nls.localize('lightningflow/pdkSelect/intro', 'Choose the process (PDK) for each chip. Only installed, registered PDKs are listed. The Agent can still propose a process in the Requirements table; the most recent action of yours wins.')}</p>
            {this.loadError && <p className='lf-error'>{this.loadError}</p>}
            {this.rows.map(r => this.renderRow(r))}
            {this.status?.kind === 'saved' && <p className='lf-pane-hint' data-pdk-saved><span className='codicon codicon-warning' /> {nls.localize('lightningflow/pdkSelect/saved', 'Saved. Conclusions that depend on the changed process are now out of date (kept, not deleted); re-run them to update.')}</p>}
            {this.status?.kind === 'unchanged' && <p className='lf-muted' data-pdk-unchanged>{nls.localize('lightningflow/pdkSelect/unchanged', 'Same as the current selection: nothing was changed.')}</p>}
        </div>;
    }
}

@injectable()
export class ProcessSelectContribution implements CommandContribution {

    @inject(ProcessSelect)
    protected readonly select!: ProcessSelect;

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand({ ...PROCESS_SELECT_COMMAND, label: nls.localize('lightningflow/pdkSelect/command', 'Choose Chips and PDK…'), category: 'LightningPhi™' }, {
            execute: () => this.select.open(),
        });
    }
}
