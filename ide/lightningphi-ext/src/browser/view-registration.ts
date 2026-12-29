import { inject, injectable, interfaces, named } from '@theia/core/shared/inversify';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { ViewContainer, Widget } from '@theia/core/lib/browser';
import { nls } from '@theia/core/lib/common/nls';

/**
 * 侧栏视图的登记（贡献点）。各视图（装配模块里随视图一起绑定）自己登记一条，
 * 左侧导航栏顺序、主区域标签页归属、Home 导航目标、标题栏的刷新 / 新建按钮都从这里读，不再各自写一张视图 id 表。
 * 公开版少哪个视图，就少哪条登记，各处自然跟着变。
 *
 * 绑定：`bindViewRegistration(bind, registration)`，与视图的容器 / 贡献绑定放在同一个装配模块里。
 * 读取：注入 `ViewRegistry`。
 * 同一个 `id` 登记多次会合并（数组并集、`match` 取或、标量取第一个有值的）：
 * 商业侧可以往公开侧登记的视图里补自己的标签页，而不改公开侧文件。
 */
export const ViewRegistration = Symbol('ViewRegistration');
export interface ViewRegistration {
    /**
     * 视图的范围名，同时是登记的键。主区域标签页的归属（`data-lf-scope`、`lf-scope-<id>` 样式类）用它，所以改名会影响 CSS。
     */
    id: string;
    /** 侧栏上这个视图的 widget / 容器 id（左侧导航栏上的那一项） */
    viewId: string;
    /** 左侧导航栏里的顺序，小的靠前；缺省排在已登记视图的最后（仍在 Theia 自带视图之前） */
    order?: number;
    /** 主区域里属于这个视图的标签页：精确 id */
    mainAreaIds?: string[];
    /** 主区域里属于这个视图的标签页：id 前缀 */
    mainAreaIdPrefixes?: string[];
    /** 主区域里属于这个视图的标签页：其它判据（instanceof 等） */
    match?: (widget: Widget) => boolean;
    /** 主区域里当前视图一个标签页都没有时居中显示的提示（缺省不显示） */
    emptyHint?: () => string;
    /** 标题栏有“刷新”按钮的 part（widget 需要有 refresh()） */
    refreshable?: string[];
    /** 标题栏有“新建”按钮的 part（widget 需要有 create()） */
    creatable?: string[];
    /** Home 流程图上的模块 id → 打开这个视图；Home 的卡片和流程步骤只显示有登记的模块 */
    homeModules?: string[];
}

/** 把一条登记绑进容器（贡献点的绑定见 lightningphi-frontend-module.ts 里的 bindContributionProvider） */
export function bindViewRegistration(bind: interfaces.Bind, registration: ViewRegistration): void {
    bind(ViewRegistration).toConstantValue(registration);
}

/** Theia 自带的侧栏视图：不是我们的视图，排在已登记的视图之后，主区域标签页归 'code' 范围 */
export const CORE_VIEW_ORDER = ['explorer-view-container', 'scm-view-container', 'search-view-container', 'vsx-extensions-view-container'];
export const CODE_SCOPE = 'code';
export const CODE_VIEW_ID = 'explorer-view-container';

const union = (a: string[] | undefined, b: string[] | undefined): string[] | undefined => a || b ? [...(a ?? []), ...(b ?? [])] : undefined;

@injectable()
export class ViewRegistry {

    @inject(ContributionProvider) @named(ViewRegistration)
    protected readonly provider!: ContributionProvider<ViewRegistration>;

    protected cache: ViewRegistration[] | undefined;

    /** 合并后的登记，按 order 排序（没写 order 的保持登记顺序，排在写了的后面） */
    get registrations(): readonly ViewRegistration[] {
        if (!this.cache) {
            const merged = new Map<string, ViewRegistration>();
            for (const r of this.provider.getContributions()) {
                const prev = merged.get(r.id);
                merged.set(r.id, prev ? merge(prev, r) : { ...r });
            }
            this.cache = [...merged.values()].map((r, i) => ({ r, i }))
                .sort((a, b) => (a.r.order ?? Number.MAX_SAFE_INTEGER) - (b.r.order ?? Number.MAX_SAFE_INTEGER) || a.i - b.i)
                .map(x => x.r);
        }
        return this.cache;
    }

    /** 左侧导航栏的顺序：已登记视图的 viewId，再接 Theia 自带视图 */
    get leftOrder(): string[] {
        return [...this.registrations.map(r => r.viewId), ...CORE_VIEW_ORDER];
    }

    /** 导航栏默认展示的第一个视图（第一次打开时显示它） */
    get firstViewId(): string {
        return this.leftOrder[0];
    }

    /** 某个范围对应的侧栏视图；'code' 和没登记的范围回到资源管理器 */
    viewOfScope(scope: string): string {
        return this.registrations.find(r => r.id === scope)?.viewId ?? CODE_VIEW_ID;
    }

    /** 侧栏视图（左侧栏上那一项）对应的范围；不是登记过的视图（资源管理器、搜索等）归 'code' */
    scopeOfView(viewId: string): string {
        return this.registrations.find(r => r.viewId === viewId)?.id ?? CODE_SCOPE;
    }

    /** 主区域标签页的范围；谁都不认领的是 'code'（编辑器、设置、预览……） */
    scopeOfWidget(widget: Widget): string {
        for (const r of this.registrations) {
            if (r.mainAreaIds?.includes(widget.id) || r.mainAreaIdPrefixes?.some(p => widget.id.startsWith(p)) || r.match?.(widget)) {
                return r.id;
            }
        }
        return CODE_SCOPE;
    }

    emptyHint(scope: string): string | undefined {
        if (scope === CODE_SCOPE) {
            return nls.localize('lightningflow/workbench/emptyCode', 'Open a file from the Explorer.');
        }
        return this.registrations.find(r => r.id === scope)?.emptyHint?.();
    }

    isRefreshable(partId: string): boolean {
        return this.registrations.some(r => r.refreshable?.includes(partId));
    }

    isCreatable(partId: string): boolean {
        return this.registrations.some(r => r.creatable?.includes(partId));
    }

    /** Home 流程图上的模块 → 视图 id；没有登记返回 undefined（Home 据此不显示这个模块） */
    homeTarget(module: string): string | undefined {
        return this.registrations.find(r => r.homeModules?.includes(module))?.viewId;
    }

    /** 已登记的 Home 模块 id */
    get homeModules(): string[] {
        return this.registrations.flatMap(r => r.homeModules ?? []);
    }

    /** 这个视图（viewId）是否已登记 */
    hasView(viewId: string): boolean {
        return this.registrations.some(r => r.viewId === viewId);
    }
}

function merge(a: ViewRegistration, b: ViewRegistration): ViewRegistration {
    const ma = a.match;
    const mb = b.match;
    return {
        id: a.id,
        viewId: a.viewId,
        order: a.order ?? b.order,
        mainAreaIds: union(a.mainAreaIds, b.mainAreaIds),
        mainAreaIdPrefixes: union(a.mainAreaIdPrefixes, b.mainAreaIdPrefixes),
        match: ma && mb ? (w => ma(w) || mb(w)) : ma ?? mb,
        emptyHint: a.emptyHint ?? b.emptyHint,
        refreshable: union(a.refreshable, b.refreshable),
        creatable: union(a.creatable, b.creatable),
        homeModules: union(a.homeModules, b.homeModules),
    };
}

/**
 * 视图容器里的 part 登记：往别人绑定的视图容器里加一个 section（`bindViewContainer` 在创建容器时合并同 id 的登记）。
 * 公开侧的容器只列自己有的 part；商业侧用它补自己的 part，不用改公开侧容器的定义。
 */
export const ViewPartRegistration = Symbol('ViewPartRegistration');
export interface ViewPartRegistration {
    /** 目标视图容器 id */
    container: string;
    /** part 的 widget 工厂 id */
    id: string;
    /** 同 ViewContainer.Factory.WidgetOptions；order 决定它在容器里的位置（与容器自己的 part 一起排序） */
    options: ViewContainer.Factory.WidgetOptions;
    when?: () => Promise<boolean>;
}
export function bindViewPartRegistration(bind: interfaces.Bind, registration: ViewPartRegistration): void {
    bind(ViewPartRegistration).toConstantValue(registration);
}
