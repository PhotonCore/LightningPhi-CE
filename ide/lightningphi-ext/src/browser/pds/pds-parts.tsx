import * as React from 'react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { Message, OpenerService, QuickInputService, open } from '@theia/core/lib/browser';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { nls } from '@theia/core/lib/common/nls';
import { CommandService } from '@theia/core/lib/common/command';
import { CELL_TEMPLATES, PdsDevice, PdsSolver } from '../../common/pds-protocol';
import { MainAreaScopeService } from '../main-area-scope';
import { EmptyState, ListRow, Pane, PaneHint } from '../pane/pane';
import { PdsModel } from './pds-model';
import { PdsTabs } from './pds-tabs';
import { fill, loadingText, methodLabel, solverDetail, solverLabel, solverStateLabel } from './pds-i18n';
import { PdsMethodExtensions } from './pds-method-extension';

export const PDS_CONTAINER_ID = 'lightningflow:pds';
export const PDS_SPEC_FROM_RUN_ID = 'lightningflow.pds.specFromRun';
export const PDS_SPEC_PART_ID = 'lightningflow:pds-spec';
export const PDS_DEVICES_PART_ID = 'lightningflow:pds-devices';
export const PDS_SOLVERS_PART_ID = 'lightningflow:pds-solvers';
export const PDS_RUNS_PART_ID = 'lightningflow:pds-runs';

/**
 * LightningPDS 视图容器里的一个分节（和 Explorer 同一机制）。任何一个分节显示时：主区域切到 pds 范围、
 * 保证 Design Region / Structure 两个标签页在、第一次读数据。
 */
export abstract class PdsPart extends ReactWidget {

    @inject(PdsModel)
    protected readonly model!: PdsModel;

    @inject(PdsTabs)
    protected readonly tabs!: PdsTabs;

    @inject(MainAreaScopeService)
    protected readonly scope!: MainAreaScopeService;

    @inject(OpenerService)
    protected readonly openerService!: OpenerService;

    @inject(PdsMethodExtensions)
    protected readonly extensions!: PdsMethodExtensions;

    protected abstract readonly partId: string;
    protected abstract readonly partLabel: string;

    @postConstruct()
    protected init(): void {
        this.id = this.partId;
        this.title.label = this.partLabel;
        this.title.caption = this.partLabel;
        this.addClass('lf-pds-part');
        this.toDispose.push(this.model.onDidChange(() => this.update()));
        this.toDispose.push(this.extensions.onDidChange(() => this.update()));
        this.extensions.connect();
        this.update();
    }

    /** 方法的显示名：扩展认识的方法由扩展翻译 */
    protected methodName(method: string | undefined): string {
        return (method && this.extensions.methodLabel(method)) ?? methodLabel(method);
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        this.model.ensureLoaded();
        this.scope.enter('pds');
        this.tabs.show();
    }

    refresh(): Promise<void> {
        return this.model.refresh();
    }

    protected openFile(file: string): void {
        open(this.openerService, FileUri.create(file));
    }

    protected render(): React.ReactNode {
        const m = this.model;
        if (m.loadError) {
            return <Pane><div className='lf-pane-error'>{m.loadError}</div></Pane>;
        }
        if (!m.info) {
            return <Pane><PaneHint>{m.loading ? loadingText() : nls.localize('lightningflow/pds/openWorkspaceFolder', 'Open a workspace folder.')}</PaneHint></Pane>;
        }
        return <Pane>{this.renderPart()}</Pane>;
    }

    protected abstract renderPart(): React.ReactNode;
}

@injectable()
export class PdsDevicesPart extends PdsPart {
    protected readonly partId = PDS_DEVICES_PART_ID;
    protected readonly partLabel = nls.localize('lightningflow/pds/picSpec', 'PIC Spec');

    @inject(QuickInputService)
    protected readonly quickInput!: QuickInputService;

    @inject(CommandService)
    protected readonly commands!: CommandService;

    /** 标题栏的 + ：不在 spec 里的器件，从 gdsfactory 模板起步 */
    async create(): Promise<void> {
        await this.model.templatesReady();
        const pick = await this.quickInput.showQuickPick(this.model.templates.map(t => ({ label: t.name, description: t.doc })),
            { placeholder: nls.localize('lightningflow/pds/newDeviceTemplate', 'Template for the new device (gdsfactory generic PDK)') });
        if (!pick) {
            return;
        }
        const name = await this.quickInput.input({ prompt: nls.localize('lightningflow/pds/deviceName', 'Device name'), value: pick.label,
            validateInput: async v => /^[A-Za-z][\w.-]*$/.test(v) ? undefined : nls.localize('lightningflow/pds/deviceNameRule', 'Letters, digits, _ . - ; start with a letter') });
        if (name) {
            await this.model.addDevice(name, pick.label);
        }
    }

    protected status(d: PdsDevice): { icon: string; title: string; meta: string } {
        const t = d.task ?? d.proposed;
        if (this.model.building.has(d.name)) {
            return { icon: 'codicon-loading codicon-modifier-spin', title: nls.localize('lightningflow/pds/generatingLayout', 'Generating the layout…'), meta: nls.localize('lightningflow/pds/metaBuilding', 'building') };
        }
        if (this.model.buildErrors.has(d.name)) {
            return { icon: 'codicon-error', title: this.model.buildErrors.get(d.name)!, meta: nls.localize('lightningflow/pds/statusFailed', 'failed') };
        }
        if (d.result?.fromRun) {
            return { icon: 'codicon-pass-filled', title: nls.localize('lightningflow/pds/solvedByRun', 'Geometry solved for run {0} (device solve stage)', d.result.fromRun),
                meta: nls.localize('lightningflow/pds/fromRunMeta', 'from run') };
        }
        if (d.result) {
            return d.stale ? { icon: 'codicon-warning', title: d.needsFullRerun ? nls.localize('lightningflow/pds/needsFullRerunTitle', 'The radius / coupling length / gap were derived by the last full pic flow run and the task no longer matches them; Regenerate would only redraw layout sizes') : nls.localize('lightningflow/pds/paramsChangedSinceLayout', 'Parameters changed since the layout was generated'), meta: nls.localize('lightningflow/pds/metaStale', 'stale') }
                : { icon: 'codicon-pass-filled', title: d.result.built ? nls.localize('lightningflow/pds/layoutGeneratedAt', 'Layout generated {0}', new Date(d.result.built).toLocaleString()) : nls.localize('lightningflow/pds/layoutGenerated', 'Layout generated'),
                    meta: nls.localize('lightningflow/pds/statusDone', 'done') };
        }
        if (!d.task) {
            return { icon: 'codicon-circle-large-outline', title: nls.localize('lightningflow/pds/fromSpecNoTask', 'From the PIC spec; no task yet'), meta: t ? this.methodName(t.method) : '' };
        }
        return { icon: 'codicon-circle-large-outline', title: nls.localize('lightningflow/pds/notGeneratedYet', 'Not generated yet'), meta: t ? this.methodName(t.method) : '' };
    }

    /** 折叠起来的 spec（按文件） */
    protected collapsedSpecs = new Set<string>();

    /**
     * 树：PIC spec 是根，器件是它的分支（器件本来就是从 spec 展开的）；不属于任何 spec 的器件（手工新建的）放在 Other devices 下。
     * 选中器件用列表选中色（和 Explorer 一样），上下键在可见的器件之间移动。
     */
    protected renderPart(): React.ReactNode {
        const info = this.model.info!;
        const devices = info.devices;
        const skipped = info.specSkipped;
        const runNote = skipped && <div className='lf-pds-runnote' title={skipped.reason}>
            {nls.localize('lightningflow/pds/runNoSpec', 'Run {0}: no PIC spec — {1}', skipped.runId, skipped.reason)}
        </div>;
        const specRun = this.model.specRunId;
        // 从 DSE 运行加载 spec 只在有商业侧方法扩展（带 DSE）时提供；公开版没有 out/runs/ 里的 dse 环节输出
        const loadRun = !this.extensions.any ? undefined : <div className='lf-pds-loadrun'>
            <a className='lf-link' onClick={() => this.commands.executeCommand(PDS_SPEC_FROM_RUN_ID)}>
                <span className='codicon codicon-folder-opened' /> {nls.localize('lightningflow/pds/loadFromRun', 'Load from a DSE run…')}</a>
            {specRun && <span className='lf-muted'> {specRun}</span>}
        </div>;
        if (!devices.length && !info.specs.length) {
            return <>{loadRun}{runNote}<EmptyState icon='codicon-symbol-structure'>
                {this.extensions.any
                    ? fill(nls.localize('lightningflow/pds/noSpecYet', 'No PIC spec yet. Put one in {0}, load one from a DSE run, add a device with +, or generate the Optical example on Home.'), <code>pic/spec/&lt;name&gt;.pic.json</code>)
                    : fill(nls.localize('lightningflow/pds/noSpecYetBase', 'No PIC spec yet. Put one in {0}, add a device with +, or generate the Optical example on Home.'), <code>pic/spec/&lt;name&gt;.pic.json</code>)}
            </EmptyState></>;
        }
        type Group = { key: string; spec?: typeof info.specs[number]; devices: PdsDevice[] };
        const groups: Group[] = [];
        const placed = new Set<string>();
        for (const sp of info.specs) {
            const names = (sp.spec?.cells ?? []).map(c => c.device ?? c.type);
            const types = (sp.spec?.cells ?? []).map(c => c.type);
            const mine = devices.filter(d => (d.task?.spec ?? d.proposed?.spec) === sp.rel || names.includes(d.name) || types.includes(d.task?.cell ?? d.proposed?.cell ?? ''))
                .sort((x, y) => names.indexOf(x.name) - names.indexOf(y.name));
            mine.forEach(d => placed.add(d.name));
            groups.push({ key: sp.file, spec: sp, devices: mine });
        }
        const others = devices.filter(d => !placed.has(d.name));
        if (others.length) {
            groups.push({ key: 'other', devices: others });
        }
        const visible = groups.filter(g => !this.collapsedSpecs.has(g.key)).flatMap(g => g.devices);
        const move = (e: React.KeyboardEvent) => {
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') {
                return;
            }
            e.preventDefault();
            const i = visible.findIndex(d => d.name === this.model.selected);
            const next = visible[Math.max(0, Math.min(visible.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
            if (next) {
                this.model.select(next.name);
                this.tabs.show();
            }
        };
        return <div className='lf-list' tabIndex={0} role='tree' aria-label={nls.localize('lightningflow/pds/specAndDevices', 'PIC spec and devices')} onKeyDown={move}>
            {loadRun}
            {runNote}
            {groups.map(g => {
                const open = !this.collapsedSpecs.has(g.key);
                const toggle = () => { if (open) { this.collapsedSpecs.add(g.key); } else { this.collapsedSpecs.delete(g.key); } this.update(); };
                const sp = g.spec?.spec;
                const circuit = g.spec?.circuit;
                // schema 2 与有光路的 schema 1：器件数完整，没出现的就是没放
                const counts = circuit || sp?.schema === 2 ? g.spec?.counts : undefined;
                const band = sp?.platform?.band_nm;
                return <React.Fragment key={g.key}>
                    {g.spec
                        ? <ListRow icon={g.spec.error ? 'codicon-warning' : 'codicon-symbol-structure'} expanded={open} label={sp?.name ?? g.spec.rel}
                            detail={circuit ? `${circuit.arrangement} ${circuit.n}×${circuit.n} · ${circuit.mzis.length} MZI` : g.spec.rel}
                            title={[g.spec.file, g.spec.error, ...(g.spec.warnings ?? []), typeof sp?._assumption === 'string' ? sp._assumption : undefined].filter(Boolean).join('\n')} onClick={toggle}
                            actions={<span className='codicon codicon-go-to-file lf-icon-action' title={nls.localize('lightningflow/pds/openSpecFile', 'Open the spec file')}
                                onClick={e => { e.stopPropagation(); this.openFile(g.spec!.file); }} />} />
                        : <ListRow icon='codicon-folder' expanded={open} label={nls.localize('lightningflow/pds/otherDevices', 'Other devices')} detail={nls.localize('lightningflow/pds/notInSpec', 'not in a PIC spec')} onClick={toggle} />}
                    {open && sp && <div className='lf-pds-specline lf-tree-guide' title={sp.source ? nls.localize('lightningflow/pds/fromSource', 'from {0}', sp.source) : undefined}>
                        {[sp.platform?.stack, band ? `${band[0]}–${band[1]} nm` : undefined,
                            sp.platform?.min_feature_nm !== undefined ? nls.localize('lightningflow/pds/minFeatureNm', 'min {0} nm', sp.platform.min_feature_nm) : undefined].filter(Boolean).join(' · ')}
                    </div>}
                    {open && g.spec?.error && <div className='lf-pane-error'>{g.spec.error}</div>}
                    {open && g.devices.map(d => this.renderDevice(d, counts?.[d.name], !!counts && !counts[d.name]))}
                </React.Fragment>;
            })}
        </div>;
    }

    protected renderDevice(d: PdsDevice, n: number | undefined, notPlaced: boolean): React.ReactNode {
        const st = this.status(d);
        const t = d.task ?? d.proposed;
        return <ListRow key={d.name} indent={1} icon='codicon-circuit-board' label={d.name} selected={d.name === this.model.selected}
            detail={[t?.template ?? (t && this.extensions.deviceDetail(t)) ?? '', n ? `×${n}` : notPlaced ? nls.localize('lightningflow/pds/notPlaced', 'not placed') : ''].filter(Boolean).join(' · ')}
            meta={<span className='lf-pds-state' title={st.title}><span className={`codicon ${st.icon}`} />{st.meta}</span>} title={d.error ?? st.title}
            onClick={() => { this.model.select(d.name); this.tabs.show(); }}
            actions={t?.method === 'parametric' && t.template && !this.model.building.has(d.name)
                ? <span className='codicon codicon-play lf-icon-action' title={nls.localize('lightningflow/pds/generateTheLayout', 'Generate the layout')}
                    onClick={e => { e.stopPropagation(); this.model.select(d.name); this.model.build(d.name); this.tabs.show(true); }} />
                : undefined} />;
    }
}

const STATE_DOT: Record<PdsSolver['state'], string> = { ready: 'ok', unavailable: 'error', planned: 'off', unsupported: 'off' };

@injectable()
export class PdsSolversPart extends PdsPart {
    protected readonly partId = PDS_SOLVERS_PART_ID;
    protected readonly partLabel = nls.localize('lightningflow/pds/solvers', 'Solvers');

    /** 求解器 → 任务的方法：gdsfactory 是参数化，其余由扩展给；认不出的求解器不能选 */
    protected methodOf(s: PdsSolver): string | undefined {
        return s.kind === 'parametric' ? 'parametric' : this.extensions.methodOfSolver(s.kind);
    }

    /** 选中器件用哪个求解器：单选，和 Devices 的选择一致；选中的求解器决定任务的方法，写回 task.json */
    protected choose(s: PdsSolver): void {
        const m = this.model;
        const method = this.methodOf(s);
        if (s.state !== 'ready' || !m.task || m.task.solver === s.id || !method || this.blocked(s)) {
            return;
        }
        m.editTask(x => {
            x.solver = s.id;
            x.method = method;
            if (x.method === 'parametric' && !x.template && x.cell && CELL_TEMPLATES[x.cell]) {
                x.template = CELL_TEMPLATES[x.cell];
                x.params = x.params ?? {};
            }
            this.extensions.prepareTask(x, s);
        });
        this.tabs.show();
    }

    /** 这个任务不能选这个求解器的原因（如器件类型表达不了逆向设计）；能选返回 undefined */
    protected blocked(s: PdsSolver): string | undefined {
        const t = this.model.task;
        return t ? this.extensions.solverBlockedReason(t, s) : undefined;
    }

    protected renderPart(): React.ReactNode {
        const t = this.model.task;
        return <div className='lf-list'>
            {!t && <PaneHint>{nls.localize('lightningflow/pds/selectDeviceForSolver', 'Select a device to choose its solver.')}</PaneHint>}
            {t && this.extensions.solverNote(t).map((n, i) => <React.Fragment key={i}>{n}</React.Fragment>)}
            {this.model.info!.solvers.map(s => {
                const blocked = this.blocked(s);
                const ready = s.state === 'ready' && !blocked && !!this.methodOf(s);
                const label = this.extensions.solverLabel(s) ?? solverLabel(s);
                const detail = this.extensions.solverDetail(s.detail) ?? solverDetail(s.detail);
                return <ListRow key={s.id} icon='' stacked label={<span className={ready ? '' : 'lf-muted'}>{label}</span>} detail={detail}
                    radio={{ name: 'lf-pds-solver', checked: !!t && t.solver === s.id, disabled: !t || !ready }}
                    title={`${label}\n${solverStateLabel(s.state)}${detail ? ` — ${detail}` : ''}${t && ready ? `\n${nls.localize('lightningflow/pds/useFor', 'Use for {0}', t.device)}` : ''}${blocked ? `\n${blocked}` : ''}`}
                    onClick={ready && t ? () => this.choose(s) : undefined}
                    badge={<span className={`lf-agent-dot lf-agent-${STATE_DOT[s.state]}`} />} />;
            })}
        </div>;
    }
}

@injectable()
export class PdsRunsPart extends PdsPart {
    protected readonly partId = PDS_RUNS_PART_ID;
    protected readonly partLabel = nls.localize('lightningflow/pds/runs', 'Runs');

    protected renderPart(): React.ReactNode {
        const d = this.model.device;
        const parametric = d?.result?.method === 'parametric';
        return <div className='lf-list'>
            {this.extensions.renderRuns().map((n, i) => <React.Fragment key={i}>{n}</React.Fragment>)}
            {d?.result?.built && d.result.method === 'parametric' && <ListRow icon='codicon-pass-filled' label={nls.localize('lightningflow/pds/parametricBuild', 'parametric build')}
                detail={new Date(d.result.built).toLocaleString()} meta={d.result.template} title={d.result.gds} />}
            {!this.extensions.hasRuns() && !parametric && <PaneHint>{this.extensions.noRunsHint() ?? nls.localize('lightningflow/pds/noBuilds', 'No layout generated for this device yet.')}</PaneHint>}
        </div>;
    }
}
