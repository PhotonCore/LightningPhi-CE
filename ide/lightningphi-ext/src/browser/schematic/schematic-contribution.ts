import { inject, injectable } from '@theia/core/shared/inversify';
import { AbstractViewContribution, FrontendApplicationContribution, OpenHandler, Widget } from '@theia/core/lib/browser';
import URI from '@theia/core/lib/common/uri';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { MenuModelRegistry } from '@theia/core/lib/common/menu';
import { SelectionService } from '@theia/core/lib/common/selection-service';
import { UriAwareCommandHandler } from '@theia/core/lib/common/uri-command-handler';
import { backendFsPath } from '../backend-fs-path';
import { NavigatorContextMenu } from '@theia/navigator/lib/browser/navigator-contribution';
import { isSchematicPath, sourceKind } from '../../common/schematic-protocol';
import { SchematicFilesWidget } from './schematic-files-widget';
import { SchematicManager } from './schematic-manager';
import { nls } from '@theia/core/lib/common/nls';

export const OPEN_SCHEMATIC_COMMAND = { id: 'lightningflow.schematic.open', label: nls.localize('lightningflow/schematic/openCommand', 'LightningPhi™: Open Schematic') };

/**
 * 导航栏的 Schematic 入口。.sv / .v 和 SPICE 网表默认仍用编辑器打开（要编辑它）；框图从资源管理器右键 Open Schematic 或左侧视图进入。
 * Xschem 原理图（.sch）默认在这里打开（文本没法读），要看文本用 Open With 选编辑器。
 */
@injectable()
export class SchematicContribution extends AbstractViewContribution<SchematicFilesWidget> implements FrontendApplicationContribution, OpenHandler {

    readonly id = 'lightningflow.schematic.opener';
    readonly label = nls.localize('lightningflow/schematic/xschemViewer', 'Xschem Schematic Viewer');

    @inject(SchematicManager)
    protected readonly manager!: SchematicManager;

    @inject(SelectionService)
    protected readonly selectionService!: SelectionService;

    constructor() {
        super({
            widgetId: SchematicFilesWidget.ID,
            widgetName: SchematicFilesWidget.LABEL,
            defaultWidgetOptions: { area: 'left', rank: 57 },
            toggleCommandId: 'lightningflow.schematic.toggle',
        });
    }

    /** 首次打开和恢复旧布局时都执行，保证导航栏上始终有 Schematic 图标 */
    async onDidInitializeLayout(): Promise<void> {
        await this.openView({ activate: false, reveal: false });
    }

    override registerCommands(commands: CommandRegistry): void {
        super.registerCommands(commands);
        commands.registerCommand(OPEN_SCHEMATIC_COMMAND, UriAwareCommandHandler.MonoSelect(this.selectionService, {
            execute: async uri => {
                await this.openView({ activate: false, reveal: true });
                await this.manager.open({ file: backendFsPath(uri) });
            },
            isEnabled: uri => uri.scheme === 'file' && isSchematicPath(uri.path.base),
            isVisible: uri => uri.scheme === 'file' && isSchematicPath(uri.path.base),
        }));
    }

    /** 高于文本编辑器（100）；用户在设置里指定默认打开方式时（100000）让位 */
    canHandle(uri: URI): number {
        return uri.scheme === 'file' && sourceKind(uri.path.base) === 'xschem' ? 500 : 0;
    }

    async open(uri: URI): Promise<Widget> {
        await this.openView({ activate: false, reveal: true });
        return this.manager.open({ file: backendFsPath(uri) });
    }

    override registerMenus(menus: MenuModelRegistry): void {
        super.registerMenus(menus);
        menus.registerMenuAction(NavigatorContextMenu.NAVIGATION, {
            commandId: OPEN_SCHEMATIC_COMMAND.id,
            label: nls.localize('lightningflow/schematic/openSchematic', 'Open Schematic'),
            order: 'z1',
        });
    }
}
