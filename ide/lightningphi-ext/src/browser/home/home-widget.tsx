import * as React from 'react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { Message, Widget } from '@theia/core/lib/browser';
import URI from '@theia/core/lib/common/uri';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { HomeNavigator } from './home-navigator';
import { nls } from '@theia/core/lib/common/nls';
import { HomeFlow, StepDir, moduleIconClass } from './home-flow';

/** 最近的工作区列几个 */
const RECENT_LIMIT = 5;
/** 说明区滑出的文字留多久（和 CSS 动画时长一致） */
const SLIDE_MS = 420;

interface DescItem {
    key: number;
    step: number;
    /** enter-right / enter-left：从右 / 左滑入；leave-left / leave-right：向左 / 右滑出 */
    motion: string;
}

/**
 * 主区域的 Home 页：两列。
 * 左列：Create new design（描述 → 新需求会话 → LightningAgent）、Recent workspaces；
 * 右列：自动播放的流程图和播放控制、当前模块的说明（切换时左右滑动）。常驻、不可关闭。
 * 流程图只在可见时画：隐藏时量不到尺寸，缩放和连线都会错。
 */
@injectable()
export class HomeWidget extends ReactWidget {

    static readonly ID = 'lightningflow:home-flow';
    static readonly LABEL = nls.localize('lightningflow/home/home', 'Home');

    @inject(HomeNavigator)
    protected readonly navigator!: HomeNavigator;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    protected flow!: HomeFlow;
    protected host: HTMLElement | undefined;
    protected rendered = false;

    protected draft = '';
    protected creating = false;
    protected recent: string[] | undefined;

    protected desc: DescItem[] = [{ key: 0, step: 0, motion: '' }];
    protected descSeq = 0;
    protected descTimer: number | undefined;

    @postConstruct()
    protected init(): void {
        this.id = HomeWidget.ID;
        this.title.label = HomeWidget.LABEL;
        this.title.caption = nls.localize('lightningflow/home/flowCaption', 'LightningPhi design flow');
        this.title.iconClass = 'codicon codicon-home';
        this.title.closable = false;
        this.addClass('lf-home');
        this.flow = new HomeFlow(this.navigator.flowGraph(), id => this.navigator.open(id));
        this.flow.onChange = () => this.onStep();
        this.toDispose.push({ dispose: () => this.flow.dispose() });
        this.toDispose.push(this.workspace.onWorkspaceChanged(() => this.loadRecent()));
        this.loadRecent();
        this.update();
    }

    protected async loadRecent(): Promise<void> {
        try {
            this.recent = await this.workspace.recentWorkspaces();
        } catch {
            this.recent = [];
        }
        this.update();
    }

    /** 当前步变了：说明区旧文字滑出、新文字滑入（前进向左，后退向右）；只是播放状态变了就只刷新按钮 */
    protected onStep(): void {
        const current = this.desc.find(d => !d.motion.startsWith('leave'));
        if (current?.step !== this.flow.step) {
            const dir: StepDir = this.flow.dir;
            this.desc = [
                ...(current ? [{ ...current, motion: dir > 0 ? 'leave-left' : 'leave-right' }] : []),
                { key: ++this.descSeq, step: this.flow.step, motion: dir > 0 ? 'enter-right' : 'enter-left' },
            ];
            window.clearTimeout(this.descTimer);
            this.descTimer = window.setTimeout(() => {
                this.desc = this.desc.filter(d => !d.motion.startsWith('leave'));
                this.update();
            }, SLIDE_MS);
        }
        this.update();
    }

    protected setHost = (el: HTMLDivElement | null) => {
        this.host = el ?? undefined;
        if (el && this.isVisible) {
            this.ensureRendered();
        }
    };

    protected ensureRendered(): void {
        if (!this.host) {
            return;
        }
        if (!this.rendered) {
            this.rendered = true;
            this.flow.render(this.host);
        } else {
            this.flow.relayout();
        }
        this.flow.resume();
    }

    // 第一次加进主区域就直接可见时收到的是 after-attach，不是 after-show；两个都要接
    protected override onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        if (this.isVisible) {
            this.ensureRendered();
        }
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        this.ensureRendered();
        this.loadRecent();
    }

    protected override onAfterHide(msg: Message): void {
        super.onAfterHide(msg);
        this.flow.suspend();
    }

    protected override onResize(msg: Widget.ResizeMessage): void {
        super.onResize(msg);
        if (this.rendered && this.isVisible) {
            this.flow.relayout();
        }
    }

    protected async create(): Promise<void> {
        const text = this.draft.trim();
        if (!text || this.creating) {
            return;
        }
        this.creating = true;
        this.update();
        try {
            await this.navigator.createDesign(text);
            this.draft = '';
        } finally {
            this.creating = false;
            this.update();
        }
    }

    protected render(): React.ReactNode {
        return <div className='lf-home-grid'>
            <div className='lf-home-left'>
                {this.renderCreate()}
                {this.navigator.cards().map(c => <React.Fragment key={c.id}>{c.render(id => this.navigator.open(id))}</React.Fragment>)}
                {this.renderRecent()}
            </div>
            <div className='lf-home-right'>
                <div className='lf-home-flowbox'>
                    <div className='lf-home-stagebox'><div className='lf-home-host' ref={this.setHost} /></div>
                    {this.renderControls()}
                </div>
                {this.renderDesc()}
            </div>
        </div>;
    }

    protected renderCreate(): React.ReactNode {
        const empty = !this.draft.trim();
        return <section className='lf-home-card lf-home-create'>
            <h2 className='lf-home-h'>{nls.localize('lightningflow/home/createNewDesign', 'Create new design')}</h2>
            {/* 边框上一段带尾巴的光晕顺时针绕行 */}
            <div className='lf-home-glow'>
                <span className='lf-home-glow-halo' aria-hidden><span><span className='lf-home-glow-spin' /></span></span>
                <span className='lf-home-glow-ring' aria-hidden><span className='lf-home-glow-spin' /></span>
                <textarea className='theia-input lf-home-input' rows={3} placeholder={nls.localize('lightningflow/home/describePlaceholder', 'Describe what you want to design…')}
                    value={this.draft} disabled={this.creating}
                    onChange={e => { this.draft = e.target.value; this.update(); }}
                    onKeyDown={e => {
                        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                            e.preventDefault();
                            this.create();
                        }
                    }} />
            </div>
            <div className='lf-home-create-row'>
                <span className='lf-home-hint'>{nls.localize('lightningflow/home/createHint', 'Starts a requirements session in LightningAgent™ · {0}', 'Ctrl+Enter')}</span>
                <button className='theia-button main' disabled={empty || this.creating} onClick={() => this.create()}>
                    {this.creating ? nls.localize('lightningflow/home/creating', 'Creating…') : nls.localize('lightningflow/home/create', 'Create')}
                </button>
            </div>
        </section>;
    }

    protected renderRecent(): React.ReactNode {
        const current = this.workspace.workspace?.resource.toString();
        const list = (this.recent ?? []).slice(0, RECENT_LIMIT);
        return <section className='lf-home-card lf-home-recent'>
            <h2 className='lf-home-h'>{nls.localize('lightningflow/home/recentWorkspaces', 'Recent workspaces')}</h2>
            {this.recent === undefined ? <div className='lf-home-hint'>{nls.localize('lightningflow/home/loading', 'Loading…')}</div>
                : !list.length ? <div className='lf-home-hint'>{nls.localize('lightningflow/home/noRecentWorkspaces', 'No recent workspaces')}</div>
                    : <ul className='lf-home-recent-list'>{list.map(u => {
                        const uri = new URI(u);
                        const path = uri.path.fsPath();
                        const isCurrent = u === current;
                        return <li key={u} className={`lf-home-recent-item ${isCurrent ? 'lf-current' : ''}`} title={path}
                            onClick={() => !isCurrent && this.workspace.open(uri, { preserveWindow: true })}>
                            <span className='codicon codicon-folder' />
                            <span className='lf-home-recent-name'>{uri.path.base}</span>
                            <span className='lf-home-recent-path'>{path}</span>
                            {isCurrent && <span className='lf-home-recent-tag'>{nls.localize('lightningflow/home/current', 'current')}</span>}
                        </li>;
                    })}</ul>}
        </section>;
    }

    protected renderControls(): React.ReactNode {
        const f = this.flow;
        const btn = (icon: string, title: string, onClick: () => void, disabled = false, primary = false) =>
            <button className={`lf-home-ctl ${primary ? 'lf-primary' : ''}`} title={title} aria-label={title} disabled={disabled}
                onClick={onClick}><span className={`codicon codicon-${icon}`} /></button>;
        return <div className='lf-home-controls'>
            {btn('arrow-left', nls.localize('lightningflow/home/previous', 'Previous'), () => f.prev())}
            {btn(f.playing ? 'debug-pause' : 'play', f.playing ? nls.localize('lightningflow/home/pause', 'Pause') : nls.localize('lightningflow/home/play', 'Play'), () => f.playing ? f.pause() : f.play(), false, true)}
            {btn('arrow-right', nls.localize('lightningflow/home/next', 'Next'), () => f.next())}
            {btn('debug-restart', nls.localize('lightningflow/home/replay', 'Replay'), () => f.replay())}
            <span className='lf-home-steps'>
                {f.graph.steps.map((id, i) => <span key={id} className={`lf-home-dot ${i === f.step ? 'lf-on' : ''}`}
                    title={f.graph.byId(id)?.name} onClick={() => f.goto(i, i < f.step ? -1 : 1)} />)}
            </span>
        </div>;
    }

    protected renderDesc(): React.ReactNode {
        const graph = this.flow.graph;
        const item = (step: number, extra?: { key: number; motion: string }) => {
            const m = graph.byId(graph.steps[step])!;
            return <div key={extra ? extra.key : `sizer-${step}`} className={`lf-home-desc-item ${extra ? extra.motion : 'lf-sizer'}`}
                aria-hidden={extra ? undefined : true}>
                <div className='lf-home-desc-head'>
                    <span className={moduleIconClass(m)} />
                    <span className='lf-home-desc-name'>{m.name}</span>
                    <span className='lf-home-desc-step'>{step + 1} / {graph.steps.length}</span>
                </div>
                <div className='lf-home-desc-text'>{m.intro}</div>
            </div>;
        };
        // 所有说明叠在同一格里、不可见，撑出最长那段的高度：切换时布局不跳
        return <div className='lf-home-desc' aria-live='polite'>
            {graph.steps.map((_, step) => item(step))}
            {this.desc.map(d => item(d.step, d))}
        </div>;
    }
}
