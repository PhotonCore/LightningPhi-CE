import { interfaces } from '@theia/core/shared/inversify';
import { ViewContainer, WidgetFactory, WidgetManager } from '@theia/core/lib/browser';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { ViewPartRegistration } from '../view-registration';

export interface ViewContainerSpec {
    /** 视图容器 id（左侧导航栏上的那一项） */
    id: string;
    label: string;
    iconClass: string;
    /** 容器里的各个 section（widget 工厂 id + 选项），按顺序 */
    parts: Array<{ id: string; options: ViewContainer.Factory.WidgetOptions; when?: () => Promise<boolean> }>;
}

/**
 * 用 Theia 原生的 view container 组织左侧视图（和资源管理器一样）：section 可折叠、可拖动分隔条调高度、
 * 展开状态和高度会记住、右键标题可隐藏，section 自己的操作在它的标题栏上。
 */
export function bindViewContainer(bind: interfaces.Bind, spec: ViewContainerSpec): void {
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: spec.id,
        createWidget: async () => {
            const container = ctx.container.get<ViewContainer.Factory>(ViewContainer.Factory)({ id: spec.id, progressLocationId: spec.id });
            container.setTitleOptions({ label: spec.label, iconClass: spec.iconClass, closeable: true });
            const widgets = ctx.container.get(WidgetManager);
            // 别的装配模块（商业侧）经 ViewPartRegistration 往这个容器补的 section，按 order 与自己的 part 一起排
            const extra = ctx.container.isBoundNamed(ContributionProvider, ViewPartRegistration)
                ? ctx.container.getNamed<ContributionProvider<ViewPartRegistration>>(ContributionProvider, ViewPartRegistration)
                    .getContributions().filter(r => r.container === spec.id)
                : [];
            const parts = extra.length
                ? [...spec.parts, ...extra.map(r => ({ id: r.id, options: r.options, when: r.when }))]
                    .map((p, i) => ({ p, i }))
                    .sort((a, b) => (a.p.options.order ?? 0) - (b.p.options.order ?? 0) || a.i - b.i)
                    .map(x => x.p)
                : spec.parts;
            for (const part of parts) {
                if (part.when && !await part.when()) {
                    continue;
                }
                container.addWidget(await widgets.getOrCreateWidget(part.id), part.options);
            }
            fitToContent(container);
            return container;
        },
    })).inSingletonScope();
}

/** 分节标题栏以外、内容区至少留的高度（约两行），和 Theia 缺省的分节最小高度一致 */
const MIN_BODY = 48;

/**
 * 空间够的时候，各分节按内容分高度：每节刚好放下自己的内容，多出的给最后一个展开的分节；不够时按内容比例一起压缩
 * （每节至少两行），被压的分节自己出滚动条（.lf-pane-scroll）。用户拖过分隔条之后就不再自动调整（直到重新加载）。
 * 内容变了（换了选中项、加载完数据）会重新算：分节里的 DOM 变化防抖后触发。
 */
function fitToContent(container: ViewContainer): void {
    let manual = false;
    let timer: number | undefined;
    const fit = () => {
        if (manual || !container.isVisible) {
            return;
        }
        const layout = container.containerLayout;
        const parts = container.getParts().filter(p => !p.isHidden);
        const open = parts.filter(p => !p.collapsed);
        if (!open.length) {
            return;
        }
        // 每节内容的实际高度：.lf-pane-scroll 的内容高度；不是我们的面板（没有 .lf-pane）就不动它的比例
        const want = open.map(p => {
            const scroll = p.node.querySelector<HTMLElement>('.lf-pane-scroll');
            if (!scroll) {
                return undefined;
            }
            const footer = p.node.querySelector<HTMLElement>('.lf-pane-footer');
            return Math.max(MIN_BODY, contentHeight(scroll) + (footer?.offsetHeight ?? 0) + 2);
        });
        if (want.some(w => w === undefined)) {
            return;
        }
        const need = (want as number[]).reduce((a, b) => a + b, 0);
        const avail = layout.getAvailableSize();
        if (avail <= 0) {
            return;
        }
        let sizes: number[];
        if (need <= avail) {
            // 放得下：各节刚好放下内容，多出的给最后一节
            sizes = [...(want as number[])];
            sizes[sizes.length - 1] += avail - need;
        } else {
            // 放不下：注水式分配——内容少于平均份额的分节拿到完整高度，剩下的再平分给内容多的分节
            // （按比例压缩会把只有一两行的小分节压到看不全，大列表却照样要滚动），被压的分节自己出滚动条
            sizes = waterFill(want as number[], avail);
        }
        let k = 0;
        layout.setPartSizes(parts.map(p => p.collapsed ? undefined : sizes[k++]));
    };
    const schedule = () => {
        window.clearTimeout(timer);
        timer = window.setTimeout(fit, 150);
    };
    // 用户按下分隔条：以后不再自动调整
    container.node.addEventListener('mousedown', e => {
        if ((e.target as HTMLElement).classList?.contains('lm-SplitPanel-handle')) {
            manual = true;
        }
    }, true);
    const observer = new MutationObserver(schedule);
    observer.observe(container.node, { childList: true, subtree: true, characterData: true });
    const resize = new ResizeObserver(schedule);
    resize.observe(container.node);
    container.disposed.connect(() => { observer.disconnect(); resize.disconnect(); window.clearTimeout(timer); });
}

/** 在 avail 里给每节分高度：够的分节按需要给，不够的平分剩下的（每节至少 MIN_BODY） */
function waterFill(want: number[], avail: number): number[] {
    const sizes = new Array<number>(want.length).fill(0);
    let left = avail;
    let rest = want.map((_, i) => i);
    for (;;) {
        const share = left / rest.length;
        const fits = rest.filter(i => want[i] <= share);
        if (!fits.length) {
            break;
        }
        fits.forEach(i => { sizes[i] = want[i]; left -= want[i]; });
        rest = rest.filter(i => want[i] > share);
        if (!rest.length) {
            return sizes;
        }
    }
    rest.forEach(i => { sizes[i] = Math.max(MIN_BODY, Math.floor(left / rest.length)); });
    return sizes;
}

/** 滚动区里内容的实际高度（内容比滚动区矮时 scrollHeight 等于滚动区本身，量不出来） */
function contentHeight(scroll: HTMLElement): number {
    const box = scroll.getBoundingClientRect();
    let bottom = box.top;
    for (const child of Array.from(scroll.children)) {
        const r = child.getBoundingClientRect();
        const mb = parseFloat(getComputedStyle(child).marginBottom) || 0;
        bottom = Math.max(bottom, r.bottom + mb);
    }
    return Math.ceil(bottom - box.top + scroll.scrollTop + (parseFloat(getComputedStyle(scroll).paddingBottom) || 0));
}
