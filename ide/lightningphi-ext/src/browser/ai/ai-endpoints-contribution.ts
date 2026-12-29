import { inject, injectable } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { PreferenceScope } from '@theia/core/lib/common/preferences/preference-scope';
import { OpenAiLanguageModelsManager, OpenAiModelDescription } from '@theia/ai-openai/lib/common';
import { PLATFORM_MODEL_ID } from '../../common/platform-model';
import { platformModel } from './platform-model-info';
import { AI_DEFAULT_MODEL_PREF, AI_ENDPOINTS_PREF, AiEndpoint, DEFAULT_MODEL_ALIASES, endpointModelId, normalizeEndpoints } from '../../common/ai-endpoints';

const ALIASES_PREF = 'ai-features.languageModelAliases';

/**
 * 把设置里的模型端点（lightningflow.ai.endpoints）注册成 Theia 的语言模型，改了就跟着增删；
 * 缺省模型（lightningflow.ai.defaultModel）写进对话 / 写代码 / 总结三个模型别名，LightningAgent™ 和 AI Chat 都用它。
 * 直接调 OpenAI 模型管理器注册，key 只存在我们这一项设置里，不再抄一份到 customOpenAiModels。
 */
@injectable()
export class AiEndpointsContribution implements FrontendApplicationContribution {

    @inject(PreferenceService)
    protected readonly preferences!: PreferenceService;

    @inject(OpenAiLanguageModelsManager)
    protected readonly manager!: OpenAiLanguageModelsManager;

    /** 上次注册的模型 id：端点删了、模型删了时要撤掉 */
    protected registered = new Set<string>();

    onStart(): void {
        this.preferences.ready.then(async () => {
            const platform = await platformModel();
            if (platform.managed) {
                return this.usePlatformModel(platform.url);
            }
            this.syncModels();
            this.syncDefault();
            this.watch();
        });
    }

    /** sandbox 模式：只登记平台模型，全部别名指过去；用户设置里的端点不注册 */
    protected async usePlatformModel(url: string): Promise<void> {
        await this.manager.createOrUpdateLanguageModels({ ...this.describe({ name: 'platform', url, models: [] }, 'default'), id: PLATFORM_MODEL_ID, maxRetries: 2 });
        await this.selectModel([...DEFAULT_MODEL_ALIASES, 'default/fast', 'default/code-completion'], PLATFORM_MODEL_ID);
    }

    protected watch(): void {
        this.preferences.onPreferenceChanged(e => {
            if (e.preferenceName === AI_ENDPOINTS_PREF) {
                this.syncModels();
            } else if (e.preferenceName === AI_DEFAULT_MODEL_PREF) {
                this.syncDefault();
            }
        });
    }

    protected describe(e: AiEndpoint, model: string): OpenAiModelDescription {
        return {
            id: endpointModelId(e, model), model, url: e.url, apiKey: e.apiKey || undefined, apiVersion: undefined, maxRetries: 3,
            enableStreaming: true,
            // OpenAI 兼容服务大多不认 developer 角色、也不一定支持 json_schema 结构化输出
            developerMessageSettings: 'system', supportsStructuredOutput: false,
        };
    }

    protected async syncModels(): Promise<void> {
        const endpoints = normalizeEndpoints(this.preferences.get(AI_ENDPOINTS_PREF, [])).filter(e => e.name && e.url);
        const next = endpoints.flatMap(e => e.models.map(m => this.describe(e, m)));
        const ids = new Set(next.map(d => d.id));
        const gone = [...this.registered].filter(id => !ids.has(id));
        if (gone.length) {
            this.manager.removeLanguageModels(...gone);
        }
        if (next.length) {
            await this.manager.createOrUpdateLanguageModels(...next);
        }
        this.registered = ids;
    }

    /** 缺省模型写进别名（用户设置）；空着表示不管，沿用 AI 设置里配的 */
    protected async syncDefault(): Promise<void> {
        const model = (this.preferences.get<string>(AI_DEFAULT_MODEL_PREF, '') ?? '').trim();
        if (model) {
            await this.selectModel(DEFAULT_MODEL_ALIASES, model);
            // Chat session naming asks for default/fast. With only the user's endpoint nothing selects a model for that alias, so every chat
            // logged "No language model found for chat session naming" and the session stayed unnamed: fill it, but never override a choice.
            await this.selectModel(['default/fast'], model, true);
        }
    }

    protected async selectModel(names: string[], model: string, onlyIfUnset = false): Promise<void> {
        const aliases = { ...(this.preferences.get<Record<string, { selectedModel?: string }>>(ALIASES_PREF, {}) ?? {}) };
        if (onlyIfUnset) {
            names = names.filter(a => !aliases[a]?.selectedModel);
        }
        if (names.every(a => aliases[a]?.selectedModel === model)) {
            return;
        }
        for (const a of names) {
            aliases[a] = { ...(aliases[a] ?? {}), selectedModel: model };
        }
        await this.preferences.set(ALIASES_PREF, aliases, PreferenceScope.User);
    }
}
