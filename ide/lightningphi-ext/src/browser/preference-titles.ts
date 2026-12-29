import { injectable } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import { PreferenceTreeLabelProvider } from '@theia/preferences/lib/browser/util/preference-tree-label-provider';

/** 设置 id 的一段 → 界面文字；没有词条时用上游拼好的英文 */
export const preferenceSegmentLabel = (segment: string, fallback: string): string => nls.localize(`lightningflow/pref/${segment}`, fallback);

/**
 * 设置页的条目标题与分组名是 Theia 从设置 id 逐段拼出来的（`files.autoSave` → "Files: Auto Save"），上游不翻译。
 * 这里按段查词条 `lightningflow/pref/<段>`（i18n/preferences.zh-cn.json），没有词条的段保持原样；设置 id 本身不变。
 */
@injectable()
export class LocalizedPreferenceLabelProvider extends PreferenceTreeLabelProvider {
    override formatString(segment: string): string {
        return preferenceSegmentLabel(segment, super.formatString(segment));
    }
}
