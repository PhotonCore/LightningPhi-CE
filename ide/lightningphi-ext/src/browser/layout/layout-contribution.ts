import { inject, injectable } from '@theia/core/shared/inversify';
import { AbstractViewContribution, FrontendApplicationContribution, OpenHandler } from '@theia/core/lib/browser';
import URI from '@theia/core/lib/common/uri';
import { backendFsPath } from '../backend-fs-path';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { isLayoutPath } from '../../common/layout-protocol';
import { LAYOUT_CONTAINER_ID, LayoutFilesWidget } from './layout-files-widget';
import { LayoutManager } from './layout-manager';
import { LayoutViewerWidget } from './layout-viewer-widget';
import { WorkspaceIndex } from '../workspace-index';
import { nls } from '@theia/core/lib/common/nls';

/** 导航栏的 Layout 入口，以及 .gds / .oas 的默认打开方式（在资源管理器里点版图文件用 KLayout 查看器打开） */
@injectable()
export class LayoutContribution extends AbstractViewContribution<LayoutFilesWidget> implements OpenHandler, FrontendApplicationContribution {

    readonly id = 'lightningflow.layout.opener';
    readonly label = nls.localize('lightningflow/layout/opener', 'KLayout viewer (LightningPhi™)');

    @inject(LayoutManager)
    protected readonly manager!: LayoutManager;

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(WorkspaceIndex)
    protected readonly index!: WorkspaceIndex;

    constructor() {
        super({
            viewContainerId: LAYOUT_CONTAINER_ID,
            widgetId: LayoutFilesWidget.ID,
            widgetName: nls.localize('lightningflow/workbench/layout', 'Layout'),
            defaultWidgetOptions: { area: 'left', rank: 58 },
            toggleCommandId: 'lightningflow.layout.toggle',
        });
    }

    /** 首次打开和恢复旧布局时都执行，保证导航栏上始终有 Layout 图标 */
    async onDidInitializeLayout(): Promise<void> {
        await this.openView({ activate: false, reveal: false });
    }

    canHandle(uri: URI): number {
        return uri.scheme === 'file' && isLayoutPath(uri.path.toString()) ? 5000 : 0;
    }

    async open(uri: URI): Promise<LayoutViewerWidget | undefined> {
        const file = backendFsPath(uri);
        // 大版图先问：取消就什么都不做（连 Layout 视图也不切过去，主区域的标签页随视图切换）
        if (!await this.manager.confirmLarge(file)) {
            return undefined;
        }
        await this.openView({ activate: false, reveal: true });
        // 正在打开的版图一定要在左侧 GDS 列表里（刚由环节写出、监听还没报到时也是）
        void this.index.note(file);
        const lyp = uri.parent.resolve(`${uri.path.base.replace(/\.(gds2?|gdsii|gds\.gz|oas|oasis)$/i, '')}.lyp`);
        const layerProps = await this.fileService.exists(lyp) ? backendFsPath(lyp) : undefined;
        return this.manager.open({ file, layerProps }, true);
    }
}
