import * as React from 'react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { Message, OpenerService, StatefulWidget, open } from '@theia/core/lib/browser';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { backendFsPath } from '../backend-fs-path';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { EditorManager } from '@theia/editor/lib/browser';
import { nls } from '@theia/core/lib/common/nls';
import { SchematicService, XschemInstance, XschemView } from '../../common/schematic-protocol';
import { PDK_ROOT_DEFAULT, PDK_ROOT_PREF } from '../../common/chips';
import { onThemeChange, themeKind } from '../theme-sync';

export interface XschemOptions {
    file: string;
}

interface Stored extends XschemOptions {
    /** 下钻的原理图路径（不含顶层） */
    stack?: string[];
}

interface Transform {
    x: number;
    y: number;
    k: number;
}

/** 这些类型的实例只是标注（引脚标签、标题栏、代码块……），不给点 */
const DECORATION = new Set(['label', 'logo', 'launcher', 'netlist_commands', 'probe', 'ngprobe', 'noconn', 'package', 'architecture', 'use']);

/**
 * Xschem 原理图（.sch）的查看器（ P3），和 RTL 框图一样在 Schematic 视图里打开。
 * 原理图由 xschem 在模拟工具容器里导出成 SVG（配色跟 IDE 的深浅主题），元件位置是设计者画的，不做自动布局。
 * 滚轮缩放、拖动平移；点实例看它的符号和网表行，双击子电路钻进去（面包屑返回），双击其他实例跳到导出的网表。
 * 编辑仍在 Xschem 桌面程序里做。
 */
@injectable()
export class XschemWidget extends ReactWidget implements StatefulWidget {

    static readonly FACTORY_ID = 'lightningflow:xschem-viewer';

    @inject(SchematicService)
    protected readonly service!: SchematicService;

    @inject(OpenerService)
    protected readonly openerService!: OpenerService;

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    @inject(ThemeService)
    protected readonly themes!: ThemeService;

    @inject(PreferenceService)
    protected readonly preferences!: PreferenceService;

    @inject(EditorManager)
    protected readonly editors!: EditorManager;

    protected options!: XschemOptions;
    /** 从顶层往下钻进的原理图 */
    protected stack: string[] = [];
    protected view: XschemView | undefined;
    protected loading = false;
    protected loadSeq = 0;
    protected selected: string | undefined;
    protected transform: Transform | undefined;
    protected showLog = false;
    protected reloadTimer: number | undefined;
    protected imageUrl: string | undefined;
    protected imageDark: boolean | undefined;

    static idFor(file: string): string {
        return `${XschemWidget.FACTORY_ID}:${file}`;
    }

    get current(): string {
        return this.stack[this.stack.length - 1] ?? this.options.file;
    }

    @postConstruct()
    protected init(): void {
        this.title.iconClass = 'codicon codicon-circuit-board';
        this.title.closable = true;
        this.addClass('lf-schematic');
        this.addClass('lf-xschem');
        this.toDispose.push({ dispose: () => this.imageUrl && URL.revokeObjectURL(this.imageUrl) });
        this.toDispose.push(onThemeChange(this.themes, () => this.update()));
        this.toDispose.push(this.fileService.onDidFilesChange(e => {
            if (this.options && e.changes.some(c => backendFsPath(c.resource) === this.current)) {
                window.clearTimeout(this.reloadTimer);
                this.reloadTimer = window.setTimeout(() => this.load(), 500);
            }
        }));
    }

    setOptions(options: XschemOptions, restored?: Stored): void {
        this.options = options;
        this.id = XschemWidget.idFor(options.file);
        this.title.label = options.file.split('/').pop() ?? options.file;
        this.title.caption = options.file;
        this.stack = restored?.stack ?? [];
        this.load();
    }

    storeState(): Stored {
        return { ...this.options, stack: this.stack };
    }

    restoreState(state: Stored): void {
        if (state?.file) {
            this.setOptions({ file: state.file }, state);
        }
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        if (this.view && !this.transform) {
            this.update();
        }
    }

    async load(): Promise<void> {
        this.loading = true;
        this.update();
        const seq = ++this.loadSeq;
        const roots = (await this.workspace.roots).map(r => backendFsPath(r.resource));
        const pdkRoot = this.preferences.get<string>(PDK_ROOT_PREF, PDK_ROOT_DEFAULT) || PDK_ROOT_DEFAULT;
        const view = await this.service.xschem(this.current, roots, pdkRoot);
        if (seq !== this.loadSeq) {
            return;
        }
        this.view = view;
        this.loading = false;
        this.imageDark = undefined;
        this.showLog = !!view.error;
        this.update();
    }

    /** SVG 用 <img> 显示（原理图里的文字不会被当成页面内容执行）；配色随 IDE 主题 */
    protected image(): string | undefined {
        const v = this.view;
        const dark = themeKind(this.themes) === 'dark' || themeKind(this.themes) === 'hc';
        if (!v || (!v.svgDark && !v.svgLight)) {
            return undefined;
        }
        if (this.imageDark !== dark || !this.imageUrl) {
            if (this.imageUrl) {
                URL.revokeObjectURL(this.imageUrl);
            }
            const svg = (dark ? v.svgDark : v.svgLight) ?? v.svgDark ?? v.svgLight!;
            this.imageUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
            this.imageDark = dark;
        }
        return this.imageUrl;
    }

    protected drillInto(inst: XschemInstance): void {
        if (inst.sch) {
            this.stack = [...this.stack, inst.sch];
            this.transform = undefined;
            this.selected = undefined;
            this.view = undefined;
            this.load();
        }
    }

    protected goTo(depth: number): void {
        this.stack = this.stack.slice(0, depth);
        this.transform = undefined;
        this.selected = undefined;
        this.view = undefined;
        this.load();
    }

    protected openNetlist(inst?: XschemInstance): void {
        const netlist = this.view?.netlist;
        if (netlist) {
            const line = (inst?.netlistLine ?? 1) - 1;
            open(this.openerService, FileUri.create(netlist), { selection: { start: { line, character: 0 }, end: { line, character: 0 } } });
        }
    }

    protected openText(file: string): void {
        // .sch 缺省由这个查看器打开，文本要直接找编辑器
        this.editors.open(FileUri.create(file), { mode: 'activate' });
    }

    /** 双击：子电路钻进去，其他实例跳到网表 */
    protected activateInstance(inst: XschemInstance): void {
        if (inst.sch) {
            this.drillInto(inst);
        } else if (inst.netlistLine) {
            this.openNetlist(inst);
        }
    }

    protected render(): React.ReactNode {
        if (!this.options) {
            return undefined;
        }
        const v = this.view;
        const url = this.image();
        return <div className='lf-schematic-layout'>
            {this.renderToolbar()}
            {v?.error
                ? <div className='lf-schematic-error'>
                    <div className='lf-error'><span className='codicon codicon-error' /> {v.error}</div>
                    {v.log && <pre className='lf-schematic-log'>{v.log}</pre>}
                </div>
                : !v || !url
                    ? <div className='lf-dse-empty'><span className='codicon codicon-loading codicon-modifier-spin' />&nbsp;
                        {nls.localize('lightningflow/schematic/xschemRendering', 'Rendering with xschem…')}</div>
                    : <XschemCanvas view={v} url={url} selected={this.selected} transform={this.transform}
                        onTransform={t => { this.transform = t; }}
                        onSelect={name => { this.selected = name; this.update(); }}
                        onActivate={inst => this.activateInstance(inst)} />}
            {!v?.error && v?.missingSymbols?.length ? this.renderMissingSymbols(v.missingSymbols) : undefined}
            {this.renderInfo()}
            {this.showLog && !v?.error && v?.log && <pre className='lf-schematic-log lf-schematic-log-dock'>{v.log}</pre>}
        </div>;
    }

    /** xschem 找不到符号时（画面上是 MISSING SYMBOL）：说清缺哪些、去哪里补 */
    protected renderMissingSymbols(symbols: string[]): React.ReactNode {
        const shown = symbols.slice(0, 5).join(', ') + (symbols.length > 5 ? ', …' : '');
        return <div className='lf-schematic-error lf-schematic-missing' role='alert' data-schematic-missing-symbols={symbols.length}>
            <div className='lf-error'><span className='codicon codicon-warning' /> {nls.localize('lightningflow/schematic/missingSymbols', 'xschem cannot find {0} symbol(s): {1}. They are drawn as MISSING SYMBOL.', symbols.length, shown)}</div>
            <div className='lf-muted'>{nls.localize('lightningflow/schematic/missingSymbolsHint',
                'Put the folder that holds them on the symbol search path: add `append XSCHEM_LIBRARY_PATH :<folder>` to a file named xschemrc next to this schematic, '
                + 'or install xschem together with its symbol library (share/xschem/xschem_library).')}</div>
        </div>;
    }

    protected renderToolbar(): React.ReactNode {
        const v = this.view;
        const crumbs = [this.options.file, ...this.stack];
        const name = (f: string) => f.split('/').pop()!.replace(/\.sch$/, '');
        return <div className='lf-schematic-toolbar'>
            <span className='lf-crumbs'>
                {crumbs.map((f, i) => <React.Fragment key={i}>
                    {i > 0 && <span className='codicon codicon-chevron-right lf-muted' />}
                    <a className={i === crumbs.length - 1 ? 'lf-crumb-current' : 'lf-link'} title={f}
                        onClick={() => i < crumbs.length - 1 && this.goTo(i)}>{name(f)}</a>
                </React.Fragment>)}
            </span>
            {v?.pdk && <span className='lf-muted' title={v.rcfile}>{v.pdk}</span>}
            <span className='lf-grow' />
            <button className='theia-button secondary lf-small' title={nls.localize('lightningflow/schematic/fitTooltip', 'Fit to window')}
                onClick={() => { this.transform = undefined; this.update(); }}>
                <span className='codicon codicon-screen-full' /> {nls.localize('lightningflow/schematic/fit', 'Fit')}</button>
            <button className='theia-button secondary lf-small' disabled={!v?.netlist} title={v?.netlist}
                onClick={() => this.openNetlist()}>
                <span className='codicon codicon-go-to-file' /> {nls.localize('lightningflow/schematic/netlist', 'Netlist')}</button>
            <button className='theia-button secondary lf-small' title={nls.localize('lightningflow/schematic/openSchText', 'Open the .sch file as text')}
                onClick={() => this.openText(this.current)}><span className='codicon codicon-file-code' /></button>
            <button className='theia-button secondary lf-small' title={nls.localize('lightningflow/schematic/renderAgain', 'Render again')} onClick={() => this.load()}>
                <span className={`codicon ${this.loading ? 'codicon-loading codicon-modifier-spin' : 'codicon-refresh'}`} /></button>
            <button className={`theia-button lf-small ${this.showLog ? '' : 'secondary'}`} title={nls.localize('lightningflow/schematic/xschemLog', 'xschem log')} disabled={!v?.log}
                onClick={() => { this.showLog = !this.showLog; this.update(); }}><span className='codicon codicon-output' /></button>
            {v && !v.error && <span className='lf-muted lf-schematic-stats'>
                {nls.localize('lightningflow/schematic/xschemStats', '{0} instances · {1} subcircuits · xschem {2} s',
                    v.instances.filter(i => !DECORATION.has(i.type)).length, v.instances.filter(i => i.sch).length, (v.elapsedMs / 1000).toFixed(1))}</span>}
        </div>;
    }

    protected renderInfo(): React.ReactNode {
        const inst = this.view?.instances.find(i => i.name === this.selected);
        if (!inst) {
            return <div className='lf-schematic-info lf-muted'>
                <span>{nls.localize('lightningflow/schematic/xschemHint', 'Double-click to open. Edit in Xschem.')}</span>
            </div>;
        }
        return <div className='lf-schematic-info'>
            <span className='lf-dse-name'>{inst.name}</span>
            <span className='lf-muted'>{inst.symbol}</span>
            <span className='lf-tag'>{inst.type}</span>
            <span className='lf-grow' />
            {inst.sch && <button className='theia-button secondary lf-small' onClick={() => this.drillInto(inst)}>
                <span className='codicon codicon-arrow-right' /> {nls.localize('lightningflow/schematic/open', 'Open')}</button>}
            {inst.netlistLine && <a className='lf-link' onClick={() => this.openNetlist(inst)}>
                <span className='codicon codicon-go-to-file' /> {this.view!.netlist!.split('/').pop()}:{inst.netlistLine}</a>}
        </div>;
    }
}

interface CanvasProps {
    view: XschemView;
    url: string;
    selected: string | undefined;
    transform: Transform | undefined;
    onTransform(t: Transform): void;
    onSelect(name: string | undefined): void;
    onActivate(inst: XschemInstance): void;
}

/** 原理图 + 实例热区：平移 / 缩放直接改 transform，不经过 React 重绘 */
function XschemCanvas(props: CanvasProps): React.ReactElement {
    const { view } = props;
    const boxRef = React.useRef<HTMLDivElement>(null);
    const layerRef = React.useRef<HTMLDivElement>(null);
    const t = React.useRef<Transform>(props.transform ?? { x: 0, y: 0, k: 1 });
    const apply = () => {
        if (layerRef.current) {
            layerRef.current.style.transform = `translate(${t.current.x}px, ${t.current.y}px) scale(${t.current.k})`;
        }
        props.onTransform(t.current);
    };
    React.useLayoutEffect(() => {
        const box = boxRef.current?.getBoundingClientRect();
        if (props.transform) {
            t.current = props.transform;
        } else if (box && box.width > 0 && box.height > 0) {
            const k = Math.min(box.width / view.width, box.height / view.height);
            t.current = { k, x: (box.width - view.width * k) / 2, y: (box.height - view.height * k) / 2 };
        }
        apply();
    });
    React.useEffect(() => {
        const el = boxRef.current!;
        const wheel = (e: WheelEvent) => {
            e.preventDefault();
            const box = el.getBoundingClientRect();
            const mx = e.clientX - box.left, my = e.clientY - box.top;
            const f = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
            const k = Math.min(40, Math.max(0.1, t.current.k * f));
            t.current = { k, x: mx - (mx - t.current.x) * (k / t.current.k), y: my - (my - t.current.y) * (k / t.current.k) };
            apply();
        };
        el.addEventListener('wheel', wheel, { passive: false });
        return () => el.removeEventListener('wheel', wheel);
    }, []);
    const dragged = React.useRef(false);
    const onMouseDown = (e: React.MouseEvent) => {
        if (e.button !== 0) {
            return;
        }
        e.preventDefault();
        let last = { x: e.clientX, y: e.clientY };
        let moved = false;
        dragged.current = false;
        const move = (ev: MouseEvent) => {
            const dx = ev.clientX - last.x, dy = ev.clientY - last.y;
            if (moved || Math.abs(dx) + Math.abs(dy) > 3) {
                moved = true;
                t.current = { ...t.current, x: t.current.x + dx, y: t.current.y + dy };
                last = { x: ev.clientX, y: ev.clientY };
                apply();
            }
        };
        const stop = () => {
            dragged.current = moved;
            window.removeEventListener('mousemove', move);
            window.removeEventListener('mouseup', stop, true);
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', stop, true);
    };
    const hot = view.instances.filter(i => !DECORATION.has(i.type));
    return <div ref={boxRef} className='lf-xschem-canvas' onMouseDown={onMouseDown}
        onMouseUp={e => { if (!dragged.current && e.target === boxRef.current) { props.onSelect(undefined); } }}>
        <div ref={layerRef} className='lf-xschem-layer' style={{ width: view.width, height: view.height }}
            onMouseUp={e => { if (!dragged.current && (e.target as HTMLElement).tagName === 'IMG') { props.onSelect(undefined); } }}>
            <img src={props.url} width={view.width} height={view.height} draggable={false} alt='' />
            {hot.map(i => <div key={i.name}
                className={`lf-xschem-hot ${i.sch ? 'lf-xschem-sub' : ''} ${props.selected === i.name ? 'lf-xschem-selected' : ''}`}
                style={{ left: Math.min(i.x1, i.x2), top: Math.min(i.y1, i.y2), width: Math.abs(i.x2 - i.x1), height: Math.abs(i.y2 - i.y1) }}
                title={`${i.name} : ${i.symbol}${i.sch ? `\n${nls.localize('lightningflow/schematic/doubleClickOpen', 'Double-click to open')}` : ''}`}
                onMouseUp={e => { e.stopPropagation(); if (!dragged.current) { props.onSelect(i.name); } }}
                onDoubleClick={e => { e.stopPropagation(); props.onActivate(i); }} />)}
        </div>
    </div>;
}
