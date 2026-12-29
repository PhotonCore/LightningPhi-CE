import { inject, injectable } from '@theia/core/shared/inversify';
import { ApplicationShell, WidgetManager } from '@theia/core/lib/browser';
import { HomeWidget } from './home-widget';

@injectable()
export class HomeManager {

    @inject(WidgetManager)
    protected readonly widgetManager!: WidgetManager;

    @inject(ApplicationShell)
    protected readonly shell!: ApplicationShell;

    /** 主区域显示流程图（常驻、不可关闭），不抢焦点 */
    async show(): Promise<void> {
        const widget = await this.widgetManager.getOrCreateWidget<HomeWidget>(HomeWidget.ID);
        if (!widget.isAttached) {
            await this.shell.addWidget(widget, { area: 'main' });
        }
        if (!widget.isVisible) {
            await this.shell.revealWidget(widget.id);
        }
    }
}
