import { inject, injectable } from '@theia/core/shared/inversify';
import { FrontendApplication } from '@theia/core/lib/browser';
import { CommonCommands } from '@theia/core/lib/browser/common-commands';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { GettingStartedCommand, GettingStartedContribution } from '@theia/getting-started/lib/browser/getting-started-contribution';
import { HomeContribution } from './home-contribution';

/**
 * Theia 的 Welcome 页（@theia/getting-started，由 ai-ide 引入）换成 Home：
 * 启动时按 workbench.startupEditor 原本要打开 Welcome 的情况都打开 Home 流程图；Help → Welcome 也打开 Home。
 * 不换的话，Welcome 作为代码范围的标签页出现在前台，主区域会从 Home 被切到 Explorer。
 * 其他取值（newUntitledFile、readme、none）照原样处理；walkthrough 仍用原来的 Welcome 页。
 */
@injectable()
export class HomeWelcomeContribution extends GettingStartedContribution {

    @inject(HomeContribution)
    protected readonly home!: HomeContribution;

    override async onStart(_app: FrontendApplication): Promise<void> {
        this.stateService.reachedState('ready').then(async () => {
            if (this.editorManager.all.length !== 0) {
                return;
            }
            await this.preferenceService.ready;
            switch (this.preferenceService.get('workbench.startupEditor')) {
                case 'welcomePage':
                    await this.showHome();
                    break;
                case 'welcomePageInEmptyWorkbench':
                    if (!this.workspaceService.opened) {
                        await this.showHome();
                    }
                    break;
                case 'newUntitledFile':
                    this.commandRegistry.executeCommand(CommonCommands.NEW_UNTITLED_TEXT_FILE.id);
                    break;
                case 'readme':
                    await this.openReadme();
                    break;
            }
        });
    }

    override registerCommands(registry: CommandRegistry): void {
        super.registerCommands(registry);
        registry.unregisterCommand(GettingStartedCommand);
        registry.registerCommand(GettingStartedCommand, { execute: () => this.showHome() });
    }

    protected async showHome(): Promise<void> {
        await this.home.openView({ reveal: true, activate: true });
    }
}
