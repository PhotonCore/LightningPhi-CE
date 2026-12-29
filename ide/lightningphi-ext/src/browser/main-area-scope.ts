import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ApplicationShell, FrontendApplicationContribution, TabBar, Title, Widget } from '@theia/core/lib/browser';
import { ViewRegistry } from './view-registration';

/**
 * 主区域标签页的归属：每个侧栏视图只看自己的标签页。
 * 范围名就是视图登记（view-registration.ts 的 ViewRegistration.id）；'code' 是其余一切（编辑器、设置、预览……），
 * 对应资源管理器、搜索、源代码管理等 Theia 自带视图。
 */
export type MainAreaScope = string;

export const HOME_WIDGET_ID = 'lightningflow:home';
export const SIMULATION_WIDGET_ID = 'lightningflow:simulation';
export const ARCHITECT_WIDGET_ID = 'lightningflow:architect';
export const LAYOUT_WIDGET_ID = 'lightningflow:layout';
export const SCHEMATIC_WIDGET_ID = 'lightningflow:schematic';

const SCOPED_CLASS = 'lf-scoped';

const scopeClass = (scope: MainAreaScope) => `lf-scope-${scope}`;

/**
 * 主区域只显示当前侧栏视图的标签页，其他标签页隐藏（不关闭，切回来原样还在）：
 * - 范围跟着左侧栏走：Simulation → Surfer，LightningAgent → Chat / Requirements，LightningPDS → 各设计标签页，Layout → 版图，其余视图 → 代码等其他标签页；各视图的标签页归属由它自己的登记给出；
 *   只是折叠侧栏不换范围。
 * - 隐藏靠 CSS：body 上的 data-lf-scope 加上每个标签页 / widget 上的 lf-scope-* 类。
 * - 每个标签组记住各范围下在前台的是哪个标签页，切回来时恢复。
 * - 别的范围的标签页被切到前台（新打开、被命令激活）时，切到它所属的视图，而不是让它藏在后面。
 */
@injectable()
export class MainAreaScopeService implements FrontendApplicationContribution {

    @inject(ApplicationShell)
    protected readonly shell!: ApplicationShell;

    @inject(ViewRegistry)
    protected readonly views!: ViewRegistry;

    protected _scope: MainAreaScope = 'code';
    /** 各范围下每个标签组在前台的标签页 */
    protected front = new Map<MainAreaScope, WeakMap<TabBar<Widget>, Title<Widget>>>();
    /** 切换范围时各组里留在前台的别的范围的标签页（组里没有本范围的标签页），它们被 CSS 隐藏，不算用户切换 */
    protected hiddenFront = new Set<Widget>();

    get scope(): MainAreaScope {
        return this._scope;
    }

    @postConstruct()
    protected init(): void {
        this.shell.leftPanelHandler.tabBar.currentChanged.connect((_, args) => {
            if (args.currentTitle) {
                this.enter(this.scopeOfView(args.currentTitle.owner));
            }
        });
        // 标签页被切到前台（新打开、被激活或只是被显示）都会触发 layoutModified
        this.shell.mainPanel.layoutModified.connect(() => {
            this.tagAll();
            const foreign = this.frontWidgets().find(w => this.scopeOf(w) !== this._scope && !this.hiddenFront.has(w));
            if (foreign) {
                this.shell.revealWidget(this.views.viewOfScope(this.scopeOf(foreign)));
            }
        });
    }

    onDidInitializeLayout(): void {
        const current = this.shell.leftPanelHandler.tabBar.currentTitle;
        this.apply(current ? this.scopeOfView(current.owner) : 'code', true);
    }

    enter(scope: MainAreaScope): void {
        this.apply(scope, false);
    }

    protected apply(scope: MainAreaScope, force: boolean): void {
        if (scope === this._scope && !force) {
            return;
        }
        this.tagAll();
        const bars = this.shell.mainAreaTabBars;
        const remember = this.front.get(this._scope) ?? new WeakMap();
        this.front.set(this._scope, remember);
        for (const bar of bars) {
            if (bar.currentTitle && this.scopeOf(bar.currentTitle.owner) === this._scope) {
                remember.set(bar, bar.currentTitle);
            }
        }
        this._scope = scope;
        document.body.dataset.lfScope = scope;
        this.updateEmptyHint();
        // Home 和 LightningAgent 不用顶栏的通用 AI Chat（按钮在这两个范围隐藏）：开着就收起
        if ((scope === 'home' || scope === 'agent') && this.shell.isExpanded('right')) {
            this.shell.collapsePanel('right');
        }
        const restore = this.front.get(scope);
        for (const bar of bars) {
            const current = bar.currentTitle?.owner;
            if (current && this.scopeOf(current) !== scope) {
                const saved = restore?.get(bar);
                const pick = saved && bar.titles.includes(saved) ? saved : bar.titles.find(t => this.scopeOf(t.owner) === scope);
                if (pick) {
                    bar.currentTitle = pick;
                }
            }
        }
        // 切换当前标签页之后的 layoutModified 是异步投递的，这里同步记下的就是切换后仍在前台的别的范围的标签页
        this.hiddenFront = new Set(this.frontWidgets().filter(w => this.scopeOf(w) !== scope));
    }

    protected scopeOfView(owner: Widget): MainAreaScope {
        return this.views.scopeOfView(owner.id);
    }

    /** 主区域标签页所属的范围（由各视图的登记认领，谁都不认领的是 'code'） */
    protected scopeOf(widget: Widget): MainAreaScope {
        return this.views.scopeOfWidget(widget);
    }

    protected frontWidgets(): Widget[] {
        return this.shell.mainAreaTabBars
            .map(bar => bar.currentTitle?.owner)
            .filter((w): w is Widget => !!w);
    }

    /** 给主区域所有标签页和 widget 打上范围类；恢复出来的布局不一定经过 widgetAdded，所以每次都扫一遍 */
    /** 当前视图在主区域没有标签页时，在主区域打上 data-lf-empty（CSS 居中显示这句提示） */
    /** 标签页增减之后（关闭标签页也会走 layoutModified → tagAll）再算一次 */
    protected updateEmptyHintSoon(): void {
        requestAnimationFrame(() => this.updateEmptyHint());
    }

    protected updateEmptyHint(): void {
        const has = this.shell.mainAreaTabBars.some(bar => bar.titles.some(t => this.scopeOf(t.owner) === this._scope));
        const hint = has ? undefined : this.views.emptyHint(this._scope);
        const node = this.shell.mainPanel.node;
        if (hint) {
            node.dataset.lfEmpty = hint;
        } else {
            delete node.dataset.lfEmpty;
        }
    }

    protected tagAll(): void {
        this.updateEmptyHintSoon();
        for (const bar of this.shell.mainAreaTabBars) {
            for (const title of bar.titles) {
                const scope = this.scopeOf(title.owner);
                const cls = scope === 'code' ? '' : `${SCOPED_CLASS} ${scopeClass(scope)}`;
                if (cls && !title.className.includes(scopeClass(scope))) {
                    title.className = `${title.className} ${cls}`.trim();
                    title.owner.addClass(SCOPED_CLASS);
                    title.owner.addClass(scopeClass(scope));
                }
            }
        }
    }
}
