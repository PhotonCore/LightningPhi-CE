import { nls } from '@theia/core/lib/common/nls';

/**
 * 数据里带来的自由文字（DSE 的 summary.json 规则说明、测试脚本的 docstring……）是写数据的人用的语言，
 * 不跟随界面语言。英文界面里夹一段中文很突兀：这种文字和界面语言不一致时，只放进 tooltip，不在行内显示。
 */
export function fitsUiLanguage(text: string | undefined): boolean {
    if (!text) {
        return false;
    }
    return nls.locale?.toLowerCase().startsWith('zh') ? true : !/[㐀-鿿豈-﫿]/.test(text);
}
