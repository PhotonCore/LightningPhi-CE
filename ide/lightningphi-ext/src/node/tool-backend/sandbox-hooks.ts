import { toolsSockPath } from './mode';
import { ToolBackend } from './types';

/**
 * 沙箱绑定（sandbox-binding.ts）向基础代码暴露的几个入口。绑定文件只在带沙箱的安装里存在（公开版导出树不含），
 * 基础代码一律经这里取用，不直接 import tool-backend/sandbox-*：绑定缺省时 sandboxHooks() 返回 undefined。
 */
export interface SandboxHooks {
    /** 连 tools.sock 的工具后端 */
    createBackend(sock: string): ToolBackend;
    /** sandbox 模式的环节注册表（构建时带的快照） */
    registryText(): string;
}

let loaded: { hooks?: SandboxHooks } | undefined;

/** 沙箱绑定在本安装里有就返回它的入口，没有返回 undefined（只吞“绑定文件不存在”，文件在而加载失败照常抛出）。 */
export function sandboxHooks(): SandboxHooks | undefined {
    if (!loaded) {
        let hooks: SandboxHooks | undefined;
        try {
            hooks = (require('./sandbox-binding') as { sandboxHooks: SandboxHooks }).sandboxHooks;
        } catch (e) {
            const first = (e instanceof Error ? e.message : String(e)).split('\n')[0];
            const missing = (e as { code?: string }).code === 'MODULE_NOT_FOUND' || /Cannot find module|Could not resolve|Unable to resolve/i.test(first);
            if (!missing || !first.includes('sandbox-binding')) {
                throw e;
            }
        }
        loaded = { hooks };
    }
    return loaded.hooks;
}

export const SANDBOX_UNSUPPORTED = 'LF_ISOLATION=sandbox is not available in this edition: it has no sandbox, gateway or tool service. Only LF_ISOLATION=local (the default) is supported.';

export function requireSandboxHooks(): SandboxHooks {
    const hooks = sandboxHooks();
    if (!hooks) {
        throw new Error(SANDBOX_UNSUPPORTED);
    }
    return hooks;
}

/** sandbox 模式下连平台工具服务的后端（没有给 LocalToolBackend 以外的调用方一个 new SandboxToolBackend 的机会）；其它模式返回 undefined */
export function platformBackend(env: NodeJS.ProcessEnv = process.env): ToolBackend | undefined {
    return (env.LF_ISOLATION ?? 'local').trim().toLowerCase() === 'local' ? undefined : requireSandboxHooks().createBackend(toolsSockPath(env));
}

/** 单测用：模拟没有沙箱绑定的安装（传 undefined 表示缺省）；传 'auto' 恢复按文件是否存在加载 */
export function setSandboxHooksForTest(hooks: SandboxHooks | undefined | 'auto'): void {
    loaded = hooks === 'auto' ? undefined : { hooks };
}
