import { inject, injectable } from '@theia/core/shared/inversify';
import { ApplicationShell, ConfirmDialog, WidgetManager } from '@theia/core/lib/browser';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { nls } from '@theia/core/lib/common/nls';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { LARGE_LAYOUT_MB_DEFAULT, LARGE_LAYOUT_MB_PREF, formatMb, isLargeLayout } from '../../common/layout-size-guard';
import { LayoutViewerOptions, LayoutViewerWidget } from './layout-viewer-widget';

@injectable()
export class LayoutManager {

    @inject(WidgetManager)
    protected readonly widgetManager!: WidgetManager;

    @inject(ApplicationShell)
    protected readonly shell!: ApplicationShell;

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(PreferenceService)
    protected readonly preferences!: PreferenceService;

    /**
     * 打开或切到这个版图文件的 tab。文件超过设置的大小（缺省 200 MB）时先问一次，用户取消返回 undefined；
     * 已经开着的 tab 直接切过去，不再问。调用方已经自己问过（confirmLarge）就传 confirmed，不再问第二遍
     */
    async open(options: LayoutViewerOptions, confirmed = false): Promise<LayoutViewerWidget | undefined> {
        if (!confirmed && !await this.confirmLarge(options.file)) {
            return undefined;
        }
        const viewer = await this.widgetManager.getOrCreateWidget<LayoutViewerWidget>(LayoutViewerWidget.FACTORY_ID, options);
        // 同一个文件的 tab 已经开着、但参数变了（比如刚跑完 DRC，要带上报告）：换参数重新加载
        if (JSON.stringify(viewer.storeState()) !== JSON.stringify(options)) {
            viewer.setOptions(options);
        }
        if (!viewer.isAttached) {
            await this.shell.addWidget(viewer, { area: 'main' });
        }
        await this.shell.activateWidget(viewer.id);
        return viewer;
    }

    viewers(): LayoutViewerWidget[] {
        return this.shell.getWidgets('main').filter((w): w is LayoutViewerWidget => w instanceof LayoutViewerWidget);
    }

    protected isOpen(file: string): boolean {
        return this.viewers().some(v => v.id === LayoutViewerWidget.idFor(file));
    }

    /**
     * 大版图护栏：超过阈值弹确认（“large layout, loading may take a while”）；读不到大小不拦，已经开着的 tab 不问。
     * 返回 false = 用户取消，调用方不要再切视图 / 开 tab
     */
    async confirmLarge(file: string): Promise<boolean> {
        if (this.isOpen(file)) {
            return true;
        }
        const mb = this.preferences.get<number>(LARGE_LAYOUT_MB_PREF, LARGE_LAYOUT_MB_DEFAULT);
        const bytes = await this.fileService.resolve(FileUri.create(file), { resolveMetadata: true }).then(s => s.size, (): undefined => undefined);
        if (!isLargeLayout(bytes, mb)) {
            return true;
        }
        const name = file.split('/').pop() ?? file;
        return !!await new ConfirmDialog({
            title: nls.localize('lightningflow/layout/largeTitle', 'Large layout'),
            msg: nls.localize('lightningflow/layout/largeMsg', 'Large layout ({0}): loading may take a while. Open {1} anyway?', formatMb(bytes!), name),
            ok: nls.localize('lightningflow/layout/largeOpen', 'Open anyway'),
            cancel: nls.localize('lightningflow/layout/largeCancel', 'Cancel'),
        }).open();
    }
}
