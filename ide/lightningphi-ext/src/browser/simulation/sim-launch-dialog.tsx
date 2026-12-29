import * as React from 'react';
import { InfoTip } from '../pane/pane';
import { ReactDialog } from '@theia/core/lib/browser/dialogs/react-dialog';
import { DialogError } from '@theia/core/lib/browser/dialogs';
import { nls } from '@theia/core/lib/common/nls';
import { KNOWN_INPUTS, SpiceTestbench } from '../../common/sim-run-protocol';
import { PDKS } from '../../common/chips';
import { inputLabel } from './sim-run-format';
import { newRunId } from '../../common/flow-stages';
import { StageRunSources } from './sim-run-extension';

function stageOptionLabel(id: string): string {
    switch (id) {
        case 'sim': return nls.localize('lightningflow/simulation/stageSim', 'Tiers 1–4 (sim)');
        case 'rtl': return nls.localize('lightningflow/simulation/stageRtl', 'Tier 5 RTL (rtl)');
        default: return id;
    }
}

export interface SimDesign {
    rel: string;
    name: string;
    workload: string;
    arch: string;
    variant: string;
}

export type SimLaunchPick = { kind: 'flow'; design: string; stages: string[] } | { kind: 'spice'; testbench: string } | { kind: 'stages'; name: string; origin?: unknown };

/** Run Simulation 的「层」选项：id 是 flow.py 的环节，env 取自环节注册表（缺省 sim 本机容器、rtl 算力机） */
export interface SimStageOption {
    id: string;
    env: string;
}

/** 注册表里没有这两个环节（或没有注册表）时的内置清单 */
export const BUILTIN_SIM_STAGES: SimStageOption[] = [{ id: 'sim', env: 'container' }, { id: 'rtl', env: 'slurm' }];

/** Run Simulation 提供的环节 id（注册表数字环节里的整网仿真两层） */
export const SIM_DIALOG_STAGE_IDS = ['sim', 'rtl'];

/**
 * Run Simulation：两种运行。
 * Network：选设计点和环节（sim = 第 1–4 层，rtl = 第 5 层 RTL），由 flow.py 跑；输入（合成 / 真权重）目前由 workload 决定，只读显示。
 * SPICE testbench：选模拟电路的 testbench，在模拟工具容器里用 ngspice 跑，PDK 按 chips.json 取。
 */
export class SimLaunchDialog extends ReactDialog<SimLaunchPick | undefined> {

    protected kind: 'flow' | 'spice' | 'stages';
    protected design: string;
    protected testbench: string;
    protected picked: Set<string>;
    protected runName = '';
    protected entry = '';

    /**
     * stageOptions 是 Run Simulation 的环节清单（取自环节注册表）；
     * stageRun 给了就多一种「Stage run」：只建一个空运行，之后在 Run 标签页逐环节起（光子、模拟环节），值是该注册表里非数字环节的 id；
     * sources 是 Stage run 可选的参照来源（由 SimRunExtension 给出）：选了一项，各环节的参数对话框按它预填；
     * network 为 false（公开版：没有 DSE 的整网仿真）时不提供 Network 一项
     */
    constructor(protected readonly designs: SimDesign[], protected readonly testbenches: SpiceTestbench[], initial?: string,
        protected readonly stageOptions: SimStageOption[] = BUILTIN_SIM_STAGES, protected readonly stageRun?: string[], protected readonly sources?: StageRunSources, protected readonly network = true) {
        super({ title: nls.localize('lightningflow/simulation/launchTitle', 'Run Simulation') });
        this.kind = network ? (designs.length ? 'flow' : 'spice') : stageRun && !testbenches.length ? 'stages' : 'spice';
        this.design = designs.find(d => d.rel === initial)?.rel ?? designs[0]?.rel ?? '';
        this.testbench = testbenches[0]?.rel ?? '';
        this.picked = new Set(stageOptions.slice(0, 1).map(o => o.id));
        this.appendCloseButton(nls.localize('lightningflow/simulation/cancel', 'Cancel'));
        this.appendAcceptButton(nls.localize('lightningflow/simulation/launch', 'Run'));
        this.node.classList.add('lf-sim-launch');
        this.update();
    }

    /** 没填名字时按来源命名（完整运行 id 带 16 个字符的时间前缀，名字限 48 个字符） */
    protected get stageRunName(): string {
        return this.runName.trim() || this.entry.slice(0, 48);
    }

    get value(): SimLaunchPick | undefined {
        if (this.kind === 'stages') {
            const name = this.stageRunName;
            return newRunId(name, new Date()) ? { kind: 'stages', name, ...this.entry && this.sources ? { origin: this.sources.origin(this.entry) } : {} } : undefined;
        }
        if (this.kind === 'spice') {
            return this.testbench ? { kind: 'spice', testbench: this.testbench } : undefined;
        }
        const stages = this.stageOptions.filter(o => this.picked.has(o.id)).map(o => o.id);
        return stages.length && this.design ? { kind: 'flow', design: this.design, stages } : undefined;
    }

    protected override isValid(): DialogError {
        if (this.kind === 'stages') {
            return newRunId(this.stageRunName, new Date()) ? '' : nls.localize('lightningflow/simulation/badRunName', 'The run name needs at least one letter or digit.');
        }
        if (this.kind === 'spice') {
            return this.testbench ? '' : nls.localize('lightningflow/simulation/noSpiceTestbenches', 'No SPICE testbenches (.spice / .sp / .cir with an analysis statement) in the repository.');
        }
        if (!this.design) {
            return nls.localize('lightningflow/simulation/noDesigns', 'No design points in the repository.');
        }
        return this.picked.size ? '' : nls.localize('lightningflow/simulation/pickStage', 'Pick at least one of the tiers.');
    }

    protected render(): React.ReactNode {
        const setKind = (k: 'flow' | 'spice' | 'stages') => { this.kind = k; this.update(); this.validate(); };
        return <div className='lf-sim-launch-body'>
            <div className='lf-sim-launch-row'>
                <span>{nls.localize('lightningflow/simulation/runKind', 'Kind')}</span>
                <span className='lf-seg' role='group'>
                    {this.network && <button className={`theia-button lf-small ${this.kind === 'flow' ? '' : 'secondary'}`} onClick={() => setKind('flow')}>
                        {nls.localize('lightningflow/simulation/kindFlow', 'Network (tiers 1–5)')}</button>}
                    <button className={`theia-button lf-small ${this.kind === 'spice' ? '' : 'secondary'}`} onClick={() => setKind('spice')}>
                        {nls.localize('lightningflow/simulation/kindSpice', 'SPICE testbench')}</button>
                    {this.stageRun && <button className={`theia-button lf-small ${this.kind === 'stages' ? '' : 'secondary'}`} onClick={() => setKind('stages')}>
                        {nls.localize('lightningflow/simulation/kindStages', 'Stage run')}</button>}
                </span>
            </div>
            {this.kind === 'flow' ? this.renderFlow() : this.kind === 'stages' ? this.renderStageRun() : this.renderSpice()}
        </div>;
    }

    protected renderStageRun(): React.ReactNode {
        const sources = this.sources;
        const note = sources && this.entry ? sources.note(this.entry) : undefined;
        return <>
            <label className='lf-sim-launch-row'>
                <span>{nls.localize('lightningflow/simulation/runName', 'Run name')}</span>
                <input className='theia-input' value={this.runName} placeholder={this.entry.slice(0, 48) || 'stages'} autoFocus
                    onChange={e => { this.runName = e.currentTarget.value; this.update(); this.validate(); }} />
            </label>
            {sources && sources.options.length > 0 && <label className='lf-sim-launch-row'>
                <span>{sources.label}</span>
                <select className='theia-select' value={this.entry} data-testid={sources.testId?.select}
                    onChange={e => { this.entry = e.currentTarget.value; this.update(); this.validate(); }}>
                    <option value=''>{sources.none}</option>
                    {sources.options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
                </select>
            </label>}
            {note && <div className='lf-muted lf-sim-launch-note' data-testid={sources?.testId?.note}>
                <span className='codicon codicon-info' /> {note}</div>}
            <div className='lf-muted lf-sim-launch-note'>
                <span className='codicon codicon-info' /> {nls.localize('lightningflow/simulation/stageRunNote',
                    'The run is not saved until a stage writes its files: refreshing the page before that loses it.')}
                <InfoTip text={nls.localize('lightningflow/simulation/stageRunHint', 'Creates an empty run under out/runs/. Start its stages one at a time in the Run tab: {0}.', this.stageRun!.join(', '))} /></div>
        </>;
    }

    protected renderSpice(): React.ReactNode {
        if (!this.testbenches.length) {
            return <div className='lf-muted lf-sim-launch-note'>{nls.localize('lightningflow/simulation/noSpiceTestbenches',
                'No SPICE testbenches (.spice / .sp / .cir with an analysis statement) in the repository.')}</div>;
        }
        const tb = this.testbenches.find(t => t.rel === this.testbench);
        const pdk = tb?.pdk ? PDKS[tb.pdk]?.label ?? tb.pdk : undefined;
        return <>
            <label className='lf-sim-launch-row'>
                <span>{nls.localize('lightningflow/simulation/testbench', 'Testbench')}</span>
                <select className='theia-select' value={this.testbench} onChange={e => { this.testbench = e.currentTarget.value; this.update(); }}>
                    {this.testbenches.map(t => <option key={t.rel} value={t.rel}>{t.chip ? `${t.rel} · ${t.chip}` : t.rel}</option>)}
                </select>
            </label>
            <div className='lf-sim-launch-row'>
                <span>{nls.localize('lightningflow/simulation/pdk', 'PDK')}</span>
                <span className={pdk ? '' : 'lf-muted'}>{pdk ?? nls.localize('lightningflow/simulation/noPdk', 'none: the testbench is not under a chip in chips.json, so no PDK models are loaded')}</span>
            </div>
        </>;
    }

    protected renderFlow(): React.ReactNode {
        const d = this.designs.find(x => x.rel === this.design);
        if (!d) {
            return <div className='lf-muted lf-sim-launch-note'>{nls.localize('lightningflow/simulation/noDesigns', 'No design points in the repository.')}</div>;
        }
        const input = KNOWN_INPUTS[d.workload];
        const set = (f: () => void) => () => { f(); this.update(); this.validate(); };
        return <>
            <label className='lf-sim-launch-row'>
                <span>{nls.localize('lightningflow/simulation/designPoint', 'Design point')}</span>
                <select className='theia-select' value={this.design} onChange={e => { this.design = e.currentTarget.value; this.update(); }}>
                    {this.designs.map(x => <option key={x.rel} value={x.rel}>{`${x.arch}/${x.variant}/${x.name} · ${x.workload}`}</option>)}
                </select>
            </label>
            <div className='lf-sim-launch-row'>
                <span>{nls.localize('lightningflow/simulation/tiers', 'Tiers')}</span>
                <span className='lf-sim-launch-checks'>
                    {this.stageOptions.map(o => <label key={o.id}><input type='checkbox' checked={this.picked.has(o.id)} onChange={set(() => {
                        this.picked.has(o.id) ? this.picked.delete(o.id) : this.picked.add(o.id);
                    })} /> {stageOptionLabel(o.id)}</label>)}
                </span>
            </div>
            <div className='lf-sim-launch-row'>
                <span>{nls.localize('lightningflow/simulation/input', 'Input')}</span>
                <span className='lf-muted' title={input?.detail}>{input ? inputLabel({ ...input, recorded: false }) : nls.localize('lightningflow/simulation/inputUnknown', 'input unknown')}
                    {' — '}{nls.localize('lightningflow/simulation/inputFixedByWorkload', 'set by the workload')}</span>
            </div>
        </>;
    }
}
