import { inject, injectable } from '@theia/core/shared/inversify';
import { ApplicationShell, Widget } from '@theia/core/lib/browser';
import { TabBarToolbarContribution, TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { nls } from '@theia/core/lib/common/nls';
import { ViewRegistry } from '../view-registration';

const REFRESH = { id: 'lightningflow.pane.refresh', label: nls.localize('lightningflow/pane/refresh', 'Refresh') };
const NEW_SESSION = { id: 'lightningflow.pane.create', label: nls.localize('lightningflow/pane/new', 'New') };

/**
 * 左侧各视图的操作放在视图标题栏的图标按钮里（和资源管理器的新建 / 刷新一样），不在面板里摆文字按钮。
 * 工具栏执行命令时把当前视图作为第一个参数传进来。
 */
@injectable()
export class PaneToolbarContribution implements CommandContribution, TabBarToolbarContribution {

    @inject(ApplicationShell)
    protected readonly shell!: ApplicationShell;

    /** 哪些 part 有刷新 / 新建按钮由各视图的登记给出（view-registration.ts） */
    @inject(ViewRegistry)
    protected readonly views!: ViewRegistry;

    protected isRefreshable(w: unknown): w is Widget & { refresh(): unknown } {
        return w instanceof Widget && this.views.isRefreshable(w.id) && typeof (w as unknown as { refresh?: unknown }).refresh === 'function';
    }

    protected isCreatable(w: unknown): w is Widget & { create(): unknown } {
        return w instanceof Widget && this.views.isCreatable(w.id);
    }

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(REFRESH, {
            execute: (w: unknown) => this.isRefreshable(w) && w.refresh(),
            isEnabled: (w: unknown) => this.isRefreshable(w),
            isVisible: (w: unknown) => this.isRefreshable(w),
        });
        commands.registerCommand(NEW_SESSION, {
            execute: (w: unknown) => this.isCreatable(w) && w.create(),
            isEnabled: (w: unknown) => this.isCreatable(w),
            isVisible: (w: unknown) => this.isCreatable(w),
        });
    }

    registerToolbarItems(registry: TabBarToolbarRegistry): void {
        registry.registerItem({ id: REFRESH.id, command: REFRESH.id, icon: 'codicon codicon-refresh', tooltip: nls.localize('lightningflow/pane/refresh', 'Refresh'), priority: 10 });
        registry.registerItem({ id: NEW_SESSION.id, command: NEW_SESSION.id, icon: 'codicon codicon-add', tooltip: nls.localize('lightningflow/pane/new', 'New'), priority: 5 });
    }
}
