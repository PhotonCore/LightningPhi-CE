import * as React from 'react';
import { nls } from '@theia/core/lib/common/nls';

/**
 * 左侧各视图（Home / Architect / Schematic / Simulation / Layout）共用的面板组件，外观对齐 Theia / VS Code 的原生侧栏：
 * 分区标题、22px 列表行、搜索框、状态行、空状态和提示。样式在 style/pane.css。
 * 视图级操作（刷新、新建等）不放在面板里，放在视图标题栏的图标按钮（pane-toolbar.ts）。
 */

/** 面板根：可滚动的内容 + 可选的固定底栏 */
export function Pane(props: { children?: React.ReactNode; footer?: React.ReactNode; className?: string }): React.ReactElement {
    return <div className={`lf-pane ${props.className ?? ''}`}>
        <div className='lf-pane-scroll'>{props.children}</div>
        {props.footer && <div className='lf-pane-footer'>{props.footer}</div>}
    </div>;
}

/** 面板内的 tab（VS Code 面板标签的样式：大写小字，当前项下划线） */
export function PaneTabs<T extends string>(props: { tabs: Array<{ id: T; label: string; count?: number }>; active: T; onChange(id: T): void }): React.ReactElement {
    return <div className='lf-pane-tabs' role='tablist'>
        {props.tabs.map(t => <button key={t.id} role='tab' aria-selected={t.id === props.active}
            className={`lf-pane-tab ${t.id === props.active ? 'lf-active' : ''}`} onClick={() => props.onChange(t.id)}>
            {t.label}{t.count !== undefined && <span className='lf-pane-badge'>{t.count}</span>}
        </button>)}
    </div>;
}

export type StatusState = 'ok' | 'busy' | 'error' | 'idle';

/** 状态行：小圆点（或转圈）+ 一句话；鼠标悬停看详情 */
export function PaneStatus(props: { state: StatusState; children: React.ReactNode; title?: string }): React.ReactElement {
    return <div className={`lf-pane-status lf-${props.state}`} title={props.title}>
        {props.state === 'busy' ? <span className='codicon codicon-loading codicon-modifier-spin' /> : <span className='lf-dot' />}
        <span className='lf-pane-status-text'>{props.children}</span>
    </div>;
}

/** 可折叠分区：大写标题 + 右侧计数 / 摘要 / 操作 */
export function PaneSection(props: {
    title: string;
    open: boolean;
    onToggle(): void;
    count?: number;
    summary?: React.ReactNode;
    actions?: React.ReactNode;
    children?: React.ReactNode;
}): React.ReactElement {
    return <div className={`lf-pane-section ${props.open ? 'lf-open' : ''}`}>
        <div className='lf-pane-section-head' onClick={props.onToggle} role='button' aria-expanded={props.open}>
            <span className={`codicon ${props.open ? 'codicon-chevron-down' : 'codicon-chevron-right'}`} />
            <span className='lf-pane-section-title'>{props.title}</span>
            {props.summary !== undefined && <span className='lf-pane-section-summary'>{props.summary}</span>}
            <span className='lf-grow' />
            {props.open && props.actions && <span className='lf-pane-section-actions' onClick={e => e.stopPropagation()}>{props.actions}</span>}
            {props.count !== undefined && <span className='lf-pane-badge'>{props.count}</span>}
        </div>
        {props.open && <div className='lf-pane-section-body'>{props.children}</div>}
    </div>;
}

/** 搜索 / 过滤框：左边放大镜，有内容时右边清除 */
export function SearchBox(props: { value: string; placeholder: string; onChange(v: string): void }): React.ReactElement {
    return <div className='lf-search'>
        <span className='codicon codicon-search' />
        <input className='theia-input' value={props.value} placeholder={props.placeholder} spellCheck={false}
            onChange={e => props.onChange(e.currentTarget.value)}
            onKeyDown={e => { if (e.key === 'Escape') { props.onChange(''); } }} />
        {props.value && <span className='codicon codicon-close lf-icon-action' title={nls.localize('lightningflow/pane/clear', 'Clear')} onClick={() => props.onChange('')} />}
    </div>;
}

/**
 * 列表行，和资源管理器的树节点对齐：左边留 16px 的折叠箭头位（可展开的行放箭头，普通行留空），
 * 然后图标 + 名字 + 淡色说明（先截它）+ 右侧信息；窄面板时右侧信息自动隐藏
 */
export function ListRow(props: {
    icon: string;
    /** 可展开的行：true 展开 / false 折叠；不给就是普通行（箭头位留空） */
    expanded?: boolean;
    label: React.ReactNode;
    detail?: React.ReactNode;
    meta?: React.ReactNode;
    title?: string;
    selected?: boolean;
    indent?: number;
    onClick?(): void;
    actions?: React.ReactNode;
    iconTitle?: string;
    badge?: React.ReactNode;
    /** 单选列表：图标位换成原生单选框（选中靠它表示，不改背景色）；name 相同的行是一组 */
    radio?: { name: string; checked: boolean; disabled?: boolean };
    /** 两行：说明放在名字下面一行、占满整行宽（说明长、侧栏窄时不至于只剩几个字） */
    stacked?: boolean;
}): React.ReactElement {
    // 缩进的行（树的子节点）在父节点折叠箭头的中线上画一条竖线（和 Explorer 的缩进参考线一样）
    return <div className={`lf-row-item ${props.selected ? 'lf-selected' : ''} ${props.onClick ? 'lf-clickable' : ''} ${props.indent ? 'lf-row-child' : ''} ${props.stacked ? 'lf-row-stacked' : ''}`}
        style={props.indent ? { paddingLeft: 8 + props.indent * 8, ['--lf-guide-x' as string]: `${8 + (props.indent - 1) * 8 + 8}px` } : undefined}
        title={props.title} onClick={props.onClick} role={props.onClick ? 'button' : undefined}>
        <span className={`lf-row-twistie ${props.expanded === undefined ? '' : `codicon ${props.expanded ? 'codicon-chevron-down' : 'codicon-chevron-right'}`}`} />
        {props.radio
            ? <input type='radio' className='lf-row-radio' name={props.radio.name} checked={props.radio.checked} disabled={props.radio.disabled}
                tabIndex={props.radio.checked ? 0 : -1}
                onChange={() => props.onClick?.()} onClick={e => e.stopPropagation()} aria-label={typeof props.label === 'string' ? props.label : props.title?.split('\n')[0]} />
            : <span className={`codicon ${props.icon} lf-row-icon`} title={props.iconTitle} />}
        {props.stacked
            ? <span className='lf-row-text'>
                <span className='lf-row-line'><span className='lf-row-label'>{props.label}</span>{props.badge}</span>
                {props.detail !== undefined && <span className='lf-row-detail'>{props.detail}</span>}
            </span>
            : <>
                <span className='lf-row-label'>{props.label}</span>
                {props.badge}
                {props.detail !== undefined && <span className='lf-row-detail'>{props.detail}</span>}
            </>}
        {props.meta !== undefined && <span className='lf-row-meta'>{props.meta}</span>}
        {props.actions && <span className='lf-row-actions' onClick={e => e.stopPropagation()}>{props.actions}</span>}
    </div>;
}

/** 空状态：图标 + 一句话 + 可选操作 */
export function EmptyState(props: { icon: string; children: React.ReactNode; action?: React.ReactNode }): React.ReactElement {
    return <div className='lf-empty'>
        <span className={`codicon ${props.icon}`} />
        <div className='lf-empty-text'>{props.children}</div>
        {props.action && <div className='lf-empty-action'>{props.action}</div>}
    </div>;
}

/** 面板底部的小提示 */
export function PaneHint(props: { children: React.ReactNode }): React.ReactElement {
    return <div className='lf-pane-hint'><span className='codicon codicon-info' /><span>{props.children}</span></div>;
}

/** 长说明收进悬停提示：行内只留一个 ⓘ */
export function InfoTip(props: { text: string }): React.ReactElement {
    return <span className='codicon codicon-info lf-info-tip' title={props.text} aria-label={props.text} />;
}

/** 把本地化文字里的 {0}、{1}… 换成 React 节点（比如 <code>），整句一起翻译 */
export function withNodes(text: string, ...nodes: React.ReactNode[]): React.ReactNode[] {
    return text.split(/\{(\d+)\}/).map((part, i) => i % 2 ? <React.Fragment key={i}>{nodes[Number(part)]}</React.Fragment> : part);
}

/** 字节数的简写 */
export function fmtSize(n: number): string {
    return n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} GB` : n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB`
        : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`;
}
