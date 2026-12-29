import { inject, injectable } from '@theia/core/shared/inversify';
import { ApplicationShell, FrontendApplicationContribution } from '@theia/core/lib/browser';
import { ContributionFilterRegistry, FilterContribution } from '@theia/core/lib/common/contribution-filter';
import { DebugFrontendApplicationContribution } from '@theia/debug/lib/browser/debug-frontend-application-contribution';
import { DebugConsoleContribution } from '@theia/debug/lib/browser/console/debug-console-contribution';
import { DisassemblyViewContribution } from '@theia/debug/lib/browser/disassembly-view/disassembly-view-contribution';
import { DebugPrefixConfiguration } from '@theia/debug/lib/browser/debug-prefix-configuration';
import { DebugBreakpointOpener } from '@theia/debug/lib/browser/model/debug-breakpoint-opener';
import { DebugInlineValueDecorator } from '@theia/debug/lib/browser/editor/debug-inline-value-decorator';
import { TestViewContribution } from '@theia/test/lib/browser/view/test-view-contribution';
import { TestRunViewContribution } from '@theia/test/lib/browser/view/test-run-view-contribution';
import { TestResultViewContribution } from '@theia/test/lib/browser/view/test-result-view-contribution';
import { TestOutputViewContribution } from '@theia/test/lib/browser/view/test-output-view-contribution';
import { OutlineViewContribution } from '@theia/outline-view/lib/browser/outline-view-contribution';
import { ViewRegistry } from './view-registration';

/**
 * 去掉 Debug（Run and Debug）、Testing 和 Outline：侧栏图标、菜单、命令、快捷键都不要。
 * 两个包删不掉（plugin-ext、ai-ide 依赖它们），所以过滤它们的贡献，底层服务留着。
 */
const REMOVED = [
    DebugFrontendApplicationContribution, DebugConsoleContribution, DisassemblyViewContribution,
    DebugPrefixConfiguration, DebugBreakpointOpener, DebugInlineValueDecorator,
    TestViewContribution, TestRunViewContribution, TestResultViewContribution, TestOutputViewContribution,
    // 右侧栏整条去掉了，Outline 也不要
    OutlineViewContribution,
];

@injectable()
export class WorkbenchTrimFilter implements FilterContribution {
    registerContributionFilters(registry: ContributionFilterRegistry): void {
        registry.addFilters('*', [contrib => !REMOVED.some(c => contrib instanceof c)]);
    }
}

/**
 * 右键不弹浏览器菜单：Theia 自己有菜单的地方（编辑器、文件树、标签页……）会先 preventDefault 弹它的菜单；
 * 其余地方（包括同源嵌入的 Surfer / Netron / kweb 页面）这里兜底拦掉浏览器菜单。
 * 输入框和选中的文字保留浏览器菜单，方便复制粘贴。
 */
@injectable()
export class ContextMenuGuard implements FrontendApplicationContribution {

    onStart(): void {
        this.guard(window);
        // iframe 的 load 不冒泡，但在捕获阶段能收到
        document.addEventListener('load', e => {
            if (e.target instanceof HTMLIFrameElement) {
                try {
                    if (e.target.contentWindow) {
                        this.guard(e.target.contentWindow);
                    }
                } catch {
                    // 跨源页面管不到
                }
            }
        }, true);
    }

    protected guard(win: Window): void {
        // 冒泡阶段注册：让页面自己的右键处理（比如 Surfer 的菜单）先跑，这里只负责拦浏览器默认菜单
        win.addEventListener('contextmenu', e => {
            if (!e.defaultPrevented && !this.wantsNativeMenu(e.target, win)) {
                e.preventDefault();
            }
        });
    }

    protected wantsNativeMenu(target: EventTarget | null, win: Window): boolean {
        const el = target as HTMLElement | null;
        if (el?.closest?.('input, textarea, [contenteditable=""], [contenteditable="true"]')) {
            return true;
        }
        const selection = win.getSelection();
        return !!selection && !selection.isCollapsed && !!el && selection.containsNode(el, true);
    }
}

/** 默认不在导航栏上的视图：每次启动时收起，需要时从 View 菜单或快捷键（Ctrl+Shift+F 等）打开，本次会话内保留 */
const HIDDEN_BY_DEFAULT = ['search-view-container', 'vsx-extensions-view-container'];
/** 去掉的视图：旧布局里存着它们时，恢复出来也要关掉（贡献已经被过滤，不会再新建） */
const REMOVED_VIEWS = ['outline-view', 'debug', 'test-view-container', 'test-run-view-container', 'test-result-view-container', 'test-output-view-container'];

/**
 * 左侧导航栏按固定顺序排。视图的 rank 只在没有保存布局（第一次打开）时起作用，
 * 恢复旧布局时按保存的顺序，所以每次启动、每次有视图加进侧栏时都按表重排。
 */
@injectable()
export class SideBarOrder implements FrontendApplicationContribution {

    @inject(ApplicationShell)
    protected readonly shell!: ApplicationShell;

    /** 左侧导航栏的顺序来自各视图的登记（view-registration.ts）；不在登记里的排在最后 */
    @inject(ViewRegistry)
    protected readonly views!: ViewRegistry;

    protected timer: number | undefined;
    protected fresh = false;

    /** 只在没有保存布局（第一次打开）时调用 */
    initializeLayout(): void {
        this.fresh = true;
    }

    onDidInitializeLayout(): void {
        for (const w of this.shell.getWidgets('left')) {
            if (HIDDEN_BY_DEFAULT.includes(w.id)) {
                w.close();
            }
        }
        this.apply();
        // 第一次打开时左侧栏什么都没展开、主区域也空着，看起来像没加载完：默认显示 Home（导航栏第一个）
        if (this.fresh) {
            this.shell.revealWidget(this.views.firstViewId);
        }
        for (const handler of [this.shell.leftPanelHandler, this.shell.rightPanelHandler, this.shell.bottomPanel]) {
            const dock = 'dockPanel' in handler ? handler.dockPanel : handler;
            dock.widgetAdded.connect(() => this.schedule());
        }
    }

    protected schedule(): void {
        window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => this.apply());
    }

    protected apply(): void {
        for (const w of [...this.shell.getWidgets('left'), ...this.shell.getWidgets('right'), ...this.shell.getWidgets('bottom')]) {
            if (REMOVED_VIEWS.includes(w.id)) {
                w.dispose();
            }
        }
        const bar = this.shell.leftPanelHandler.tabBar;
        const order = this.views.leftOrder;
        const rank = (id: string) => {
            const i = order.indexOf(id);
            return i < 0 ? order.length : i;
        };
        const wanted = [...bar.titles].sort((a, b) => rank(a.owner.id) - rank(b.owner.id));
        wanted.forEach((title, i) => {
            if (bar.titles[i] !== title) {
                bar.insertTab(i, title);
            }
        });
    }
}
