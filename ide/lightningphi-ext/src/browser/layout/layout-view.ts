import { nls } from '@theia/core/lib/common/nls';
import { LAYOUT_WIDGET_ID } from '../main-area-scope';
import { ViewRegistration } from '../view-registration';
import { LayoutFilesWidget } from './layout-files-widget';
import { LayoutViewerWidget } from './layout-viewer-widget';

/** Layout 视图的登记：GDS 查看标签页归它；PIC 版图相关的 Home 模块都打开这里 */
export const layoutView: ViewRegistration = {
    id: 'layout',
    viewId: LAYOUT_WIDGET_ID,
    order: 80,
    match: w => w instanceof LayoutViewerWidget,
    emptyHint: () => nls.localize('lightningflow/workbench/emptyLayout', 'Open a GDS file on the left, or generate a component from the library.'),
    refreshable: [LayoutFilesWidget.ID],
    homeModules: ['picdown', 'implementation'],
};
