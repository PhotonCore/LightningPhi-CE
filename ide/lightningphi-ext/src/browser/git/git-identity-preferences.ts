import { PreferenceSchema } from '@theia/core/lib/common/preferences/preference-schema';
import { PreferenceScope } from '@theia/core/lib/common/preferences/preference-scope';
import { nls } from '@theia/core/lib/common/nls';
import { GIT_IDENTITY_PENDING_PREF } from '../../common/git-identity';

export const GIT_IDENTITY_PREF = 'lightningflow.git.identity';

/**
 * 设置界面「LightningPhi › Git」：提交署名。GIT_IDENTITY_PREF 只是设置界面里的挂靠点（值不存），内容由 git-identity-renderer 画；
 * 实际署名写在工作区仓库的 .git/config。GIT_IDENTITY_PENDING_PREF 存“还没有版本库时保存的署名”，不在界面里列出
 */
export const gitIdentityPreferenceSchema: PreferenceSchema = {
    properties: {
        [GIT_IDENTITY_PREF]: {
            type: 'string',
            scope: PreferenceScope.User,
            default: '',
            markdownDescription: nls.localize('lightningflow/git/identityPref',
                'Name and email recorded on your commits. Saved into this workspace\'s repository (its local git config, only `user.name` and `user.email`).'),
        },
        [GIT_IDENTITY_PENDING_PREF]: {
            type: 'string',
            scope: PreferenceScope.User,
            default: '{}',
            included: false,
            hidden: true,
        },
    },
};
