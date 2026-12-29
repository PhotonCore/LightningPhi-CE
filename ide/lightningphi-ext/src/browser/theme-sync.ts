import { ThemeService } from '@theia/core/lib/browser/theming';
import { Disposable } from '@theia/core/lib/common/disposable';

/** Theia 的主题类型 */
export type ThemeKind = 'dark' | 'light' | 'hc' | 'hcLight';

export function themeKind(themes: ThemeService): ThemeKind {
    return themes.getCurrentTheme().type as ThemeKind;
}

export function isLightTheme(kind: ThemeKind): boolean {
    return kind === 'light' || kind === 'hcLight';
}

/** 编辑器背景色（#rrggbb），嵌入的查看器用它当画布底色，和 IDE 协调 */
export function editorBackgroundHex(): string {
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--theia-editor-background').trim() || '#1e1e1e';
    // 可能是 #rgb / #rrggbb / #rrggbbaa / rgb(...)：交给浏览器算出 rgb(...) 再转
    const probe = document.createElement('span');
    probe.style.color = raw;
    document.body.appendChild(probe);
    const rgb = getComputedStyle(probe).color.match(/\d+(\.\d+)?/g)?.slice(0, 3).map(Number) ?? [30, 30, 30];
    probe.remove();
    return `#${rgb.map(v => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * 主题变了之后调用 fn。Theia 换 CSS 颜色变量是在同一个事件里做的，顺序不定，所以推迟一帧再读颜色。
 */
export function onThemeChange(themes: ThemeService, fn: () => void): Disposable {
    return themes.onDidColorThemeChange(() => requestAnimationFrame(() => fn()));
}
