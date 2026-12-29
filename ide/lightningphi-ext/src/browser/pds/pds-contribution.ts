import { inject, injectable } from '@theia/core/shared/inversify';
import { AbstractViewContribution, FrontendApplicationContribution, QuickInputService } from '@theia/core/lib/browser';
import { Command, CommandRegistry } from '@theia/core/lib/common/command';
import { nls } from '@theia/core/lib/common/nls';
import { PDS_CONTAINER_ID, PDS_SPEC_FROM_RUN_ID, PdsDevicesPart } from './pds-parts';
import { PdsModel } from './pds-model';
import { PdsMethodExtensions } from './pds-method-extension';

export const PDS_SPEC_FROM_RUN_COMMAND: Command = {
    id: PDS_SPEC_FROM_RUN_ID,
    label: nls.localize('lightningflow/pds/specFromRunCommand', 'LightningPDS: Load PIC Spec From a DSE Run…'),
};

/** 导航栏的 LightningPDS 入口（LightningDSE 之后） */
@injectable()
export class PdsContribution extends AbstractViewContribution<PdsDevicesPart> implements FrontendApplicationContribution {

    @inject(PdsModel)
    protected readonly model!: PdsModel;

    @inject(PdsMethodExtensions)
    protected readonly extensions!: PdsMethodExtensions;

    @inject(QuickInputService)
    protected readonly quickInput!: QuickInputService;

    constructor() {
        super({
            viewContainerId: PDS_CONTAINER_ID,
            widgetId: 'lightningflow:pds-devices',
            widgetName: 'LightningPDS™',
            defaultWidgetOptions: { area: 'left', rank: 55 },
            toggleCommandId: 'lightningflow.pds.toggle',
        });
    }

    /** 首次打开和恢复旧布局时都执行，保证导航栏上始终有 LightningPDS 图标 */
    async onDidInitializeLayout(): Promise<void> {
        await this.openView({ activate: false, reveal: false });
    }

    override registerCommands(commands: CommandRegistry): void {
        super.registerCommands(commands);
        commands.registerCommand(PDS_SPEC_FROM_RUN_COMMAND, { execute: () => this.pickSpecRun(), isVisible: () => this.extensions.any, isEnabled: () => this.extensions.any });
    }

    /** 选 out/runs/ 下的一次运行，读它 dse / pic 环节输出的 PIC spec；选「none」回到只读 pic/spec/ */
    protected async pickSpecRun(): Promise<void> {
        const none = { label: nls.localize('lightningflow/pds/specRunNone', 'None'), description: nls.localize('lightningflow/pds/specRunNoneHint', 'only pic/spec/'), id: undefined as string | undefined };
        const runs = (await this.model.listSpecRuns()).map(r => ({
            label: r.id, id: r.id as string | undefined,
            description: r.hasSpecStage ? undefined : nls.localize('lightningflow/pds/specRunNoSpecStage', 'no dse / pic stage'),
        }));
        const pick = await this.quickInput.showQuickPick([none, ...runs], {
            placeholder: nls.localize('lightningflow/pds/specRunPlaceholder', 'Run under out/runs/ whose dse/pic/*.pic.json or pic/*.pic.json to show next to pic/spec/'),
        });
        if (pick) {
            await this.model.setSpecRun(pick.id);
            await this.openView({ activate: false, reveal: true });
        }
    }
}
