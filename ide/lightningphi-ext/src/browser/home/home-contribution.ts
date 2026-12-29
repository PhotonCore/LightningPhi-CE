import { inject, injectable } from '@theia/core/shared/inversify';
import { AbstractViewContribution, FrontendApplicationContribution } from '@theia/core/lib/browser';
import { HomeManager } from './home-manager';
import { HomeViewWidget } from './home-view-widget';

/** 导航栏最上面的 Home 入口 */
@injectable()
export class HomeContribution extends AbstractViewContribution<HomeViewWidget> implements FrontendApplicationContribution {

    @inject(HomeManager)
    protected readonly manager!: HomeManager;

    constructor() {
        super({
            widgetId: HomeViewWidget.ID,
            widgetName: HomeViewWidget.LABEL,
            defaultWidgetOptions: { area: 'left', rank: 10 },
            toggleCommandId: 'lightningflow.home.toggle',
        });
    }

    /** 保证导航栏上始终有 Home 图标；Home 视图正显示着时补上主区域的流程图 */
    async onDidInitializeLayout(): Promise<void> {
        const widget = await this.openView({ activate: false, reveal: false });
        if (widget.isVisible) {
            await this.manager.show();
        }
    }
}
