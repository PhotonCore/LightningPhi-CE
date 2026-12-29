/**
 * 平台模型：sandbox 模式下 S 没有网络，聊天只能经 agent.sock 的模型代理到达后台配置的模型。
 * 后端在 S 里起一个回环转发器，前端把它登记成唯一的缺省模型；用户不填端点、key、模型名。
 */
export const PLATFORM_MODEL_PATH = '/lf/platform-model';
/** 前端登记的模型 id；真实模型名由后台下发，转发器在请求里填上 */
export const PLATFORM_MODEL_ID = 'platform/default';

export type PlatformModelInfo = { managed: false } | { managed: true; url: string };

/** sandbox 模式下用不了、也不给改的设置项（按前缀） */
export const MANAGED_PREFERENCE_PREFIXES = [
    'lightningflow.ai.',
    'ai-features.openAiOfficial.',
    'ai-features.openAiCustom.',
    'ai-features.ollama.',
    'ai-features.languageModelAliases',
];
export const isManagedPreference = (id: string): boolean => MANAGED_PREFERENCE_PREFIXES.some(p => id.startsWith(p));
