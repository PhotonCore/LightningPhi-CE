import { nls } from '@theia/core/lib/common/nls';

/**
 * kweb（第三方查看器，不 fork）页面上的固定文字：它的界面是静态 HTML + viewer.js 里写死的英文，
 * 没有本地化机制。iframe 与 IDE 同源，这里在页面里按精确文本把这些词换成当前界面语言（英文界面不动）。
 * 版图里的数据（图层名、单元名、PDK 的 .lyp 里的名字）不翻译。
 */
export function kwebStrings(): Record<string, string> {
    return {
        'Clear Rulers': nls.localize('lightningflow/layout/kwebClearRulers', 'Clear Rulers'),
        'Zoom Fit': nls.localize('lightningflow/layout/kwebZoomFit', 'Zoom Fit'),
        'Reload': nls.localize('lightningflow/layout/kwebReload', 'Reload'),
        'Layers': nls.localize('lightningflow/layout/kwebLayers', 'Layers'),
        'Cells': nls.localize('lightningflow/layout/kwebCells', 'Cells'),
        'Cell MetaInfo': nls.localize('lightningflow/layout/kwebCellMetaInfo', 'Cell MetaInfo'),
        'RDB': nls.localize('lightningflow/layout/kwebRdb', 'RDB'),
        'Hide Empty Layers': nls.localize('lightningflow/layout/kwebHideEmptyLayers', 'Hide Empty Layers'),
        'Filter by Category': nls.localize('lightningflow/layout/kwebFilterCategory', 'Filter by Category'),
        'Filter by Cell': nls.localize('lightningflow/layout/kwebFilterCell', 'Filter by Cell'),
        'KWeb GDS File Viewer': nls.localize('lightningflow/layout/kwebTitle', 'KWeb GDS File Viewer'),
        'select': nls.localize('lightningflow/layout/kwebModeSelect', 'select'),
        'move': nls.localize('lightningflow/layout/kwebModeMove', 'move'),
        'ruler': nls.localize('lightningflow/layout/kwebModeRuler', 'ruler'),
    };
}

/** 把页面里的固定文字换成当前语言；之后动态加进来的节点也换。英文界面什么都不做 */
export function localizeKwebDocument(doc: Document, strings: Record<string, string> = kwebStrings()): void {
    const changed = Object.entries(strings).filter(([en, loc]) => en !== loc);
    if (!changed.length || !doc.body) {
        return;
    }
    const map = new Map(changed);
    const visit = (root: Node): void => {
        const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            const text = n.textContent ?? '';
            const loc = map.get(text.trim());
            if (loc !== undefined && n.parentElement && !/^(SCRIPT|STYLE)$/.test(n.parentElement.tagName)) {
                n.textContent = text.replace(text.trim(), loc);
            }
        }
    };
    visit(doc.body);
    const win = doc.defaultView;
    if (!win) {
        return;
    }
    new win.MutationObserver(records => {
        for (const r of records) {
            r.addedNodes.forEach(node => visit(node));
            if (r.type === 'characterData') {
                visit(r.target.parentNode ?? r.target);
            }
        }
    }).observe(doc.body, { childList: true, subtree: true, characterData: true });
}
