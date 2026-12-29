import { ContainerModule, interfaces } from '@theia/core/shared/inversify';
import { ProBinder, isMissingModule } from '../common/optional-module';
import { bindCeBackend } from './lightningphi-ce-backend-module';
import { HostedPluginServerImpl } from '@theia/plugin-ext/lib/hosted/node/plugin-service';
import { LfHostedPluginServer } from './hosted-plugin-server';
import { PreferenceConfigurations } from '@theia/core/lib/common/preferences/preference-configurations';
import { IdePreferenceConfigurations } from '../common/ide-config-folder';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { ConnectionContainerModule } from '@theia/core/lib/node/messaging/connection-container-module';
import { ConnectionHandler, RpcConnectionHandler } from '@theia/core/lib/common/messaging';
import { LAYOUT_SERVICE_PATH, LayoutService } from '../common/layout-protocol';
import { SCHEMATIC_SERVICE_PATH, SchematicService } from '../common/schematic-protocol';
import { TOOLCHAIN_SERVICE_PATH, ToolchainService } from '../common/toolchain-protocol';
import { KwebServer } from './kweb-server';
import { WorkspaceIndexServiceImpl } from './workspace-index-service';
import { WORKSPACE_INDEX_SERVICE_PATH, WorkspaceIndexService } from '../common/workspace-index-protocol';
import { KNOWLEDGE_SERVICE_PATH, KnowledgeService } from '../common/knowledge-protocol';
import { KnowledgeServiceImpl } from './knowledge-service';
import { WORKSPACE_SESSIONS_SERVICE_PATH, WorkspaceSessionsService } from '../common/workspace-sessions';
import { WorkspaceSessionsServiceImpl } from './workspace-sessions-service';
import { AGENT_SESSION_SERVICE_PATH, AgentSessionService } from '../common/agent-session';
import { AgentSessionServiceImpl } from './agent-session-service';
import { GdsfactoryServiceImpl } from './gdsfactory-service';
import { GDSFACTORY_SERVICE_PATH, GdsfactoryService } from '../common/gdsfactory-protocol';
import { SchematicServiceImpl } from './schematic-service';
import { SurferServer } from './surfer-server';
import { ToolchainServiceImpl } from './toolchain-service';
import { FlowProcesses } from './flow-process';
import { LocalToolBackend } from './tool-backend/local-backend';
import { ToolBackend } from './tool-backend/types';
import { FLOW_TOOL_SERVICE_PATH, FlowApprovalPeer } from '../common/flow-tools';
import { FlowToolServiceImpl } from './flow-tool-service';
import { SimRunServiceImpl } from './sim-run-service';
import { GitIdentityServiceImpl } from './git-identity-service';
import { GIT_IDENTITY_SERVICE_PATH, GitIdentityService } from '../common/git-identity';
import { ServerClockServiceImpl } from './server-clock-service';
import { ProcessServiceImpl } from './process-service';
import { PROCESS_SERVICE_PATH, ProcessService } from '../common/process-protocol';
import { SERVER_CLOCK_SERVICE_PATH, ServerClockService } from '../common/server-clock-protocol';
import { SIM_RUN_SERVICE_PATH, SimRunService } from '../common/sim-run-protocol';
import { LocalizationContribution } from '@theia/core/lib/node/i18n/localization-contribution';
import { LightningPhiLocalizationContribution } from './lightningphi-localization';
import { ManualServer } from './manual-server';
import { FaviconServer } from './favicon-server';
import { IsolationGuard } from './isolation';

/** 商业侧绑定（lightningphi-pro-backend-module.ts）：公开版导出树不含，缺省时只装配保留服务 */
let pro: { bindProBackend: ProBinder } | undefined;
try {
    // 必须是 try 块里直接写的 require("字面量")：esbuild 只对这种写法放行缺失的模块（见 common/optional-module.ts）
    pro = require('./lightningphi-pro-backend-module');
} catch (e) {
    if (!isMissingModule(e, 'lightningphi-pro-backend-module')) {
        throw e;
    }
}

/** 沙箱绑定（tool-backend/sandbox-binding.ts）：带沙箱的安装才有，公开版导出树不含；缺省时只装 local 模式 */
let sandbox: { bindSandbox: (bind: interfaces.Bind) => boolean } | undefined;
try {
    // 必须是 try 块里直接写的 require("字面量")：esbuild 只对这种写法放行缺失的模块（见 common/optional-module.ts）
    sandbox = require('./tool-backend/sandbox-binding');
} catch (e) {
    if (!isMissingModule(e, 'sandbox-binding')) {
        throw e;
    }
}

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    rebind(PreferenceConfigurations).to(IdePreferenceConfigurations).inSingletonScope();
    // 装机版：服务端关掉终端等执行途径，文件访问限于工作区
    // 界面中文化：i18n/*.zh-cn.json
    bind(LightningPhiLocalizationContribution).toSelf().inSingletonScope();
    bind(LocalizationContribution).toService(LightningPhiLocalizationContribution);
    bind(ManualServer).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(ManualServer);
    bind(FaviconServer).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(FaviconServer);
    // 本机模式护栏：非回环监听直接退出；GET /lf/isolation 给前端横幅用
    bind(IsolationGuard).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(IsolationGuard);
    bind(ToolchainService).to(ToolchainServiceImpl).inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(TOOLCHAIN_SERVICE_PATH, () => ctx.container.get<ToolchainService>(ToolchainService))
    ).inSingletonScope();
    // flow.py 进程：LightningDSE 和 Simulation 共用一个
    // 工具后端：local = 直接起进程；sandbox（沙箱绑定在场时）= 经 /run/epda/tools.sock 调工具服务（设计 §3）
    if (!sandbox?.bindSandbox(bind)) {
        bind(ToolBackend).toConstantValue(new LocalToolBackend());
        bind(FlowProcesses).toSelf().inSingletonScope();
    }
    bind(SimRunService).to(SimRunServiceImpl).inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(SIM_RUN_SERVICE_PATH, () => ctx.container.get<SimRunService>(SimRunService))
    ).inSingletonScope();
    // lightningagent_flow_* 工具层：审批弹给发起调用的浏览器窗口
    bind(FlowToolServiceImpl).toSelf().inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler<FlowApprovalPeer>(FLOW_TOOL_SERVICE_PATH, peer => ctx.container.get(FlowToolServiceImpl).forClient(peer))
    ).inSingletonScope();
    bind(ServerClockService).to(ServerClockServiceImpl).inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(SERVER_CLOCK_SERVICE_PATH, () => ctx.container.get<ServerClockService>(ServerClockService))
    ).inSingletonScope();
    // 工艺选择：PDK 能力表与需求表“确认”后写 chips.json（只有这个后端动作写，模型没有入口）
    bind(ProcessService).to(ProcessServiceImpl).inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(PROCESS_SERVICE_PATH, () => ctx.container.get<ProcessService>(ProcessService))
    ).inSingletonScope();
    bind(GitIdentityService).toDynamicValue(() => new GitIdentityServiceImpl()).inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(GIT_IDENTITY_SERVICE_PATH, () => ctx.container.get<GitIdentityService>(GitIdentityService))
    ).inSingletonScope();
    bind(WorkspaceIndexServiceImpl).toSelf().inSingletonScope();
    bind(WorkspaceIndexService).toService(WorkspaceIndexServiceImpl);
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(WORKSPACE_INDEX_SERVICE_PATH, () => ctx.container.get<WorkspaceIndexService>(WorkspaceIndexService))
    ).inSingletonScope();
    bind(KwebServer).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(KwebServer);
    bind(LayoutService).toService(KwebServer);
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(LAYOUT_SERVICE_PATH, () => ctx.container.get<LayoutService>(LayoutService))
    ).inSingletonScope();
    bind(SchematicServiceImpl).toSelf().inSingletonScope();
    bind(SchematicService).toService(SchematicServiceImpl);
    bind(BackendApplicationContribution).toService(SchematicServiceImpl);
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(SCHEMATIC_SERVICE_PATH, () => ctx.container.get<SchematicService>(SchematicService))
    ).inSingletonScope();
    bind(GdsfactoryService).to(GdsfactoryServiceImpl).inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(GDSFACTORY_SERVICE_PATH, () => ctx.container.get<GdsfactoryService>(GdsfactoryService))
    ).inSingletonScope();
    // LightningAgent™ 的内置知识库（ P4）
    bind(KnowledgeService).to(KnowledgeServiceImpl).inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(KNOWLEDGE_SERVICE_PATH, () => ctx.container.get<KnowledgeService>(KnowledgeService))
    ).inSingletonScope();
    // 需求会话贯穿流程：工作区的 .lightningflow/
    bind(WorkspaceSessionsService).to(WorkspaceSessionsServiceImpl).inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(WORKSPACE_SESSIONS_SERVICE_PATH, () => ctx.container.get<WorkspaceSessionsService>(WorkspaceSessionsService))
    ).inSingletonScope();
    // 会话工作区入口：调 accel-dse 的 scripts/common/session.py create / list
    bind(AgentSessionService).to(AgentSessionServiceImpl).inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(AGENT_SESSION_SERVICE_PATH, () => ctx.container.get<AgentSessionService>(AgentSessionService))
    ).inSingletonScope();
    bind(SurferServer).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(SurferServer);
    // 发给前端的插件元数据去掉语言包的翻译全文（约 2 MB，每次连接都传），见 hosted-plugin-server.ts。
    // HostedPluginServerImpl 绑在每个连接的子容器里（plugin-ext 的 ConnectionContainerModule），所以也在那里换
    bind(ConnectionContainerModule).toConstantValue(ConnectionContainerModule.create(({ rebind: rebindInConnection }) => {
        rebindInConnection(HostedPluginServerImpl).to(LfHostedPluginServer).inSingletonScope();
    }));
    // 公开版绑定无条件装配；商业绑定在导出树里不存在，缺省
    bindCeBackend(bind, _unbind, _isBound, rebind);
    pro?.bindProBackend(bind, _unbind, _isBound, rebind);
});
