import { inject, injectable, interfaces, named } from '@theia/core/shared/inversify';
import { ApplicationShell, WidgetManager } from '@theia/core/lib/browser';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';

export const PDS_DESIGN_WIDGET_ID = 'lightningflow:pds-design';
export const PDS_STRUCTURE_WIDGET_ID = 'lightningflow:pds-structure';
export const PDS_FLOORPLAN_WIDGET_ID = 'lightningflow:pds-floorplan';

/** LightningPDS 主区域的一个常驻标签页；公开侧登记 Design Region / Structure，商业侧登记自己的（Circuit、Optimization、Fields & Spectra） */
export const PdsTabRegistration = Symbol('PdsTabRegistration');
export interface PdsTabRegistration {
    /** widget 工厂 id */
    widgetId: string;
    /** 标签页顺序，小的靠前（Circuit 10、Design Region 20、Optimization 30、Fields & Spectra 40、Structure 50） */
    order: number;
}
export const bindPdsTab = (bind: interfaces.Bind, tab: PdsTabRegistration): void => { bind(PdsTabRegistration).toConstantValue(tab); };

/** LightningPDS 在主区域的常驻标签页：打开哪些由 PdsTabRegistration 的登记决定 */
@injectable()
export class PdsTabs {

    @inject(WidgetManager)
    protected readonly widgetManager!: WidgetManager;

    @inject(ApplicationShell)
    protected readonly shell!: ApplicationShell;

    @inject(ContributionProvider) @named(PdsTabRegistration)
    protected readonly registrations!: ContributionProvider<PdsTabRegistration>;

    async show(structure = false): Promise<void> {
        const ids = [...this.registrations.getContributions()].sort((a, b) => a.order - b.order).map(t => t.widgetId);
        const widgets = [];
        for (const id of ids) {
            widgets.push(await this.widgetManager.getOrCreateWidget(id));
        }
        // 先全部建好再按顺序挂；参照是前一个标签页（不管它是新挂的还是原来就在）
        let ref: typeof widgets[number] | undefined;
        for (const w of widgets) {
            if (!w.isAttached) {
                await this.shell.addWidget(w, ref ? { area: 'main', mode: 'tab-after', ref } : { area: 'main' });
            }
            ref = w;
        }
        if (structure && ids.includes(PDS_STRUCTURE_WIDGET_ID)) {
            await this.shell.revealWidget(PDS_STRUCTURE_WIDGET_ID);
        } else if (!widgets.some(w => w.isVisible)) {
            await this.shell.revealWidget(ids.includes(PDS_DESIGN_WIDGET_ID) ? PDS_DESIGN_WIDGET_ID : ids[0]);
        }
    }
}
