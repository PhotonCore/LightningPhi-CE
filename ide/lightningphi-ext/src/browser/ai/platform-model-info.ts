/** 只问后端、不带 Theia UI 依赖：node 单测里的 agent 代码也会引到它 */
import { PLATFORM_MODEL_PATH, PlatformModelInfo } from '../../common/platform-model';

let info: Promise<PlatformModelInfo> | undefined;

let managedNow = false;

/**
 * 后端有没有 PlatformModel 贡献（GET /lf/platform-model）：公开版后端没有它，请求会 404 并在控制台留一条错误。
 * 带它的装配（商业绑定）在装配时声明；没声明就不发请求，直接按非托管处理。
 */
let backendPresent = false;

export function declarePlatformModelBackend(): void {
    backendPresent = true;
}

/** 单测用：回到没声明、没缓存的初始状态 */
export function resetPlatformModelForTest(): void {
    backendPresent = false;
    info = undefined;
    managedNow = false;
}

export const isManaged = (): boolean => managedNow;

/** 问不到（旧后端、离线页面）按非托管处理：sandbox 里模型本来也只经后端转发器可达，问不到就没有模型 */
export function platformModel(): Promise<PlatformModelInfo> {
    if (!backendPresent) {
        return Promise.resolve({ managed: false as const });
    }
    info ??= fetch(PLATFORM_MODEL_PATH, { credentials: 'same-origin', cache: 'no-store' })
        .then(r => r.ok ? r.json() as Promise<PlatformModelInfo> : { managed: false as const })
        .catch(() => ({ managed: false as const }))
        .then(i => { managedNow = i.managed; return i; });
    return info;
}

/** 设计代理（Agent_EPDA）在 sandbox 模式下够不到（会话容器没有网络），全部入口隐藏 */
export const designAgentAvailable = (): Promise<boolean> => platformModel().then(i => !i.managed);
