import { PDS_CONTAINER_ID, PDS_DEVICES_PART_ID } from './pds-parts';
import { PDS_DESIGN_WIDGET_ID, PDS_FLOORPLAN_WIDGET_ID, PDS_STRUCTURE_WIDGET_ID } from './pds-tabs';
import { ViewRegistration } from '../view-registration';

/** LightningPDS 视图的登记（公开侧）：Design Region / Structure 标签页；商业侧再登记同 id 补自己的标签页 */
export const pdsView: ViewRegistration = {
    id: 'pds',
    viewId: PDS_CONTAINER_ID,
    order: 50,
    mainAreaIds: [PDS_DESIGN_WIDGET_ID, PDS_STRUCTURE_WIDGET_ID, PDS_FLOORPLAN_WIDGET_ID],
    refreshable: [PDS_DEVICES_PART_ID],
    creatable: [PDS_DEVICES_PART_ID],
    homeModules: ['pds'],
};
