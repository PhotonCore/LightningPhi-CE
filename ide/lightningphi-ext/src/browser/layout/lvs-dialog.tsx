import * as React from 'react';
import { ReactDialog } from '@theia/core/lib/browser/dialogs/react-dialog';
import { DialogError } from '@theia/core/lib/browser/dialogs';
import { nls } from '@theia/core/lib/common/nls';

export interface LvsChoice {
    netlist: string;
    top: string;
}

/**
 * Run LVS：选和版图比对的原理图网表（SPICE / CDL，或 Xschem 原理图，先导出网表）和版图的顶层单元。
 * 网表缺省取上次用的、同目录同名的，再其次同目录的第一个。
 */
export class LvsDialog extends ReactDialog<LvsChoice | undefined> {

    protected netlist: string;
    protected top: string;

    constructor(protected readonly layoutFile: string, protected readonly netlists: Array<{ file: string; rel: string }>, protected readonly tops: string[],
        initial: { netlist?: string; top?: string }) {
        super({ title: nls.localize('lightningflow/layout/lvsTitle', 'Run LVS: {0}', layoutFile.split('/').pop()!) });
        const dir = layoutFile.slice(0, layoutFile.lastIndexOf('/'));
        const stem = layoutFile.split('/').pop()!.replace(/\.(gds2?|gdsii|gds\.gz|oas|oasis)$/i, '');
        const same = netlists.find(n => n.file.startsWith(`${dir}/${stem}.`));
        const near = netlists.find(n => n.file.startsWith(`${dir}/`));
        this.netlist = netlists.find(n => n.file === initial.netlist)?.file ?? same?.file ?? near?.file ?? netlists[0]?.file ?? '';
        this.top = tops.includes(initial.top ?? '') ? initial.top! : tops.find(t => t === stem) ?? tops[0] ?? '';
        this.appendCloseButton(nls.localize('lightningflow/layout/cancel', 'Cancel'));
        this.appendAcceptButton(nls.localize('lightningflow/layout/runLvsButton', 'Run LVS'));
        this.node.classList.add('lf-sim-launch');
        this.update();
    }

    get value(): LvsChoice | undefined {
        return this.netlist && this.top ? { netlist: this.netlist, top: this.top } : undefined;
    }

    protected override isValid(): DialogError {
        if (!this.netlist) {
            return nls.localize('lightningflow/layout/lvsNoNetlist', 'No schematic netlist in the workspace (.spice / .sp / .cir / .cdl, or an Xschem .sch).');
        }
        return this.top ? '' : nls.localize('lightningflow/layout/lvsNoTop', 'The layout has no top cell.');
    }

    protected render(): React.ReactNode {
        return <div className='lf-sim-launch-body'>
            <label className='lf-sim-launch-row'>
                <span>{nls.localize('lightningflow/layout/lvsNetlist', 'Schematic')}</span>
                <select className='theia-select' value={this.netlist} onChange={e => { this.netlist = e.currentTarget.value; this.update(); this.validate(); }}>
                    {this.netlists.map(n => <option key={n.file} value={n.file}>{n.rel}</option>)}
                </select>
            </label>
            <label className='lf-sim-launch-row'>
                <span>{nls.localize('lightningflow/layout/lvsTop', 'Top cell')}</span>
                <select className='theia-select' value={this.top} onChange={e => { this.top = e.currentTarget.value; this.update(); this.validate(); }}>
                    {this.tops.map(t => <option key={t} value={t}>{t}</option>)}
                </select>
            </label>
            <div className='lf-muted lf-sim-launch-note'>
                <span className='codicon codicon-info' /> {nls.localize('lightningflow/layout/lvsNote',
                    'The schematic needs a subcircuit with the same name as the top cell.')}</div>
        </div>;
    }
}
