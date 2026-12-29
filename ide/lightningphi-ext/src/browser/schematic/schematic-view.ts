import { nls } from '@theia/core/lib/common/nls';
import { SCHEMATIC_WIDGET_ID } from '../main-area-scope';
import { ViewRegistration } from '../view-registration';
import { SchematicWidget } from './schematic-widget';
import { XschemWidget } from './xschem-widget';

/** Schematic 视图的登记：层次图与 xschem 标签页归它 */
export const schematicView: ViewRegistration = {
    id: 'schematic',
    viewId: SCHEMATIC_WIDGET_ID,
    order: 60,
    match: w => w instanceof SchematicWidget || w instanceof XschemWidget,
    emptyHint: () => nls.localize('lightningflow/workbench/emptySchematic', 'Pick an RTL file or a file list on the left to draw its hierarchy.'),
    refreshable: [SCHEMATIC_WIDGET_ID],
};
