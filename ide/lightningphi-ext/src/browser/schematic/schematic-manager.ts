import { inject, injectable } from '@theia/core/shared/inversify';
import { ApplicationShell, Widget, WidgetManager } from '@theia/core/lib/browser';
import { sourceKind } from '../../common/schematic-protocol';
import { SchematicOptions, SchematicWidget } from './schematic-widget';
import { XschemWidget } from './xschem-widget';

@injectable()
export class SchematicManager {

    @inject(WidgetManager)
    protected readonly widgetManager!: WidgetManager;

    @inject(ApplicationShell)
    protected readonly shell!: ApplicationShell;

    /** 打开或切到这个文件的 tab：Xschem 原理图用 SVG 查看器，RTL 和 SPICE 网表画层次框图 */
    async open(options: SchematicOptions): Promise<Widget> {
        const factory = sourceKind(options.file) === 'xschem' ? XschemWidget.FACTORY_ID : SchematicWidget.FACTORY_ID;
        const widget = await this.widgetManager.getOrCreateWidget(factory, factory === XschemWidget.FACTORY_ID ? { file: options.file } : options);
        if (!widget.isAttached) {
            await this.shell.addWidget(widget, { area: 'main' });
        }
        await this.shell.activateWidget(widget.id);
        return widget;
    }
}
