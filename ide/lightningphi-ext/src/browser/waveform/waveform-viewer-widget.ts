import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { BaseWidget, Message, StatefulWidget } from '@theia/core/lib/browser';
import { surferAvailable } from './surfer-status';
import { SURFER_BASE_PATH, SURFER_READY_COMMAND, SurferSetup, WAVEFORM_FILE_ROUTE } from '../../common/waveform-protocol';
import { ThemeKind, onThemeChange, themeKind } from '../theme-sync';
import { nls } from '@theia/core/lib/common/nls';

/** Theia 主题类型 → Surfer 内置主题 */
const SURFER_THEMES: Record<ThemeKind, string> = { dark: 'dark+', light: 'light+', hc: 'dark-high-contrast', hcLight: 'light-high-contrast' };

/** 主区域标签页上的 class，Simulation 模式靠它区分 Surfer 与其他标签页 */
export const SURFER_TAB_CLASS = 'lf-surfer-tab';

export interface WaveformViewerOptions {
    /** 每个 Surfer 标签页一个编号，作为 widget id 的一部分 */
    instance: number;
}

/** 主区域的 Surfer 波形查看器。可以同时开多个，每个标签页显示一个波形文件，或者空白。 */
/** Surfer 界面缩放（egui 的 zoom factor；1 是原大小） */
const SURFER_UI_ZOOM = 0.9;

@injectable()
export class WaveformViewerWidget extends BaseWidget implements StatefulWidget {

    static readonly FACTORY_ID = 'lightningflow:waveform-viewer';
    static readonly LABEL = nls.localize('lightningflow/waveform/waveform', 'Waveform');

    @inject(ThemeService)
    protected readonly themes!: ThemeService;

    protected iframe!: HTMLIFrameElement;
    protected ready = false;
    protected currentFile: string | undefined;
    /** 当前文件打开后要做的设置（加哪些信号等）；iframe 重新加载时再做一遍 */
    protected setup: SurferSetup | undefined;

    static idFor(options: WaveformViewerOptions): string {
        return `${WaveformViewerWidget.FACTORY_ID}:${options.instance}`;
    }

    get file(): string | undefined {
        return this.currentFile;
    }

    @postConstruct()
    protected init(): void {
        this.title.label = WaveformViewerWidget.LABEL;
        this.title.caption = nls.localize('lightningflow/waveform/surferViewer', 'Surfer waveform viewer');
        this.title.iconClass = 'codicon codicon-pulse';
        this.title.className = SURFER_TAB_CLASS;
        this.title.closable = true;
        this.addClass('lf-waveform-viewer');

        this.iframe = document.createElement('iframe');
        this.iframe.title = 'Surfer';
        // 先问后端装没装 Surfer：没装不加载页面（否则 404），改显示安装提示
        surferAvailable().then(ok => {
            if (this.isDisposed) {
                return;
            }
            if (ok) {
                this.iframe.src = SURFER_BASE_PATH;
            } else {
                this.iframe.style.display = 'none';
                const notice = document.createElement('div');
                notice.className = 'lf-waveform-missing';
                notice.textContent = nls.localize('lightningflow/waveform/notInstalled', 'Surfer is not installed. Run `npm run plugins`.');
                this.node.appendChild(notice);
            }
        });
        // 标签页被拖动时 iframe 会重新加载，Surfer 需要重新握手并重新加载当前文件
        this.iframe.addEventListener('load', () => this.ready = false);
        this.node.appendChild(this.iframe);

        const onMessage = (e: MessageEvent) => {
            if (e.source === this.iframe.contentWindow && e.data?.command === SURFER_READY_COMMAND) {
                this.ready = true;
                this.sendTheme();
                this.sendChrome();
                this.sendCurrentFile();
            }
        };
        window.addEventListener('message', onMessage);
        this.toDispose.push({ dispose: () => window.removeEventListener('message', onMessage) });
        this.toDispose.push(onThemeChange(this.themes, () => this.sendTheme()));
    }

    /** Surfer 的配色跟随 IDE 主题：注入 SelectTheme 消息（Surfer 标明这类消息的接口不稳定，升级 Surfer 时要回归） */
    protected sendTheme(): void {
        if (!this.ready || !this.iframe.contentWindow) {
            return;
        }
        const message = JSON.stringify({ SelectTheme: SURFER_THEMES[themeKind(this.themes)] });
        this.iframe.contentWindow.postMessage({ command: 'InjectMessage', message }, window.location.origin);
    }

    /**
     * Surfer 自带的菜单栏（File / View / Settings / Help）是 egui 画的，风格和 IDE 不一致，功能也和 IDE 重复（打开波形走左侧列表）：
     * 缺省藏起来，需要时在 Surfer 里按 Alt+M 打开。工具栏（缩放、跳转等）保留
     */
    protected sendChrome(): void {
        const inject = (m: object) => this.iframe.contentWindow?.postMessage({ command: 'InjectMessage', message: JSON.stringify(m) }, window.location.origin);
        inject({ SetMenuVisible: false });
        // Surfer 的 egui 界面整体比 IDE 大一号（Scopes / Variables 标题尤其大）：整体缩到和 IDE 字号相近
        inject({ SetUIZoomFactor: SURFER_UI_ZOOM });
    }

    /** 在 Surfer 里打开服务器上的波形文件（绝对路径）；setup 是打开后要做的设置 */
    load(fsPath: string, setup?: SurferSetup): void {
        this.currentFile = fsPath;
        this.setup = setup;
        this.title.label = fsPath.split('/').pop() ?? fsPath;
        this.title.caption = fsPath;
        this.sendCurrentFile();
    }

    storeState(): object {
        return { file: this.currentFile, setup: this.setup };
    }

    restoreState(state: { file?: string; setup?: SurferSetup }): void {
        if (state.file) {
            this.load(state.file, state.setup);
        }
    }

    protected sendCurrentFile(): void {
        if (!this.ready || !this.currentFile || !this.iframe.contentWindow) {
            return;
        }
        const url = new URL(`${WAVEFORM_FILE_ROUTE}?path=${encodeURIComponent(this.currentFile)}`, window.location.origin).href;
        this.iframe.contentWindow.postMessage({ command: 'LoadUrl', url }, window.location.origin);
        this.sendSetup();
    }

    /**
     * Surfer 的批处理命令会等波形加载完再执行，所以紧跟 LoadUrl 发。
     * 时间单位不行：波形加载完 Surfer 会把它重置成文件的单位，而这一版 Surfer 加载完不通知宿主，只好过一会儿再设（加载一般在一秒内）
     */
    protected sendSetup(): void {
        const win = this.iframe.contentWindow;
        const setup = this.setup;
        if (!setup || !win) {
            return;
        }
        const inject = (m: object) => win.postMessage({ command: 'InjectMessage', message: JSON.stringify(m) }, window.location.origin);
        const file = this.currentFile;
        for (const delay of setup.timeUnit ? [1000, 3000] : []) {
            window.setTimeout(() => this.currentFile === file && inject({ SetTimeUnit: setup.timeUnit }), delay);
        }
        const { commands } = setup;
        if (commands?.length) {
            inject({ LoadCommandFromData: Array.from(new TextEncoder().encode(commands.join('\n') + '\n')) });
        }
    }

    protected override onActivateRequest(msg: Message): void {
        super.onActivateRequest(msg);
        this.iframe.focus();
    }
}
