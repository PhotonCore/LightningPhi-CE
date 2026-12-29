import * as React from 'react';
import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { ApplicationShell, CommonMenus, ContextMenuRenderer, FrontendApplicationContribution } from '@theia/core/lib/browser';
import { MAIN_MENU_BAR, MenuContribution, MenuModelRegistry, MenuPath } from '@theia/core/lib/common/menu';
import { CommandContribution, CommandRegistry, CommandService } from '@theia/core/lib/common/command';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { nls } from '@theia/core/lib/common/nls';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { LOGO_PATH, LOGO_VIEWBOX } from './branding';
import { CE_PRODUCT_RELEASE, ProductRelease } from './product-release';
import { OPEN_MANUAL_COMMAND, manualEntry } from '../common/manual';
import { ISOLATION_PATH, IsolationMode } from '../common/isolation';

/** AI 聊天视图（@theia/ai-chat-ui）的 id 和开关命令 */
const CHAT_VIEW_ID = 'chat-view-widget';
const CHAT_TOGGLE_COMMAND = 'aiChat:toggle';
/** 界面语言：英文（缺省）和简体中文；我们自己的文字在 lightningphi-ext/i18n/*.zh-cn.json，Theia 自带的用它的 zh-cn */
const LANGUAGES = [
    { id: 'en', label: 'English', short: 'EN' },
    { id: 'zh-cn', label: '简体中文', short: '中' },
];
const LANGUAGE_MENU: MenuPath = ['lightningphi-language-menu'];
const languageCommand = (id: string) => `lightningflow.language.${id}`;

function currentLanguage(): string {
    return LANGUAGES.find(l => l.id !== 'en' && nls.isSelectedLocale(l.id))?.id ?? 'en';
}

/**
 * 顶栏：最左边汉堡按钮（与左侧导航栏同宽、图标对齐）展开原来的主菜单，接着是 LightningPhi 标识和当前工作区的名字；
 * logo 和工作区名之间是产品版本（随版本不同，见 product-release.ts）；右上角是界面语言、明暗主题和 AI 聊天的开关（右侧栏整条去掉了，聊天面板只从这里开关）。
 * Theia 自己的菜单栏只是藏起来（CSS），菜单的快捷键照常可用。
 */
@injectable()
export class HeaderBarWidget extends ReactWidget {

    static readonly ID = 'lightningflow:header';

    @inject(ContextMenuRenderer)
    protected readonly contextMenuRenderer!: ContextMenuRenderer;

    @inject(CommandService)
    protected readonly commands!: CommandService;

    @inject(ApplicationShell)
    protected readonly shell!: ApplicationShell;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    @inject(ThemeService)
    protected readonly themes!: ThemeService;

    @inject(PreferenceService)
    protected readonly preferences!: PreferenceService;

    /** 主题偏好的写入队列，见 toggleTheme */
    protected themeWrite: Promise<void> = Promise.resolve();

    @inject(WindowService)
    protected readonly windowService!: WindowService;

    @inject(ProductRelease) @optional()
    protected readonly release?: string;

    protected menuOpen = false;
    protected langOpen = false;
    /** 隔离模式：local 时顶栏常驻“不隔离”标记；取不到就不显示（沙箱模式下网关保证认证） */
    protected isolation?: IsolationMode;

    @postConstruct()
    protected init(): void {
        this.id = HeaderBarWidget.ID;
        this.addClass('lf-header');
        // 聊天面板开着时按钮高亮
        this.toDispose.push(this.shell.onDidChangeCurrentWidget(() => this.update()));
        this.toDispose.push(this.shell.onDidChangeActiveWidget(() => this.update()));
        // 工作区名显示在顶栏 logo 右边（视图名在各自侧栏的标题栏里）
        this.toDispose.push(this.workspace.onWorkspaceChanged(() => this.update()));
        this.toDispose.push(this.themes.onDidColorThemeChange(() => this.update()));
        this.loadIsolation();
        this.update();
    }

    protected async loadIsolation(): Promise<void> {
        try {
            const r = await fetch(ISOLATION_PATH, { credentials: 'same-origin', cache: 'no-store' });
            const body = r.ok ? await r.json() : undefined;
            this.isolation = body?.mode === 'local' || body?.mode === 'sandbox' ? body.mode : undefined;
        } catch {
            this.isolation = undefined;
        }
        this.update();
    }

    protected openMenu(button: HTMLElement): void {
        const r = button.getBoundingClientRect();
        this.menuOpen = true;
        this.update();
        // 锚点在按钮右下角；菜单超出窗口右边时 Lumino 会贴着右边放
        this.contextMenuRenderer.render({
            menuPath: MAIN_MENU_BAR,
            anchor: { x: r.right, y: r.bottom },
            context: button,
            onHide: () => {
                this.menuOpen = false;
                this.update();
            },
        });
    }

    protected currentLanguage(): string {
        return currentLanguage();
    }

    /** 语言菜单：在按钮下方、靠左弹出一个小的上下文菜单（不用命令面板式的 quick pick） */
    protected openLanguageMenu(button: HTMLElement): void {
        const r = button.getBoundingClientRect();
        this.langOpen = true;
        this.update();
        this.contextMenuRenderer.render({
            menuPath: LANGUAGE_MENU,
            anchor: { x: r.left, y: r.bottom + 2 },
            context: button,
            onHide: () => {
                this.langOpen = false;
                this.update();
            },
        });
    }

    protected isDark(): boolean {
        const type = this.themes.getCurrentTheme().type;
        return type === 'dark' || type === 'hc';
    }

    /**
     * 偏好写入要排队：setCurrentTheme(id) 直接写偏好时，上一次还没写完就切回来，第二次写入与旧值相同、什么也不写，
     * 随后第一次写入的回读把主题翻回去。排队后每次写入都在上一次生效之后才比较新旧值。
     */
    protected toggleTheme(): void {
        const id = this.isDark() ? 'light' : 'dark';
        this.themes.setCurrentTheme(id, false);
        this.themeWrite = this.themeWrite
            .then(() => this.preferences.updateValue('workbench.colorTheme', id))
            .catch(e => console.error('cannot save the color theme preference', e));
    }

    protected chatOpen(): boolean {
        return this.shell.getWidgets('right').some(w => w.id === CHAT_VIEW_ID && w.isVisible);
    }

    protected render(): React.ReactNode {
        const chat = this.chatOpen();
        const ws = this.workspace.workspace;
        const lang = LANGUAGES.find(l => l.id === this.currentLanguage())!;
        const dark = this.isDark();
        return <>
            <button className={`lf-header-button lf-header-menu ${this.menuOpen ? 'lf-active' : ''}`} title={nls.localize('lightningflow/header/menu', 'Menu')} aria-label={nls.localize('lightningflow/header/menu', 'Menu')}
                onMouseDown={e => e.preventDefault()}
                onClick={e => this.openMenu(e.currentTarget)}>
                <span className='codicon codicon-menu' />
            </button>
            <div className='lf-brand' title='LightningPhi™'>
                <svg className='lf-brand-mark' viewBox={LOGO_VIEWBOX} aria-hidden='true'><path d={LOGO_PATH} /></svg>
                <span className='lf-brand-name'>LightningPhi<span className='lf-brand-tm'>™</span></span>
            </div>
            <span className='lf-header-release'>{this.release ?? CE_PRODUCT_RELEASE}</span>
            {ws && <><span className='lf-header-sep' aria-hidden='true' /><span className='lf-header-workspace' title={ws.resource.path.fsPath()}>{ws.name}</span></>}
            {this.isolation === 'local' && <span className='lf-isolation-badge' role='status'
                title={nls.localize('lightningflow/header/notIsolatedHint', 'Local mode: this IDE runs directly on the host with your user permissions. Source code, files and processes are NOT isolated. Do not expose it to a network.')}>
                <span className='codicon codicon-warning' aria-hidden='true' />{nls.localize('lightningflow/header/notIsolated', 'Local mode · NOT isolated')}
            </span>}
            <span className='lf-grow' />
            <button className={`lf-header-button lf-header-lang ${this.langOpen ? 'lf-active' : ''}`} title={nls.localize('lightningflow/header/language', 'Display language: {0}', lang.label)}
                aria-label={nls.localize('lightningflow/header/pickLanguage', 'Display language')}
                onMouseDown={e => e.preventDefault()} onClick={e => this.openLanguageMenu(e.currentTarget)}>
                <span className='codicon codicon-globe' /><span className='lf-header-lang-code'>{lang.short}</span>
            </button>
            <button className='lf-header-button' title={dark ? nls.localize('lightningflow/header/lightTheme', 'Switch to light theme') : nls.localize('lightningflow/header/darkTheme', 'Switch to dark theme')}
                aria-label={nls.localize('lightningflow/header/theme', 'Theme')}
                onMouseDown={e => e.preventDefault()} onClick={() => this.toggleTheme()}>
                <span className='codicon codicon-color-mode' />
            </button>
            <button className='lf-header-button' title={nls.localize('lightningflow/header/manual', 'User manual')}
                aria-label={nls.localize('lightningflow/header/manual', 'User manual')}
                onMouseDown={e => e.preventDefault()} onClick={() => this.commands.executeCommand(OPEN_MANUAL_COMMAND.id)}>
                <span className='codicon codicon-question' />
            </button>
            <button className={`lf-header-button lf-header-chat ${chat ? 'lf-active' : ''}`} title={chat ? nls.localize('lightningflow/header/hideChat', 'Hide AI Chat') : nls.localize('lightningflow/header/chat', 'AI Chat')} aria-label={nls.localize('lightningflow/header/chat', 'AI Chat')}
                onMouseDown={e => e.preventDefault()}
                onClick={async () => { await this.commands.executeCommand(CHAT_TOGGLE_COMMAND); this.update(); }}>
                <span className='codicon codicon-comment-discussion' />
            </button>
        </>;
    }
}

@injectable()
export class HeaderBarContribution implements FrontendApplicationContribution {

    @inject(ApplicationShell)
    protected readonly shell!: ApplicationShell;

    @inject(HeaderBarWidget)
    protected readonly header!: HeaderBarWidget;

    onStart(): void {
        document.body.classList.add('lf-has-header');
        this.shell.addWidget(this.header, { area: 'top' });
        // 右侧栏的图标栏整条去掉：用 Lumino 的 hide()（只用 CSS 藏的话布局还给它留着位置，聊天面板右边会空出一条）
        const right = this.shell.rightPanelHandler;
        for (const w of right.container.widgets) {
            if (w.hasClass('theia-app-sidebar-container')) {
                w.hide();
            }
        }
        // 收起时 Theia 还给右侧面板留着图标栏的宽度（48px），图标栏藏了就成了一条空白：
        // 每次刷新后按展开状态整个 hide / show（从别处打开聊天也会走 refresh，所以不只管顶栏按钮）
        const refresh = right.refresh.bind(right);
        const sync = () => right.state.expansion === 'collapsed' ? right.container.hide() : right.container.show();
        right.refresh = () => {
            refresh();
            sync();
        };
        sync();
    }
}

/** 语言菜单的两项：当前语言打勾；选另一种就记下并重新加载页面（Theia 的翻译在加载时生效） */
@injectable()
export class LanguageMenuContribution implements CommandContribution, MenuContribution {

    @inject(WindowService)
    protected readonly windowService!: WindowService;

    registerCommands(commands: CommandRegistry): void {
        for (const l of LANGUAGES) {
            commands.registerCommand({ id: languageCommand(l.id), label: l.label }, {
                execute: () => {
                    if (l.id !== currentLanguage()) {
                        nls.setLocale(l.id);
                        this.windowService.setSafeToShutDown();
                        this.windowService.reload();
                    }
                },
                isToggled: () => l.id === currentLanguage(),
            });
        }
    }

    registerMenus(menus: MenuModelRegistry): void {
        LANGUAGES.forEach((l, i) => menus.registerMenuAction(LANGUAGE_MENU, { commandId: languageCommand(l.id), label: l.label, order: String(i) }));
    }
}

/** Walkthrough（@theia/getting-started）在 Help 菜单里的命令：LightningPhi™ 用自己的用户手册代替 */
const OPEN_WALKTHROUGH_COMMAND = 'walkthrough.open';

/**
 * 用户手册：Help → Open User Manual 和顶栏的「?」都在浏览器新标签页打开手册入口页（按界面语言选英文 / 简体中文版）；
 * 去掉 Help 里 Theia 自带的 Open Walkthrough（启动后再去，保证在 getting-started 注册之后）。
 */
@injectable()
export class ManualContribution implements CommandContribution, MenuContribution, FrontendApplicationContribution {

    @inject(WindowService)
    protected readonly windowService!: WindowService;

    @inject(MenuModelRegistry)
    protected readonly menus!: MenuModelRegistry;

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand({ ...OPEN_MANUAL_COMMAND, label: nls.localize('lightningflow/header/openManual', 'Open User Manual'), category: 'LightningPhi™' }, {
            // 按当前界面语言打开对应版本
            execute: () => this.windowService.openNewWindow(new URL(manualEntry(currentLanguage()), window.location.origin).href, { external: true }),
        });
    }

    registerMenus(menus: MenuModelRegistry): void {
        menus.registerMenuAction(CommonMenus.HELP, { commandId: OPEN_MANUAL_COMMAND.id, label: nls.localize('lightningflow/header/openManual', 'Open User Manual'), order: 'a00' });
    }

    onStart(): void {
        this.menus.unregisterMenuAction(OPEN_WALKTHROUGH_COMMAND, CommonMenus.HELP);
    }
}
