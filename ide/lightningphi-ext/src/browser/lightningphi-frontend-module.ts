import './msgpack-errors';
import { FileServiceContribution } from '@theia/filesystem/lib/browser/file-service';
import { UserStorageUpdateFix } from './user-storage-fix';
import { ContainerModule } from '@theia/core/shared/inversify';
import { bindContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { ViewPartRegistration, ViewRegistration, ViewRegistry, bindViewRegistration } from './view-registration';
import { bindCeFrontend } from './lightningphi-ce-frontend-module';
import { homeView } from './home/home-view';
import { agentView } from './agent/agent-view';
import { simulationView } from './simulation/simulation-view';
import { layoutView } from './layout/layout-view';
import { schematicView } from './schematic/schematic-view';
import { ProBinder, isMissingModule } from '../common/optional-module';
import { bindViewContribution, createTreeContainer, FrontendApplicationContribution, OpenHandler, WidgetFactory } from '@theia/core/lib/browser';
import { PreferenceContribution } from '@theia/core/lib/common/preferences/preference-schema';
import { ServiceConnectionProvider } from '@theia/core/lib/browser/messaging/service-connection-provider';
import { Agent, bindToolProvider } from '@theia/ai-core/lib/common';
import { ChatAgent } from '@theia/ai-chat/lib/common';
import { LAYOUT_SERVICE_PATH, LayoutService } from '../common/layout-protocol';
import { SCHEMATIC_SERVICE_PATH, SchematicService } from '../common/schematic-protocol';
import { GDSFACTORY_SERVICE_PATH, GdsfactoryService } from '../common/gdsfactory-protocol';
import { TOOLCHAIN_SERVICE_PATH, ToolchainService } from '../common/toolchain-protocol';
import { BrandingContribution } from './branding';
import { LightningPhiAgent } from './lightningphi-agent';
import { AgentChatInputWidget, AgentChatTreeWidget, AgentChatWidget } from './agent/agent-chat-widget';
import { ChatViewTreeWidget } from '@theia/ai-chat-ui/lib/browser/chat-tree-view/chat-view-tree-widget';
import { ChatFindWidget } from '@theia/ai-chat-ui/lib/browser/chat-find/chat-find-widget';
import { ChatFindHighlighter } from '@theia/ai-chat-ui/lib/browser/chat-find/chat-find-highlighter';
import { AIChatInputWidget } from '@theia/ai-chat-ui/lib/browser/chat-input-widget';
import { nls } from '@theia/core/lib/common/nls';
import { KnowledgeSource } from '../common/knowledge-protocol';
import { AgentConnections, createAgentPreferenceSchema } from './agent/agent-connections';
import { aiEndpointsPreferenceSchema } from './ai/ai-endpoints-preferences';
import { GitIdentityClient } from './git/git-identity-client';
import { GitIdentityRenderer, GitIdentityRendererContribution } from './git/git-identity-renderer';
import { gitIdentityPreferenceSchema } from './git/git-identity-preferences';
import { layoutPreferenceSchema } from './layout/layout-preferences';
import { GIT_IDENTITY_SERVICE_PATH, GitIdentityService } from '../common/git-identity';
import { AiEndpointsContribution } from './ai/ai-endpoints-contribution';
import { LfAgentsConfigurationCategory, LfAiSettingsRowService, LfGeneralConfigurationCategory, LfPreferenceTreeGenerator } from './ai/platform-model';
import { AgentsConfigurationCategory } from '@theia/ai-ide/lib/browser/ai-configuration/categories/agents-configuration-category';
import { GeneralConfigurationCategory } from '@theia/ai-ide/lib/browser/ai-configuration/categories/general-configuration-category';
import { platformModel } from './ai/platform-model-info';
import { AiSettingsRowService } from '@theia/ai-core-ui/lib/browser/ai-configuration/components/ai-settings-row-service';
import { PreferenceTreeGenerator } from '@theia/preferences/lib/browser/util/preference-tree-generator';
import { AiDefaultModelRenderer, AiDefaultModelRendererContribution, AiEndpointsRenderer, AiEndpointsRendererContribution } from './ai/ai-endpoints-renderer';
import { PreferenceNodeRendererContribution } from '@theia/preferences/lib/browser/views/components/preference-node-renderer-creator';
import { AgentContribution } from './agent/agent-contribution';
import { AGENT_SESSION_SERVICE_PATH, AgentSessionService } from '../common/agent-session';
import { AgentSessionActivity } from './agent/agent-session-activity';
import { AgentSessionContribution, AgentSessionWorkspace, GuardedChatToolRequestService, createAgentSessionPreferenceSchema } from './agent/agent-session-workspace';
import { FrontendChatToolRequestService } from '@theia/ai-chat/lib/browser/chat-tool-request-service';
import { AGENT_CONNECTED_PART_ID, AGENT_CONTAINER_ID, AGENT_OUTLINE_PART_ID, AGENT_SESSIONS_PART_ID, AgentConnectedPart, AgentOutlinePart, AgentSessionsPart } from './agent/agent-parts';
import { AgentSessions } from './agent/agent-sessions';
import { FlowApprovalDialog } from './agent/flow-approval';
import { FLOW_TOOL_SERVICE_PATH, FlowToolService } from '../common/flow-tools';
import { AGENT_WORKSPACE_WIDGET_ID, AgentWorkspaceWidget } from './agent/agent-workspace-widget';
import { LightningAgent } from './agent/lightning-agent';
import { AgentToolGroup } from './agent/agent-tool-group';
import { DesignAgentTools, FlowToolGroup } from './agent/design-tools';
import { PdkInfoToolGroup } from './agent/pdk-info-tool';
import { RequirementsModel } from './agent/requirements-model';
import { RequirementsWidget } from './agent/requirements-widget';

import { DetectToolchainTool } from './toolchain-tool';
import { WaveformManager } from './waveform/waveform-manager';
import { WaveformViewerOptions, WaveformViewerWidget } from './waveform/waveform-viewer-widget';
import { SimulationContribution } from './simulation/simulation-contribution';
import { MainAreaScopeService, SIMULATION_WIDGET_ID } from './main-area-scope';
import { ContextMenuGuard, SideBarOrder, WorkbenchTrimFilter } from './workbench-trim';
import { PreferenceTreeLabelProvider } from '@theia/preferences/lib/browser/util/preference-tree-label-provider';
import { LocalizedPreferenceLabelProvider } from './preference-titles';
import { HeaderBarContribution, HeaderBarWidget, LanguageMenuContribution, ManualContribution } from './header-bar';
import { PaneToolbarContribution } from './pane/pane-toolbar';
import { CommandContribution } from '@theia/core/lib/common/command';
import { MenuContribution } from '@theia/core/lib/common/menu';
import { TabBarToolbarContribution } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { HomeContribution } from './home/home-contribution';
import { HomeFlowContribution } from './home/home-flow';
import { HomeCardContribution } from './home/home-card';
import { ExamplesModel } from './home/examples-model';
import { exampleCards } from './home/examples-cards';
import { HomeManager } from './home/home-manager';
import { HomeNavigator } from './home/home-navigator';
import { HomeViewWidget } from './home/home-view-widget';
import { HomeWelcomeContribution } from './home/home-welcome';
import { GettingStartedContribution } from '@theia/getting-started/lib/browser/getting-started-contribution';
import { HomeWidget } from './home/home-widget';
import { SIM_FLOW_ID, SIM_SUITES_ID, SIM_TESTBENCHES_ID, SIM_WAVEFORMS_ID, SimFlowWidget, SimSuitesWidget, SimTestbenchesWidget, SimWaveformsWidget } from './simulation/simulation-parts';
import { SimulationModel } from './simulation/simulation-model';
import { ToolchainModel } from './simulation/toolchain-model';
import { SIM_TOOLCHAIN_ID, SimToolchainWidget } from './simulation/toolchain-part';
import { SIM_RUN_SERVICE_PATH, SimRunService } from '../common/sim-run-protocol';
import { SimRunsModel } from './simulation/sim-runs-model';
import { ChipContextModel } from './pane/chip-context';
import { ProcessSelect, ProcessSelectContribution } from './pane/process-select';
import { SimRunExtension, SimRunExtensions } from './simulation/sim-run-extension';
import { StageRunModel } from './simulation/stage-run-model';
import { RunArtifactModel } from './simulation/run-artifact-model';
import { RunStageModel } from './simulation/run-stage-model';
import { ProcessStaleModel } from './simulation/process-stale-model';
import { SERVER_CLOCK_SERVICE_PATH, ServerClockService } from '../common/server-clock-protocol';
import { ServerClock } from './server-clock';
import { PROCESS_SERVICE_PATH, ProcessService } from '../common/process-protocol';
import { SIM_RUNS_ID, SimRunsWidget } from './simulation/sim-runs-part';
import { SIM_RUN_WIDGET_ID, SimRunTabs, SimRunWidget } from './simulation/sim-run-widget';
import { bindViewContainer } from './pane/view-container';
import { KNOWLEDGE_SERVICE_PATH, KnowledgeService } from '../common/knowledge-protocol';
import { WORKSPACE_SESSIONS_SERVICE_PATH, WorkspaceSessionsService } from '../common/workspace-sessions';
import { WorkspaceSessions } from './workspace-sessions';
import { WorkspaceIndex } from './workspace-index';
import { WORKSPACE_INDEX_SERVICE_PATH, WorkspaceIndexService } from '../common/workspace-index-protocol';
import { LayoutContribution } from './layout/layout-contribution';
import { LAYOUT_CONTAINER_ID, LayoutFilesWidget } from './layout/layout-files-widget';
import { LayoutFloorplanWidget } from './layout/layout-floorplan-widget';
import { LayoutFloorplanModel } from './layout/layout-floorplan-model';
import { LayoutLibraryWidget } from './layout/layout-library-widget';
import { LayoutManager } from './layout/layout-manager';
import { LayoutViewerOptions, LayoutViewerWidget } from './layout/layout-viewer-widget';
import { SchematicContribution } from './schematic/schematic-contribution';
import { SchematicFilesWidget } from './schematic/schematic-files-widget';
import { SchematicSection } from './schematic/schematic-section';
import { SchematicManager } from './schematic/schematic-manager';
import { SchematicOptions, SchematicWidget } from './schematic/schematic-widget';
import { XschemOptions, XschemWidget } from './schematic/xschem-widget';

import { FilterContribution } from '@theia/core/lib/common/contribution-filter';
import '../../src/browser/style/index.css';
import '../../src/browser/style/home.css';
import '../../src/browser/style/pane.css';
import { PreferenceConfigurations } from '@theia/core/lib/common/preferences/preference-configurations';
import { IdePreferenceConfigurations } from '../common/ide-config-folder';

/** 商业侧绑定（lightningphi-pro-frontend-module.ts）：公开版导出树不含，缺省时只装配保留视图 */
let pro: { bindProFrontend: ProBinder } | undefined;
/** 商业版内置知识来源（agent/knowledge-defaults-pro.ts）：公开版导出树不含，缺省为空 */
let proKnowledgeSources: KnowledgeSource[] = [];
try {
    // 必须是 try 块里直接写的 require("字面量")：esbuild 只对这种写法放行缺失的模块（见 common/optional-module.ts）
    pro = require('./lightningphi-pro-frontend-module');
} catch (e) {
    if (!isMissingModule(e, 'lightningphi-pro-frontend-module')) {
        throw e;
    }
}
try {
    proKnowledgeSources = require('./agent/knowledge-defaults-pro').PRO_KNOWLEDGE_SOURCES;
} catch (e) {
    if (!isMissingModule(e, 'knowledge-defaults-pro')) {
        throw e;
    }
}

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    rebind(PreferenceConfigurations).to(IdePreferenceConfigurations).inSingletonScope();
    // 视图贡献点：各视图自己登记（导航栏顺序、主区域标签页归属、Home 导航目标、标题栏按钮），见 view-registration.ts
    bindContributionProvider(bind, ViewRegistration);
    bindContributionProvider(bind, ViewPartRegistration);
    bind(ViewRegistry).toSelf().inSingletonScope();
    // Home 的流程图与入口卡片：基础模块只有基础内容，商业侧经这两个贡献点补（home-flow.ts / home-card.ts）
    bindContributionProvider(bind, HomeFlowContribution);
    bindContributionProvider(bind, HomeCardContribution);
    // 三个最小示例（数字 / 光学 / 模拟）的 Generate 卡片：基础侧自带，不依赖商业绑定
    bind(ExamplesModel).toSelf().inSingletonScope();
    bind(HomeCardContribution).toDynamicValue(ctx => exampleCards(ctx.container.get(ExamplesModel))).inSingletonScope();
    bindViewRegistration(bind, homeView);
    bindViewRegistration(bind, agentView);
    bindViewRegistration(bind, simulationView);
    bindViewRegistration(bind, layoutView);
    bindViewRegistration(bind, schematicView);
    bind(UserStorageUpdateFix).toSelf().inSingletonScope();
    bind(FileServiceContribution).toService(UserStorageUpdateFix);
    bind(ToolchainService).toDynamicValue(ctx =>
        ServiceConnectionProvider.createProxy<ToolchainService>(ctx.container, TOOLCHAIN_SERVICE_PATH)
    ).inSingletonScope();
    bind(WorkbenchTrimFilter).toSelf().inSingletonScope();
    bind(FilterContribution).toService(WorkbenchTrimFilter);
    bind(HomeNavigator).toSelf().inSingletonScope();
    bind(HomeManager).toSelf().inSingletonScope();
    bindViewContribution(bind, HomeContribution);
    bind(FrontendApplicationContribution).toService(HomeContribution);
    // Welcome 页换成 Home（home-welcome.ts）
    bind(HomeWelcomeContribution).toSelf().inSingletonScope();
    rebind(GettingStartedContribution).toService(HomeWelcomeContribution);
    bind(HomeViewWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: HomeViewWidget.ID,
        createWidget: () => ctx.container.get<HomeViewWidget>(HomeViewWidget),
    })).inSingletonScope();
    bind(HomeWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: HomeWidget.ID,
        createWidget: () => ctx.container.get<HomeWidget>(HomeWidget),
    })).inSingletonScope();
    bind(PaneToolbarContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(PaneToolbarContribution);
    bind(TabBarToolbarContribution).toService(PaneToolbarContribution);
    bind(HeaderBarWidget).toSelf().inSingletonScope();
    bind(HeaderBarContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(HeaderBarContribution);
    bind(LanguageMenuContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(LanguageMenuContribution);
    bind(MenuContribution).toService(LanguageMenuContribution);
    bind(ManualContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(ManualContribution);
    bind(MenuContribution).toService(ManualContribution);
    bind(FrontendApplicationContribution).toService(ManualContribution);
    bind(SideBarOrder).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(SideBarOrder);
    bind(ContextMenuGuard).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(ContextMenuGuard);
    bind(MainAreaScopeService).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(MainAreaScopeService);
    bind(WaveformManager).toSelf().inSingletonScope();
    bindViewContribution(bind, SimulationContribution);
    bind(OpenHandler).toService(SimulationContribution);
    bind(TabBarToolbarContribution).toService(SimulationContribution);
    bind(FrontendApplicationContribution).toService(SimulationContribution);
    bind(KnowledgeService).toDynamicValue(ctx =>
        ServiceConnectionProvider.createProxy<KnowledgeService>(ctx.container, KNOWLEDGE_SERVICE_PATH)
    ).inSingletonScope();
    bind(WorkspaceSessionsService).toDynamicValue(ctx =>
        ServiceConnectionProvider.createProxy<WorkspaceSessionsService>(ctx.container, WORKSPACE_SESSIONS_SERVICE_PATH)
    ).inSingletonScope();
    bind(WorkspaceSessions).toSelf().inSingletonScope();
    // 工作区文件索引：各视图共用
    bind(WorkspaceIndexService).toDynamicValue(ctx =>
        ServiceConnectionProvider.createProxy<WorkspaceIndexService>(ctx.container, WORKSPACE_INDEX_SERVICE_PATH)
    ).inSingletonScope();
    bind(WorkspaceIndex).toSelf().inSingletonScope();
    bind(SimulationModel).toSelf().inSingletonScope();
    // 整网仿真运行：Runs 分节、Run 标签页
    bind(SimRunService).toDynamicValue(ctx =>
        ServiceConnectionProvider.createProxy<SimRunService>(ctx.container, SIM_RUN_SERVICE_PATH)
    ).inSingletonScope();
    // 后端时钟偏移：stage.json 过期判据用
    bind(ServerClockService).toDynamicValue(ctx =>
        ServiceConnectionProvider.createProxy<ServerClockService>(ctx.container, SERVER_CLOCK_SERVICE_PATH)
    ).inSingletonScope();
    bind(ProcessService).toDynamicValue(ctx =>
        ServiceConnectionProvider.createProxy<ProcessService>(ctx.container, PROCESS_SERVICE_PATH)
    ).inSingletonScope();
    bind(ServerClock).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(ServerClock);
    bind(ToolchainModel).toSelf().inSingletonScope();
    bind(RunStageModel).toSelf().inSingletonScope();
    bind(ProcessStaleModel).toSelf().inSingletonScope();
    bind(RunArtifactModel).toSelf().inSingletonScope();
    bind(SimRunsModel).toSelf().inSingletonScope();
    bind(ChipContextModel).toSelf().inSingletonScope();
    bind(ProcessSelect).toSelf().inSingletonScope();
    bind(ProcessSelectContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(ProcessSelectContribution);
    bind(StageRunModel).toSelf().inSingletonScope();
    bindContributionProvider(bind, SimRunExtension);
    bindContributionProvider(bind, SchematicSection);
    bind(SimRunExtensions).toSelf().inSingletonScope();
    bind(SimRunTabs).toSelf().inSingletonScope();
    bind(SimRunWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({ id: SIM_RUN_WIDGET_ID, createWidget: () => ctx.container.get(SimRunWidget) })).inSingletonScope();
    bind(SimRunsWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({ id: SIM_RUNS_ID, createWidget: () => ctx.container.get(SimRunsWidget) })).inSingletonScope();
    for (const [id, cls] of [[SIM_WAVEFORMS_ID, SimWaveformsWidget], [SIM_SUITES_ID, SimSuitesWidget],
        [SIM_TESTBENCHES_ID, SimTestbenchesWidget], [SIM_FLOW_ID, SimFlowWidget], [SIM_TOOLCHAIN_ID, SimToolchainWidget]] as const) {
        bind(cls).toSelf();
        bind(WidgetFactory).toDynamicValue(ctx => ({ id, createWidget: () => ctx.container.get(cls) })).inSingletonScope();
    }
    // Simulation 视图容器：波形常用放最上；没有 accel-dse RTL 测试的工作区里后几个 section 缺省折起
    bindViewContainer(bind, {
        id: SIMULATION_WIDGET_ID, label: nls.localize('lightningflow/workbench/simulation', 'Simulation'), iconClass: 'codicon codicon-pulse', parts: [
            { id: SIM_RUNS_ID, options: { order: -1, weight: 35, canHide: true, initiallyCollapsed: false } },
            { id: SIM_WAVEFORMS_ID, options: { order: 0, weight: 30, canHide: false, initiallyCollapsed: false } },
            { id: SIM_SUITES_ID, options: { order: 1, weight: 40, canHide: true, initiallyCollapsed: false } },
            { id: SIM_TESTBENCHES_ID, options: { order: 2, weight: 15, canHide: true, initiallyCollapsed: true } },
            { id: SIM_FLOW_ID, options: { order: 3, weight: 15, canHide: true, initiallyCollapsed: true } },
            { id: SIM_TOOLCHAIN_ID, options: { order: 4, weight: 15, canHide: true, initiallyCollapsed: true } },
        ],
    });
    bind(WaveformViewerWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: WaveformViewerWidget.FACTORY_ID,
        createWidget: (options: WaveformViewerOptions) => {
            const viewer = ctx.container.get<WaveformViewerWidget>(WaveformViewerWidget);
            viewer.id = WaveformViewerWidget.idFor(options);
            return viewer;
        },
    })).inSingletonScope();
    bind(LayoutService).toDynamicValue(ctx =>
        ServiceConnectionProvider.createProxy<LayoutService>(ctx.container, LAYOUT_SERVICE_PATH)
    ).inSingletonScope();
    bind(GdsfactoryService).toDynamicValue(ctx =>
        ServiceConnectionProvider.createProxy<GdsfactoryService>(ctx.container, GDSFACTORY_SERVICE_PATH)
    ).inSingletonScope();
    bind(LayoutManager).toSelf().inSingletonScope();
    bindViewContribution(bind, LayoutContribution);
    bind(OpenHandler).toService(LayoutContribution);
    bind(FrontendApplicationContribution).toService(LayoutContribution);
    bind(LayoutFloorplanModel).toSelf().inSingletonScope();
    for (const cls of [LayoutFilesWidget, LayoutLibraryWidget, LayoutFloorplanWidget]) {
        bind(cls).toSelf();
        bind(WidgetFactory).toDynamicValue(ctx => ({ id: cls.ID, createWidget: () => ctx.container.get(cls) })).inSingletonScope();
    }
    // Layout 视图容器：GDS 列表 + gdsfactory 器件库，两个都展开，分隔条可拖
    bindViewContainer(bind, {
        id: LAYOUT_CONTAINER_ID, label: nls.localize('lightningflow/workbench/layout', 'Layout'), iconClass: 'codicon codicon-layers', parts: [
            { id: LayoutFilesWidget.ID, options: { order: 0, weight: 40, canHide: false, initiallyCollapsed: false } },
            { id: LayoutLibraryWidget.ID, options: { order: 1, weight: 60, canHide: true, initiallyCollapsed: false } },
            { id: LayoutFloorplanWidget.ID, options: { order: 2, weight: 30, canHide: true, initiallyCollapsed: true } },
        ],
    });
    bind(LayoutViewerWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: LayoutViewerWidget.FACTORY_ID,
        createWidget: (options: LayoutViewerOptions) => {
            const viewer = ctx.container.get<LayoutViewerWidget>(LayoutViewerWidget);
            viewer.setOptions(options);
            return viewer;
        },
    })).inSingletonScope();
    bind(SchematicService).toDynamicValue(ctx =>
        ServiceConnectionProvider.createProxy<SchematicService>(ctx.container, SCHEMATIC_SERVICE_PATH)
    ).inSingletonScope();
    bind(SchematicManager).toSelf().inSingletonScope();
    bindViewContribution(bind, SchematicContribution);
    bind(FrontendApplicationContribution).toService(SchematicContribution);
    bind(SchematicFilesWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: SchematicFilesWidget.ID,
        createWidget: () => ctx.container.get<SchematicFilesWidget>(SchematicFilesWidget),
    })).inSingletonScope();
    bind(SchematicWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: SchematicWidget.FACTORY_ID,
        createWidget: (options: SchematicOptions) => {
            const widget = ctx.container.get<SchematicWidget>(SchematicWidget);
            widget.setOptions(options);
            return widget;
        },
    })).inSingletonScope();
    bind(XschemWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: XschemWidget.FACTORY_ID,
        createWidget: (options: XschemOptions) => {
            const widget = ctx.container.get<XschemWidget>(XschemWidget);
            widget.setOptions(options);
            return widget;
        },
    })).inSingletonScope();
    bind(OpenHandler).toService(SchematicContribution);
    bind(BrandingContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(BrandingContribution);
    bindToolProvider(DetectToolchainTool, bind);
    bind(LightningPhiAgent).toSelf().inSingletonScope();
    bind(Agent).toService(LightningPhiAgent);
    bind(ChatAgent).toService(LightningPhiAgent);
    // LightningAgent：Home 流程第一步，对话捕获 / 细化需求与约束
    bind(RequirementsModel).toSelf().inSingletonScope();
    bind(AgentSessions).toSelf().inSingletonScope();
    bind(DesignAgentTools).toSelf().inSingletonScope();
    // LightningAgent 的工具面扩展点：flow 工具这一组在基础侧，其余各组（需求会话、ladder、gen、Agent_EPDA …）由商业侧绑定（bindProFrontend）
    bindContributionProvider(bind, AgentToolGroup);
    bind(FlowToolGroup).toSelf().inSingletonScope();
    bind(AgentToolGroup).toService(FlowToolGroup);
    bind(PdkInfoToolGroup).toSelf().inSingletonScope();
    bind(AgentToolGroup).toService(PdkInfoToolGroup);
    // lightningagent_flow_* 工具层：FlowToolService 的前端代理，DesignAgentTools 每次请求把它的工具交给 LightningAgent；审批由 FlowApprovalDialog（IDE 确认框）完成
    bind(FlowApprovalDialog).toSelf().inSingletonScope();
    bind(FlowToolService).toDynamicValue(ctx =>
        ServiceConnectionProvider.createProxy<FlowToolService>(ctx.container, FLOW_TOOL_SERVICE_PATH, ctx.container.get(FlowApprovalDialog))
    ).inSingletonScope();
    bind(AgentConnections).toSelf().inSingletonScope();
    bind(PreferenceContribution).toConstantValue({ schema: createAgentPreferenceSchema(proKnowledgeSources) });
    // 会话工作区入口：命令 lightningflow.session.open / list、聊天标题栏按钮、聊天写文件前的守卫
    bind(AgentSessionService).toDynamicValue(ctx =>
        ServiceConnectionProvider.createProxy<AgentSessionService>(ctx.container, AGENT_SESSION_SERVICE_PATH)
    ).inSingletonScope();
    bind(AgentSessionActivity).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(AgentSessionActivity);
    bind(AgentSessionWorkspace).toSelf().inSingletonScope();
    bind(AgentSessionContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(AgentSessionContribution);
    bind(TabBarToolbarContribution).toService(AgentSessionContribution);
    bind(PreferenceContribution).toConstantValue({ schema: createAgentSessionPreferenceSchema(!pro) });
    rebind(FrontendChatToolRequestService).to(GuardedChatToolRequestService).inSingletonScope();
    // 模型端点：设置界面里增删多个 OpenAI 兼容端点、指定缺省模型（只在用户设置里）
    bind(PreferenceContribution).toConstantValue({ schema: aiEndpointsPreferenceSchema });
    // sandbox 模式的设置界面不列模型端点 / key
    rebind(PreferenceTreeGenerator).to(LfPreferenceTreeGenerator).inSingletonScope();
    rebind(PreferenceTreeLabelProvider).to(LocalizedPreferenceLabelProvider).inSingletonScope();
    rebind(AiSettingsRowService).to(LfAiSettingsRowService).inSingletonScope();
    rebind(AgentsConfigurationCategory).to(LfAgentsConfigurationCategory).inSingletonScope();
    rebind(GeneralConfigurationCategory).to(LfGeneralConfigurationCategory).inSingletonScope();
    platformModel(); // 尽早问，AI Configuration 视图打开时已知道
    bind(AiEndpointsContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(AiEndpointsContribution);
    bind(AiEndpointsRenderer).toSelf();
    bind(PreferenceNodeRendererContribution).to(AiEndpointsRendererContribution).inSingletonScope();
    bind(AiDefaultModelRenderer).toSelf();
    bind(PreferenceNodeRendererContribution).to(AiDefaultModelRendererContribution).inSingletonScope();
    // 设置里的 Git 署名：写工作区仓库本地配置的 user.name / user.email
    bind(PreferenceContribution).toConstantValue({ schema: gitIdentityPreferenceSchema });
    // Layout 视图：大版图先提示再打开的阈值
    bind(PreferenceContribution).toConstantValue({ schema: layoutPreferenceSchema });
    bind(GitIdentityService).toDynamicValue(ctx =>
        ServiceConnectionProvider.createProxy<GitIdentityService>(ctx.container, GIT_IDENTITY_SERVICE_PATH)
    ).inSingletonScope();
    bind(GitIdentityClient).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(GitIdentityClient);
    bind(GitIdentityRenderer).toSelf();
    bind(PreferenceNodeRendererContribution).to(GitIdentityRendererContribution).inSingletonScope();
    bind(LightningAgent).toSelf().inSingletonScope();
    bind(Agent).toService(LightningAgent);
    bind(ChatAgent).toService(LightningAgent);
    for (const [id, cls] of [[AGENT_SESSIONS_PART_ID, AgentSessionsPart], [AGENT_OUTLINE_PART_ID, AgentOutlinePart],
        [AGENT_CONNECTED_PART_ID, AgentConnectedPart]] as const) {
        bind(cls).toSelf();
        bind(WidgetFactory).toDynamicValue(ctx => ({ id, createWidget: () => ctx.container.get(cls) })).inSingletonScope();
    }
    bindViewContainer(bind, {
        id: AGENT_CONTAINER_ID, label: nls.localize('lightningflow/workbench/lightningAgent', 'LightningAgent™'), iconClass: 'codicon codicon-comment-discussion', parts: [
            { id: AGENT_SESSIONS_PART_ID, options: { order: 0, weight: 20, canHide: false, initiallyCollapsed: false } },
            { id: AGENT_OUTLINE_PART_ID, options: { order: 1, weight: 35, canHide: true, initiallyCollapsed: false } },
            { id: AGENT_CONNECTED_PART_ID, options: { order: 4, weight: 25, canHide: true, initiallyCollapsed: false } },
        ],
    });
    bindViewContribution(bind, AgentContribution);
    bind(FrontendApplicationContribution).toService(AgentContribution);
    // 子容器里把输入框换成 AgentChatInputWidget（顶栏 AI Chat 的输入框占着默认的资源地址），
    // 聊天记录区换成 AgentChatTreeWidget（不显示欢迎页和历史会话；写法同 Theia 的 createChatViewTreeWidget）
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: AgentChatWidget.AGENT_CHAT_ID,
        createWidget: () => {
            const child = ctx.container.createChild();
            child.bind(AgentChatInputWidget).toSelf();
            child.bind(AIChatInputWidget).toService(AgentChatInputWidget);
            child.bind(ChatViewTreeWidget).toDynamicValue(c => {
                const tree = createTreeContainer(c.container, { props: { multiSelect: false, search: false }, widget: AgentChatTreeWidget });
                tree.bind(ChatFindWidget).toSelf().inSingletonScope();
                tree.bind(ChatFindHighlighter).toSelf().inSingletonScope();
                return tree.get(AgentChatTreeWidget);
            });
            child.bind(AgentChatWidget).toSelf();
            return child.get(AgentChatWidget);
        },
    })).inSingletonScope();
    bind(AgentWorkspaceWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: AGENT_WORKSPACE_WIDGET_ID, createWidget: () => ctx.container.get(AgentWorkspaceWidget),
    })).inSingletonScope();
    bind(RequirementsWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: RequirementsWidget.ID, createWidget: () => ctx.container.get(RequirementsWidget),
    })).inSingletonScope();
    // 公开版绑定无条件装配；商业绑定在导出树里不存在，缺省
    bindCeFrontend(bind, _unbind, _isBound, rebind);
    pro?.bindProFrontend(bind, _unbind, _isBound, rebind);
});
