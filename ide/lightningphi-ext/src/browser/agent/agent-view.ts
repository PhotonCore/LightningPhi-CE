import { ViewRegistration } from '../view-registration';
import { AGENT_CONTAINER_ID, AGENT_CONNECTED_PART_ID, AGENT_FLOW_PART_ID, AGENT_RUNS_PART_ID, AGENT_SESSIONS_PART_ID } from './agent-parts';
import { AGENT_CHAT_WIDGET_ID, AGENT_REQUIREMENTS_WIDGET_ID, AGENT_WORKSPACE_WIDGET_ID } from './agent-workspace-widget';

/** LightningAgent 视图的登记：导航栏位置、主区域的 Chat / Requirements / Workspace 标签页、标题栏的刷新与新建 */
export const agentView: ViewRegistration = {
    id: 'agent',
    viewId: AGENT_CONTAINER_ID,
    order: 10,
    mainAreaIds: [AGENT_WORKSPACE_WIDGET_ID, AGENT_CHAT_WIDGET_ID, AGENT_REQUIREMENTS_WIDGET_ID],
    refreshable: [AGENT_SESSIONS_PART_ID, AGENT_CONNECTED_PART_ID, AGENT_RUNS_PART_ID, AGENT_FLOW_PART_ID],
    creatable: [AGENT_SESSIONS_PART_ID],
    homeModules: ['agent'],
};
