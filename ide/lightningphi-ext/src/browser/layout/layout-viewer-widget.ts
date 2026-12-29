import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { BaseWidget, Message, StatefulWidget } from '@theia/core/lib/browser';
import { LAYOUT_BASE_PATH } from '../../common/layout-protocol';
import { editorBackgroundHex, isLightTheme, onThemeChange, themeKind } from '../theme-sync';
import { nls } from '@theia/core/lib/common/nls';
import { localizeKwebDocument } from './kweb-i18n';
import { SELECT_PATH_SCRIPT, isPathReport } from './kweb-rdb';

export interface LayoutViewerOptions {
    file: string;
    layerProps?: string;
    /** KLayout 报告数据库（DRC 结果），kweb 叠加成标记、在 RDB 页列出 */
    rdb?: string;
}

/** 主区域的版图查看器（kweb），一个版图文件一个 tab */
@injectable()
export class LayoutViewerWidget extends BaseWidget implements StatefulWidget {

    static readonly FACTORY_ID = 'lightningflow:layout-viewer';

    @inject(ThemeService)
    protected readonly themes!: ThemeService;

    protected iframe!: HTMLIFrameElement;
    protected options!: LayoutViewerOptions;
    /** iframe 只在可见时加载：kweb 按窗口尺寸渲染，隐藏时尺寸是 0 */
    protected loaded = false;

    static idFor(file: string): string {
        return `${LayoutViewerWidget.FACTORY_ID}:${file}`;
    }

    @postConstruct()
    protected init(): void {
        this.title.iconClass = 'codicon codicon-layers';
        this.title.closable = true;
        this.addClass('lf-layout-viewer');
        this.iframe = document.createElement('iframe');
        this.iframe.title = nls.localize('lightningflow/workbench/layout', 'Layout');
        this.iframe.addEventListener('load', () => { this.applyTheme(); this.applyLocale(); this.selectPath(); });
        this.node.appendChild(this.iframe);
        this.toDispose.push(onThemeChange(this.themes, () => this.applyTheme()));
    }

    setOptions(options: LayoutViewerOptions): void {
        this.options = options;
        this.id = LayoutViewerWidget.idFor(options.file);
        this.title.label = options.file.split('/').pop() ?? options.file;
        this.title.caption = options.layerProps ? `${options.file}\n${nls.localize('lightningflow/layout/layerProperties', 'layer properties: {0}', options.layerProps)}` : options.file;
        this.loaded = false;
        if (this.isVisible) {
            this.load();
        }
    }

    /** 重新加载（文件在磁盘上变了） */
    reload(): void {
        this.loaded = false;
        if (this.isVisible) {
            this.load();
        }
    }

    protected load(): void {
        if (this.loaded || !this.options) {
            return;
        }
        this.loaded = true;
        this.setBackgroundCookie();
        const q = new URLSearchParams({ file: this.options.file });
        if (this.options.layerProps) {
            q.set('layer_props', this.options.layerProps);
        }
        if (this.options.rdb) {
            q.set('rdb', this.options.rdb);
        }
        this.iframe.src = `${LAYOUT_BASE_PATH}/view?${q.toString()}`;
    }

    /**
     * kweb 的配色跟随 IDE 主题，不重新加载：页面（Bootstrap）切 data-bs-theme；画布底色是服务端渲染的，
     * 往页面里注入一小段脚本，通过它自己的 websocket 发 {msg: "lf-theme", bg}（kweb 同源，父页面能直接改）
     */
    /** kweb 第一帧就用 IDE 的编辑器底色：启动 kweb 的补丁在 websocket 握手时读这个 cookie */
    protected setBackgroundCookie(): void {
        document.cookie = `lf_kweb_bg=${editorBackgroundHex().slice(1)}; path=${LAYOUT_BASE_PATH}; SameSite=Strict`;
    }

    /** kweb 页面上写死的英文换成界面语言（kweb-i18n.ts） */
    protected applyLocale(): void {
        const doc = this.iframe.contentDocument;
        if (doc?.body && this.loaded) {
            localizeKwebDocument(doc);
        }
    }

    protected selectPath(): void {
        const doc = this.iframe.contentDocument;
        if (!doc?.head || !this.loaded || !isPathReport(this.options.rdb)) {
            return;
        }
        const script = doc.createElement('script');
        script.textContent = SELECT_PATH_SCRIPT;
        doc.head.appendChild(script);
    }

    protected applyTheme(): void {
        this.setBackgroundCookie();
        const win = this.iframe.contentWindow as (Window & { __lfTheme?: (bg: string) => void }) | null;
        const doc = this.iframe.contentDocument;
        if (!win || !doc?.documentElement || !this.loaded) {
            return;
        }
        doc.documentElement.dataset.bsTheme = isLightTheme(themeKind(this.themes)) ? 'light' : 'dark';
        if (!win.__lfTheme && doc.head) {
            const script = doc.createElement('script');
            // viewer.js 的 socket 是顶层 let，同一页面的其他脚本能按名字访问
            script.textContent = 'window.__lfTheme = function (bg) {'
                + ' if (typeof socket === "undefined") { return; }'
                + ' var send = function () { socket.send(JSON.stringify({ msg: "lf-theme", bg: bg })); };'
                + ' if (socket.readyState === 1) { send(); } else { socket.addEventListener("open", send, { once: true }); } };';
            doc.head.appendChild(script);
        }
        win.__lfTheme?.(editorBackgroundHex());
    }

    // 第一次加进主区域就直接可见时收到的是 after-attach，不是 after-show；两个都要接
    protected override onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        if (this.isVisible) {
            this.load();
        }
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        this.load();
    }

    protected override onActivateRequest(msg: Message): void {
        super.onActivateRequest(msg);
        this.iframe.focus();
    }

    storeState(): object {
        return this.options;
    }

    restoreState(state: LayoutViewerOptions): void {
        if (state?.file) {
            this.setOptions(state);
        }
    }
}
