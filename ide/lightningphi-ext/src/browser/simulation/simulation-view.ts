import { nls } from '@theia/core/lib/common/nls';
import { SIMULATION_WIDGET_ID } from '../main-area-scope';
import { ViewRegistration } from '../view-registration';
import { WaveformViewerWidget } from '../waveform/waveform-viewer-widget';
import { SIM_RUN_WIDGET_ID } from './sim-run-widget';
import { SIM_RUNS_ID } from './sim-runs-part';
import { SIM_SUITES_ID, SIM_WAVEFORMS_ID } from './simulation-parts';
import { SIM_TOOLCHAIN_ID } from './toolchain-part';

/** Simulation 视图的登记：Run 标签页与 Surfer 波形标签页归它 */
export const simulationView: ViewRegistration = {
    id: 'simulation',
    viewId: SIMULATION_WIDGET_ID,
    order: 70,
    mainAreaIds: [SIM_RUN_WIDGET_ID],
    match: w => w instanceof WaveformViewerWidget,
    emptyHint: () => nls.localize('lightningflow/workbench/emptySimulation', 'Open a waveform on the left, or start a new Surfer tab.'),
    refreshable: [SIM_WAVEFORMS_ID, SIM_SUITES_ID, SIM_RUNS_ID, SIM_TOOLCHAIN_ID],
    creatable: [SIM_RUNS_ID],
    homeModules: ['simulation'],
};
