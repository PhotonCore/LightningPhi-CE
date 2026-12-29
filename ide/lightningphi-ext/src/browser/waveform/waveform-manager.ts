import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ApplicationShell, WidgetManager } from '@theia/core/lib/browser';
import URI from '@theia/core/lib/common/uri';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { backendFsPath } from '../backend-fs-path';
import { WaveformViewerOptions, WaveformViewerWidget } from './waveform-viewer-widget';
import { SurferSetup } from '../../common/waveform-protocol';

@injectable()
export class WaveformManager {

    @inject(WidgetManager)
    protected readonly widgetManager!: WidgetManager;

    @inject(ApplicationShell)
    protected readonly shell!: ApplicationShell;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    /** 打开 / 关闭 Surfer 标签页、或标签页换了文件 */
    readonly onDidChange: Event<void> = this.onDidChangeEmitter.event;

    @postConstruct()
    protected init(): void {
        const changed = (w: object) => w instanceof WaveformViewerWidget && this.onDidChangeEmitter.fire();
        this.shell.onDidAddWidget(changed);
        this.shell.onDidRemoveWidget(changed);
    }

    viewers(): WaveformViewerWidget[] {
        return this.shell.getWidgets('main').filter((w): w is WaveformViewerWidget => w instanceof WaveformViewerWidget);
    }

    /** 新开一个空白 Surfer 标签页 */
    async openBlank(): Promise<WaveformViewerWidget> {
        const viewer = await this.createViewer();
        await this.shell.addWidget(viewer, { area: 'main' });
        await this.shell.activateWidget(viewer.id);
        return viewer;
    }

    /** 主区域里至少有一个 Surfer 标签页；已有的话只是显示出来 */
    async ensureViewer(): Promise<WaveformViewerWidget> {
        const existing = this.viewers();
        if (existing.length === 0) {
            return this.openBlank();
        }
        const viewer = existing.find(v => v.isVisible) ?? existing[0];
        await this.shell.revealWidget(viewer.id);
        return viewer;
    }

    /** 打开波形文件：已经打开过就切过去，否则优先复用空白的 Surfer，最后才新开一个 */
    async open(uri: URI, setup?: SurferSetup): Promise<WaveformViewerWidget> {
        const fsPath = backendFsPath(uri);
        const viewers = this.viewers();
        let viewer = viewers.find(v => v.file === fsPath) ?? viewers.find(v => !v.file);
        if (!viewer) {
            viewer = await this.createViewer();
            await this.shell.addWidget(viewer, { area: 'main' });
        }
        if (viewer.file !== fsPath) {
            viewer.load(fsPath, setup);
            this.onDidChangeEmitter.fire();
        }
        await this.shell.activateWidget(viewer.id);
        return viewer;
    }

    protected createViewer(): Promise<WaveformViewerWidget> {
        const used = new Set(this.viewers().map(v => v.id));
        let instance = 0;
        while (used.has(WaveformViewerWidget.idFor({ instance }))) {
            instance++;
        }
        const options: WaveformViewerOptions = { instance };
        return this.widgetManager.getOrCreateWidget<WaveformViewerWidget>(WaveformViewerWidget.FACTORY_ID, options);
    }
}
