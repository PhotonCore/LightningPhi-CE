import { PdsContribution } from './pds/pds-contribution';
import { PdsDesignWidget } from './pds/pds-design-widget';
import { pdsView } from './pds/pds-view';
import { PdsModel } from './pds/pds-model';
import { PdsMethodExtension, PdsMethodExtensions } from './pds/pds-method-extension';
import { PDS_CONTAINER_ID, PDS_DEVICES_PART_ID, PDS_RUNS_PART_ID, PDS_SOLVERS_PART_ID, PdsDevicesPart, PdsRunsPart, PdsSolversPart } from './pds/pds-parts';
import { PdsStructureWidget } from './pds/pds-structure-widget';
import { PdsFloorplanWidget } from './pds/pds-floorplan-widget';
import { PDS_DESIGN_WIDGET_ID, PDS_FLOORPLAN_WIDGET_ID, PDS_STRUCTURE_WIDGET_ID, PdsTabRegistration, PdsTabs, bindPdsTab } from './pds/pds-tabs';
import { bindContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { PDS_SERVICE_PATH, PdsService } from '../common/pds-protocol';
import { ModuleBinder } from '../common/optional-module';
import { bindViewContribution, FrontendApplicationContribution, WidgetFactory } from '@theia/core/lib/browser';
import { ServiceConnectionProvider } from '@theia/core/lib/browser/messaging/service-connection-provider';
import { nls } from '@theia/core/lib/common/nls';
import { bindViewContainer } from './pane/view-container';
import { bindViewRegistration } from './view-registration';

/**
 * 公开版（CE）前端绑定：基础装配模块无条件装配本文件；商业绑定（lightningphi-pro-frontend-module.ts）可缺省。
 * 往公开版加一个视图或服务：在这里 bind，视图要经 bindViewRegistration 登记（导航栏顺序、主区域标签页归属等都从登记读）。
 * 本文件不得 import 商业侧文件。
 *
 * LightningPDS：只装配参数化设计（gdsfactory）相关的视图：器件列表 / 求解器 / 运行三个分节，Design Region 与 Structure 两个标签页。
 * 其它设计方法（逆向设计等）在商业绑定里：Objectives 分节、Circuit / Optimization / Fields & Spectra 标签页经 ViewPartRegistration / PdsTabRegistration 补进同一个视图容器与标签页组，
 * 方法本身的求解器、Design Region 内容和 Runs 分节经 PdsMethodExtension 补进。
 */
export const bindCeFrontend: ModuleBinder = (bind) => {
    bind(PdsService).toDynamicValue(ctx =>
        ServiceConnectionProvider.createProxy<PdsService>(ctx.container, PDS_SERVICE_PATH)
    ).inSingletonScope();
    bind(PdsModel).toSelf().inSingletonScope();
    bindContributionProvider(bind, PdsMethodExtension);
    bind(PdsMethodExtensions).toSelf().inSingletonScope();
    bindContributionProvider(bind, PdsTabRegistration);
    bind(PdsTabs).toSelf().inSingletonScope();
    for (const [id, cls] of [[PDS_DEVICES_PART_ID, PdsDevicesPart], [PDS_SOLVERS_PART_ID, PdsSolversPart], [PDS_RUNS_PART_ID, PdsRunsPart]] as const) {
        bind(cls).toSelf();
        bind(WidgetFactory).toDynamicValue(ctx => ({ id, createWidget: () => ctx.container.get(cls) })).inSingletonScope();
    }
    bindViewContainer(bind, {
        id: PDS_CONTAINER_ID, label: nls.localize('lightningflow/workbench/lightningPds', 'LightningPDS™'), iconClass: 'codicon lf-icon lf-photonic', parts: [
            { id: PDS_DEVICES_PART_ID, options: { order: 1, weight: 30, canHide: false, initiallyCollapsed: false } },
            { id: PDS_SOLVERS_PART_ID, options: { order: 3, weight: 16, canHide: true, initiallyCollapsed: false } },
            { id: PDS_RUNS_PART_ID, options: { order: 4, weight: 14, canHide: true, initiallyCollapsed: false } },
        ],
    });
    bindViewContribution(bind, PdsContribution);
    bind(FrontendApplicationContribution).toService(PdsContribution);
    bind(PdsDesignWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({ id: PDS_DESIGN_WIDGET_ID, createWidget: () => ctx.container.get(PdsDesignWidget) })).inSingletonScope();
    bind(PdsStructureWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({ id: PDS_STRUCTURE_WIDGET_ID, createWidget: () => ctx.container.get(PdsStructureWidget) })).inSingletonScope();
    bind(PdsFloorplanWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({ id: PDS_FLOORPLAN_WIDGET_ID, createWidget: () => ctx.container.get(PdsFloorplanWidget) })).inSingletonScope();
    bindPdsTab(bind, { widgetId: PDS_DESIGN_WIDGET_ID, order: 20 });
    bindPdsTab(bind, { widgetId: PDS_STRUCTURE_WIDGET_ID, order: 50 });
    bindPdsTab(bind, { widgetId: PDS_FLOORPLAN_WIDGET_ID, order: 60 });
    bindViewRegistration(bind, pdsView);
};
