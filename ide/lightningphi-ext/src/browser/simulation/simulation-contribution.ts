import { inject, injectable } from '@theia/core/shared/inversify';
import { AbstractViewContribution, CommonMenus, FrontendApplicationContribution, OpenHandler, OpenerOptions, Widget } from '@theia/core/lib/browser';
import { TabBarToolbarContribution, TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { MenuModelRegistry } from '@theia/core/lib/common/menu';
import URI from '@theia/core/lib/common/uri';
import { SurferSetup, isWaveformPath } from '../../common/waveform-protocol';

/** 打开波形时可以带上 Surfer 的设置（加哪些信号、时间单位） */
export interface WaveformOpenerOptions extends OpenerOptions {
    surfer?: SurferSetup;
}
import { WaveformManager } from '../waveform/waveform-manager';
import { WaveformViewerWidget } from '../waveform/waveform-viewer-widget';
import { SIM_WAVEFORMS_ID, SimWaveformsWidget } from './simulation-parts';
import { SIM_RUNS_ID, SimRunsWidget } from './sim-runs-part';
import { SIMULATION_WIDGET_ID } from '../main-area-scope';
import { nls } from '@theia/core/lib/common/nls';

export const RUN_SIMULATION_COMMAND = { id: 'lightningflow.simulation.run', label: nls.localize('lightningflow/simulation/runCommand', 'LightningPhi™: Run Simulation…') };
export const NEW_SURFER_TAB_COMMAND = { id: 'lightningflow.waveform.newTab', label: nls.localize('lightningflow/simulation/newSurferTabCommand', 'LightningPhi™: New Surfer Tab') };

/**
 * 导航栏的 Simulation 入口，以及 .vcd / .fst / .ghw 的默认打开方式：
 * 从资源管理器打开波形文件时切到 Simulation 视图，并在主区域的 Surfer 标签页里加载。
 */
@injectable()
export class SimulationContribution extends AbstractViewContribution<SimWaveformsWidget> implements OpenHandler, FrontendApplicationContribution, TabBarToolbarContribution {

    readonly id = 'lightningflow.waveform.opener';
    readonly label = 'Surfer (LightningPhi™)';

    @inject(WaveformManager)
    protected readonly waveforms!: WaveformManager;

    constructor() {
        super({
            viewContainerId: SIMULATION_WIDGET_ID,
            widgetId: SIM_WAVEFORMS_ID,
            widgetName: nls.localize('lightningflow/workbench/simulation', 'Simulation'),
            defaultWidgetOptions: { area: 'left', rank: 55 },
            toggleCommandId: 'lightningflow.simulation.toggle',
        });
    }

    /** 首次打开和恢复旧布局时都执行，保证导航栏上始终有 Simulation 图标 */
    async onDidInitializeLayout(): Promise<void> {
        await this.openView({ activate: false, reveal: false });
    }

    override registerCommands(commands: CommandRegistry): void {
        super.registerCommands(commands);
        commands.registerCommand(NEW_SURFER_TAB_COMMAND, {
            execute: () => this.waveforms.openBlank(),
        });
        // Run Simulation：可以带设计点的相对路径（LightningDSE 的设计点上点「仿真」）
        commands.registerCommand(RUN_SIMULATION_COMMAND, {
            execute: async (design?: unknown) => {
                await this.shell.revealWidget(SIMULATION_WIDGET_ID);
                const runs = await this.widgetManager.getOrCreateWidget<SimRunsWidget>(SIM_RUNS_ID);
                await runs.create(typeof design === 'string' ? design : undefined);
            },
        });
    }

    /** Waveforms 分节标题栏的 “新建 Surfer 标签页” 按钮 */
    registerToolbarItems(registry: TabBarToolbarRegistry): void {
        registry.registerItem({
            id: 'lightningflow.pane.newSurferTab', command: NEW_SURFER_TAB_COMMAND.id, icon: 'codicon codicon-add',
            tooltip: nls.localize('lightningflow/simulation/newSurferTab', 'New Surfer Tab'), priority: 5,
            isVisible: (w: unknown) => w instanceof Widget && w.id === SIM_WAVEFORMS_ID,
        });
    }

    override registerMenus(menus: MenuModelRegistry): void {
        super.registerMenus(menus);
        menus.registerMenuAction(CommonMenus.VIEW_VIEWS, {
            commandId: NEW_SURFER_TAB_COMMAND.id,
            label: nls.localize('lightningflow/simulation/newSurferTab', 'New Surfer Tab'),
        });
    }

    /** 高于 Surfer 插件自定义编辑器（500）和文本编辑器；用户在设置里指定默认打开方式时（100000）让位 */
    canHandle(uri: URI): number {
        return uri.scheme === 'file' && isWaveformPath(uri.path.toString()) ? 5000 : 0;
    }

    async open(uri: URI, options?: WaveformOpenerOptions): Promise<WaveformViewerWidget> {
        await this.openView({ activate: false, reveal: true });
        return this.waveforms.open(uri, options?.surfer);
    }
}
