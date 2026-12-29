import * as React from 'react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { BaseWidget, Message, OpenerService, open } from '@theia/core/lib/browser';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { nls } from '@theia/core/lib/common/nls';
import { PanelLayout, Widget } from '@theia/core/shared/@lumino/widgets';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { LayoutManager } from '../layout/layout-manager';
import { LayoutViewerWidget } from '../layout/layout-viewer-widget';
import { PdsTask } from '../../common/pds-protocol';
import { PdsModel } from './pds-model';
import { PDS_STRUCTURE_WIDGET_ID } from './pds-tabs';
import { selectDeviceHint } from './pds-i18n';
import { PdsMethodExtensions } from './pds-method-extension';

/** Structure 页顶部：器件、尺寸、端口、生成时间和操作 */
class StructureHeader extends ReactWidget {

    constructor(protected readonly model: PdsModel, protected readonly layouts: LayoutManager, protected readonly opener: OpenerService) {
        super();
        this.addClass('lf-pds-structure-header');
        this.update();
    }

    protected render(): React.ReactNode {
        const m = this.model;
        const d = m.device;
        const r = d?.result;
        if (!d) {
            return <div className='lf-muted'>{selectDeviceHint()}</div>;
        }
        const building = m.building.has(d.name);
        return <div className='lf-pds-header'>
            <span className='lf-dse-name'>{d.name}</span>
            {r?.bbox && <span className='lf-muted'>{r.bbox[0].toFixed(2)} × {r.bbox[1].toFixed(2)} µm</span>}
            {r?.ports && <span className='lf-muted' title={r.ports.map(p => `${p.name}: (${p.center[0]}, ${p.center[1]}) µm, w ${p.width} µm, ${p.orientation}°`).join('\n')}>
                {nls.localize('lightningflow/pds/portsList', '{0} ports: {1}', r.ports.length, r.ports.map(p => p.name).join(', '))}</span>}
            {r?.built && <span className='lf-muted'>{nls.localize('lightningflow/pds/builtAt', 'built {0}', new Date(r.built).toLocaleString())}</span>}
            {d.stale && <span className='lf-warn' title={d.needsFullRerun ? nls.localize('lightningflow/pds/needsFullRerunTitle', 'The radius / coupling length / gap were derived by the last full pic flow run and the task no longer matches them; Regenerate would only redraw layout sizes') : undefined}>
                <span className='codicon codicon-warning' /> {d.needsFullRerun ? nls.localize('lightningflow/pds/needsFullRerunShort', 'needs full re-run') : nls.localize('lightningflow/pds/outOfDate', 'out of date')}</span>}
            <span className='lf-grow' />
            {(d.task ?? d.proposed)?.method === 'parametric' && <button className='theia-button secondary lf-small' disabled={building} onClick={() => m.build(d.name)}>
                {building ? <><span className='codicon codicon-loading codicon-modifier-spin' /> {nls.localize('lightningflow/pds/generating', 'Generating…')}</>
                    : <><span className='codicon codicon-play' /> {r ? nls.localize('lightningflow/pds/regenerate', 'Regenerate') : nls.localize('lightningflow/pds/generate', 'Generate')}</>}</button>}
            {r && <button className='theia-button lf-small' onClick={() => this.layouts.open({ file: r.gds, layerProps: r.lyp })}>
                <span className='codicon codicon-layers' /> {nls.localize('lightningflow/pds/openInLayout', 'Open in Layout')}</button>}
            {r?.model && <a className='lf-link' title={`${r.model}\n${nls.localize('lightningflow/pds/touchstoneNote', 'S-parameters also in a Touchstone file next to it')}`} onClick={() => open(this.opener, FileUri.create(r.model!))}>
                <span className='codicon codicon-graph' /> {nls.localize('lightningflow/pds/model', 'model')}</a>}
            {r && <a className='lf-link' title={r.gds} onClick={() => open(this.opener, FileUri.create(r.gds.replace(/\.gds$/, '.json')))}>{d.name}.json</a>}
        </div>;
    }
}

/**
 * LightningPDS 的 Structure 标签页：选中器件生成的 GDS，用和 Layout 视图同一个 kweb 查看器预览；
 * Open in Layout 在 Layout 视图里打开同一个文件。
 */
@injectable()
export class PdsStructureWidget extends BaseWidget {

    @inject(PdsModel)
    protected readonly model!: PdsModel;

    @inject(LayoutManager)
    protected readonly layouts!: LayoutManager;

    @inject(OpenerService)
    protected readonly opener!: OpenerService;

    @inject(PdsMethodExtensions)
    protected readonly extensions!: PdsMethodExtensions;

    /** 和 Layout 视图同一个查看器（每次注入是新实例） */
    @inject(LayoutViewerWidget)
    protected readonly viewer!: LayoutViewerWidget;

    protected header!: StructureHeader;
    protected empty!: Widget;
    protected shown: string | undefined;

    @postConstruct()
    protected init(): void {
        this.id = PDS_STRUCTURE_WIDGET_ID;
        this.title.label = nls.localize('lightningflow/pds/structureTab', 'Structure');
        this.title.caption = nls.localize('lightningflow/pds/structureCaption', 'Generated device layout (GDS)');
        this.title.iconClass = 'codicon codicon-layers';
        this.title.closable = false;
        this.addClass('lf-pds-structure');
        this.header = new StructureHeader(this.model, this.layouts, this.opener);
        this.empty = new Widget();
        this.empty.addClass('lf-dse-empty');
        // 普通的纵向 flex（样式里）：头部按内容高度，查看器占满其余部分
        const layout = new PanelLayout();
        layout.addWidget(this.header);
        layout.addWidget(this.viewer);
        layout.addWidget(this.empty);
        this.layout = layout;
        this.toDispose.pushAll([this.header, this.viewer, this.empty]);
        this.toDispose.push(this.model.onDidChange(() => this.sync()));
        this.toDispose.push(this.extensions.onDidChange(() => this.sync()));
        this.extensions.connect();
        this.sync();
    }

    protected sync(): void {
        this.header.update();
        const d = this.model.device;
        const r = d?.result;
        if (r) {
            this.empty.hide();
            this.viewer.show();
            // 同一个文件重新生成过（built 变了）也要重新加载
            const key = `${r.gds}@${r.built ?? ''}`;
            if (key !== this.shown) {
                const first = !this.shown || !this.shown.startsWith(`${r.gds}@`);
                this.shown = key;
                if (first) {
                    this.viewer.setOptions({ file: r.gds, layerProps: r.lyp });
                } else {
                    this.viewer.reload();
                }
            }
        } else {
            this.viewer.hide();
            this.empty.show();
            this.empty.node.textContent = !d ? selectDeviceHint()
                : this.model.building.has(d.name) ? nls.localize('lightningflow/pds/generatingLayout', 'Generating the layout…')
                    : this.noLayoutText(d.task ?? d.proposed);
        }
    }

    protected noLayoutText(task: PdsTask | undefined): string {
        if (task?.method === 'parametric') {
            return nls.localize('lightningflow/pds/noLayoutParametric', 'No layout yet. Generate it from the Design Region tab or with ▶ in the Devices list.');
        }
        return (task && this.extensions.noLayoutHint(task)) ?? nls.localize('lightningflow/pds/noLayout', 'No layout yet.');
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        this.sync();
    }
}
