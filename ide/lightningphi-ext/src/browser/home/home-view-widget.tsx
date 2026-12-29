import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ApplicationShell, BaseWidget, Message } from '@theia/core/lib/browser';
import { HomeManager } from './home-manager';
import { nls } from '@theia/core/lib/common/nls';

/**
 * 导航栏的 Home 入口。侧栏里没有内容：激活时在主区域显示流程图，并把侧栏收起，整个窗口都给流程图。
 * （侧栏收起不换主区域的范围，所以主区域仍只显示 Home 页。）
 */
@injectable()
export class HomeViewWidget extends BaseWidget {

    static readonly ID = 'lightningflow:home';
    static readonly LABEL = nls.localize('lightningflow/home/home', 'Home');

    @inject(HomeManager)
    protected readonly manager!: HomeManager;

    @inject(ApplicationShell)
    protected readonly shell!: ApplicationShell;

    @postConstruct()
    protected init(): void {
        this.id = HomeViewWidget.ID;
        this.title.label = HomeViewWidget.LABEL;
        this.title.caption = HomeViewWidget.LABEL;
        this.title.iconClass = 'codicon codicon-home';
        this.title.closable = false;
        this.addClass('lf-home-view');
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        // 侧栏从收起状态展开到别的视图时，Theia 先把侧栏的 dock panel 取消隐藏、再选中目标视图，
        // 取消隐藏那一刻 dock panel 里选中的还是上次的 Home，所以 Home 也会收到 onAfterShow，
        // 但这时侧栏当前页已经是目标视图。这时不能显示流程图：HomeManager.show() 是异步的，
        // 范围切走之后它再 reveal 流程图，MainAreaScopeService 会把侧栏切回 Home（#6）
        if (!this.isCurrent()) {
            return;
        }
        this.manager.show();
        // 推迟一拍再收起，且只在 Home 那时仍是侧栏当前页时收起：同一次点击里侧栏可能随后切到别的视图，
        // 立刻收起会把目标视图也关掉
        setTimeout(() => {
            if (this.isCurrent()) {
                this.shell.collapsePanel('left');
            }
        }, 0);
    }

    /** Home 是否是左侧栏的当前页 */
    protected isCurrent(): boolean {
        return this.shell.leftPanelHandler.tabBar.currentTitle?.owner === this;
    }
}
