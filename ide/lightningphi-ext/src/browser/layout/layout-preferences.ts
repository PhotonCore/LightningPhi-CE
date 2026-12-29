import { PreferenceSchema } from '@theia/core/lib/common/preferences/preference-schema';
import { nls } from '@theia/core/lib/common/nls';
import { LARGE_LAYOUT_MB_DEFAULT, LARGE_LAYOUT_MB_PREF } from '../../common/layout-size-guard';

/** 设置界面「LightningPhi › Layout」：版图超过这个大小先提示再打开（设计稿 2.5） */
export const layoutPreferenceSchema: PreferenceSchema = {
    properties: {
        [LARGE_LAYOUT_MB_PREF]: {
            type: 'number',
            default: LARGE_LAYOUT_MB_DEFAULT,
            minimum: 1,
            description: nls.localize('lightningflow/layout/largeFilePref',
                'Layout files larger than this many MB ask for confirmation before they are opened in the Layout view, because loading them may take a while.'),
        },
    },
};
