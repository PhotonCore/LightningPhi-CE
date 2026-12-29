import { PreferenceSchema } from '@theia/core/lib/common/preferences/preference-schema';
import { PreferenceScope } from '@theia/core/lib/common/preferences/preference-scope';
import { nls } from '@theia/core/lib/common/nls';
import { AI_DEFAULT_MODEL_PREF, AI_ENDPOINTS_PREF } from '../../common/ai-endpoints';

/**
 * 设置界面「LightningPhi › AI」：模型端点和缺省模型（scope 为 User：只在用户设置里，不会写进工作区）。
 * 两项在设置界面里用自定义的编辑器（ai-endpoints-renderer.tsx）：端点是可增删的表格，缺省模型是下拉框
 */
export const aiEndpointsPreferenceSchema: PreferenceSchema = {
    properties: {
        [AI_ENDPOINTS_PREF]: {
            type: 'array',
            scope: PreferenceScope.User,
            default: [],
            markdownDescription: nls.localize('lightningflow/ai/endpointsPref',
                'Model endpoints: OpenAI-compatible services (Kimi, DeepSeek, a company gateway…). Each has a name (prefix of its model ids, e.g. {0}), the base URL, the API key and the models to use. Stored in your user settings only, never in a repository.',
                '`kimi/kimi-for-coding`'),
            items: {
                type: 'object',
                properties: {
                    name: { type: 'string' },
                    url: { type: 'string' },
                    apiKey: { type: 'string' },
                    models: { type: 'array', items: { type: 'string' } },
                },
                required: ['name', 'url'],
            },
        },
        [AI_DEFAULT_MODEL_PREF]: {
            type: 'string',
            scope: PreferenceScope.User,
            default: '',
            markdownDescription: nls.localize('lightningflow/ai/defaultModelPref',
                'Default model for chat, code and summaries (LightningAgent™ and the AI Chat), e.g. {0}. Empty: keep the model configured in the AI settings.',
                '`kimi/kimi-for-coding`'),
        },
    },
};
