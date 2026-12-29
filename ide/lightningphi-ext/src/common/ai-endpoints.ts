/**
 * 模型端点（OpenAI 兼容的服务，例如 Kimi、DeepSeek、公司内部的网关）：在 Theia 的设置界面里增删，指定缺省模型。
 * 只存在用户设置里（~/.ide/settings.json），不进任何仓库：API key 是个人的。
 */
export const AI_ENDPOINTS_PREF = 'lightningflow.ai.endpoints';
export const AI_DEFAULT_MODEL_PREF = 'lightningflow.ai.defaultModel';

export interface AiEndpoint {
    /** 模型 id 的前缀：<name>/<model> */
    name: string;
    /** OpenAI 兼容接口的 base URL，例如 https://api.kimi.com/coding/v1 */
    url: string;
    apiKey?: string;
    /** 这个端点上要用的模型 */
    models: string[];
}

/** 缺省模型写进 Theia 的这几个别名：对话、写代码、总结（fast / code-completion 仍用各自的小模型） */
export const DEFAULT_MODEL_ALIASES = ['default/universal', 'default/code', 'default/summarize'];

export function endpointModelId(e: AiEndpoint, model: string): string {
    return `${e.name}/${model}`;
}

/** 设置里读出来的值可能不完整（手改 settings.json）：规整成可用的端点 */
export function normalizeEndpoints(v: unknown): AiEndpoint[] {
    if (!Array.isArray(v)) {
        return [];
    }
    return v.filter((e): e is Record<string, unknown> => !!e && typeof e === 'object').map(e => ({
        name: String(e.name ?? '').trim(),
        url: String(e.url ?? '').trim(),
        apiKey: typeof e.apiKey === 'string' ? e.apiKey : undefined,
        models: Array.isArray(e.models) ? e.models.map(m => String(m).trim()).filter(Boolean)
            : typeof e.models === 'string' ? e.models.split(',').map(m => m.trim()).filter(Boolean) : [],
    }));
}
