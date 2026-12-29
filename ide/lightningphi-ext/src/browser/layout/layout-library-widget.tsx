import * as React from 'react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { backendFsPath } from '../backend-fs-path';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { GdsfactoryService, PdkWithPcells } from '../../common/gdsfactory-protocol';
import { PDK_ROOT_DEFAULT, PDK_ROOT_PREF } from '../../common/chips';
import { Pane } from '../pane/pane';
import { GfLibraryView } from './gf-library';
import { PdkPcellView } from './pdk-pcell-library';
import { LayoutManager } from './layout-manager';
import { nls } from '@theia/core/lib/common/nls';

/** Library 里选的是哪个库：gdsfactory 通用 PDK（光子器件），或某个 PDK 自带的 PCell */
const GENERIC = 'gdsfactory-generic';
const STORAGE_KEY = 'lightningflow.layout.library';
/** gLayout 模拟单元库的选项前缀 */
const ANALOG = 'glayout:';

/**
 * Layout 视图的 Library section：上面选库，下面是器件列表。
 * gdsfactory 通用 PDK 的器件（gf-library.tsx），或装好的 PDK 自带的 KLayout PCell（pdk-pcell-library.tsx）。
 */
@injectable()
export class LayoutLibraryWidget extends ReactWidget {

    static readonly ID = 'lightningflow:layout-library';
    static readonly LABEL = nls.localize('lightningflow/layout/library', 'Library');

    @inject(GdsfactoryService)
    protected readonly gdsfactory!: GdsfactoryService;

    @inject(LayoutManager)
    protected readonly manager!: LayoutManager;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    @inject(PreferenceService)
    protected readonly preferences!: PreferenceService;

    protected roots: string[] = [];
    protected pdks: PdkWithPcells[] = [];
    /** 能用 gLayout 模拟单元库的 PDK；选项值为 glayout:<pdk> */
    protected analogPdks: PdkWithPcells[] = [];
    protected source = GENERIC;

    @postConstruct()
    protected init(): void {
        this.id = LayoutLibraryWidget.ID;
        this.title.label = LayoutLibraryWidget.LABEL;
        this.title.caption = nls.localize('lightningflow/layout/libraryCaption3', 'Component library: gdsfactory generic PDK, the PCells of a process PDK, or gLayout analog cells');
        this.addClass('lf-layout-files');
        try {
            this.source = localStorage.getItem(STORAGE_KEY) || GENERIC;
        } catch {
            // 浏览器存储不可用时用缺省
        }
        this.load();
        this.toDispose.push(this.workspace.onWorkspaceChanged(() => this.load()));
    }

    protected get pdkRoot(): string {
        return this.preferences.get<string>(PDK_ROOT_PREF, PDK_ROOT_DEFAULT) || PDK_ROOT_DEFAULT;
    }

    protected async load(): Promise<void> {
        this.roots = (await this.workspace.roots).map(r => backendFsPath(r.resource));
        [this.pdks, this.analogPdks] = await Promise.all([this.gdsfactory.pdksWithPcells(this.roots, this.pdkRoot), this.gdsfactory.analogPdks(this.roots, this.pdkRoot)]);
        if (this.source !== GENERIC && !this.pdks.some(p => p.pdk === this.source) && !this.analogPdks.some(p => `${ANALOG}${p.pdk}` === this.source)) {
            this.source = GENERIC;
        }
        this.update();
    }

    protected choose(source: string): void {
        this.source = source;
        try {
            localStorage.setItem(STORAGE_KEY, source);
        } catch {
            // 同上
        }
        this.update();
    }

    protected render(): React.ReactNode {
        const open = (file: string, layerProps?: string) => this.manager.open({ file, layerProps });
        return <Pane>
            <div className='lf-layout-lib-source'>
                <select className='theia-select' value={this.source} title={nls.localize('lightningflow/layout/librarySource', 'Component library')}
                    onChange={e => this.choose(e.currentTarget.value)}>
                    <option value={GENERIC}>{nls.localize('lightningflow/layout/genericPdk', 'gdsfactory generic PDK (photonics)')}</option>
                    {this.pdks.map(p => <option key={p.pdk} value={p.pdk}>
                        {`${p.label} PCells${p.chips.length ? ` · ${p.chips.join(', ')}` : ''}`}</option>)}
                    {this.analogPdks.map(p => <option key={`${ANALOG}${p.pdk}`} value={`${ANALOG}${p.pdk}`}>
                        {`${nls.localize('lightningflow/layout/analogCells', 'Analog cells (gLayout)')} · ${p.label}${p.chips.length ? ` · ${p.chips.join(', ')}` : ''}`}</option>)}
                </select>
            </div>
            {this.source === GENERIC
                ? <GfLibraryView service={this.gdsfactory} outDir={this.roots[0] ? `${this.roots[0]}/out/layout/gdsfactory` : undefined} open={open} />
                : this.source.startsWith(ANALOG)
                    ? <PdkPcellView key={this.source} kind='glayout' service={this.gdsfactory} pdk={this.source.slice(ANALOG.length)} pdkRoot={this.pdkRoot} roots={this.roots} open={open} />
                    : <PdkPcellView key={this.source} service={this.gdsfactory} pdk={this.source} pdkRoot={this.pdkRoot} roots={this.roots} open={open} />}
        </Pane>;
    }
}
