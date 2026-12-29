/** 用户手册：lightningphi-ext/manual/ 下的静态 HTML，IDE 后端同源托管，在浏览器新标签页打开 */
export const MANUAL_PATH = '/lightningflow/manual/';
export const MANUAL_ENTRY = `${MANUAL_PATH}index.html`;

/** 按界面语言选手册版本：简体中文在 manual/zh-cn/，其余用英文 */
export function manualEntry(language: string): string {
    return language === 'zh-cn' ? `${MANUAL_PATH}zh-cn/index.html` : MANUAL_ENTRY;
}
export const OPEN_MANUAL_COMMAND = { id: 'lightningflow.openManual', label: 'Open User Manual' };

/**
 * 目录页里的 `<!--lf:名字-->` 占位：商业版的章节（卡片、导航行）放在 manual/pro/<名字>.html，装配时补进来；
 * 没有这个文件（公开版）就删掉占位，目录页只列基础章节。
 *
 * 正文里“公开版与商业版说法不同”的段落写成 `<!--lf-or:名字-->公开版的文字<!--/lf-or:名字-->`：基础页面放公开版（CE）的文字，
 * 商业版把自己的文字放在 manual/pro/<名字>.html（文件在就整段取代，空文件 = 删掉这一段），公开版没有 pro/ 目录，原样保留基础文字。
 * 各页（不只目录页）装配时都经本函数。
 */
export function fillManualFragments(html: string, readFragment: (name: string) => string | undefined): string {
    return html
        .replace(/<!--lf-or:([\w-]+)-->([\s\S]*?)<!--\/lf-or:\1-->/g, (_m, name: string, base: string) => readFragment(name) ?? base)
        .replace(/[ \t]*<!--lf:([\w-]+)-->\n?/g, (_m, name: string) => readFragment(name) ?? '');
}
