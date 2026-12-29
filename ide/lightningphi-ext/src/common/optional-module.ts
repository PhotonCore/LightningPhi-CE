import { interfaces } from '@theia/core/shared/inversify';

/** 装配函数的形状（ContainerModule 回调的前四个参数）：ce / pro 两层的装配文件都导出这个形状的函数 */
export type ModuleBinder = (bind: interfaces.Bind, unbind: interfaces.Unbind, isBound: interfaces.IsBound, rebind: interfaces.Rebind) => void;
/** 商业侧装配函数（同 ModuleBinder，名字沿用） */
export type ProBinder = ModuleBinder;

/**
 * 判断 `e` 是不是“要找的这个模块（name）不存在”：只看首行，Node 的 “Require stack” 会列出调用方文件名，不能拿来判断缺的是谁。
 * 覆盖 Node（Cannot find module）、tsc / webpack 风格（Unable to resolve）、esbuild 打包后的 require 垫片（Dynamic require of）。
 */
export function isMissingModule(e: unknown, name: string): boolean {
    const msg = e instanceof Error ? e.message : String(e);
    const missing = (e as { code?: string }).code === 'MODULE_NOT_FOUND'
        || /Cannot find module|Could not resolve|Unable to resolve|Dynamic require of/i.test(msg);
    return missing && msg.split('\n')[0].includes(name);
}

/**
 * 可缺省加载的模块：商业侧装配文件（`*-pro-*`）在公开版导出树里不存在，装配模块按需挂接。
 * 只吞“要找的这个模块不存在”；文件在、但内部加载失败时照常抛出。
 *
 * 注意：esbuild 只对“直接写在 try 块里的 require("字面量")”放行无法解析的模块；
 * 经本函数的闭包 `() => require(...)` 调用在 esbuild 下是硬错误。所以装配模块不用本函数，
 * 而是在 try / catch 里直接 require，catch 里用 isMissingModule 判断（见两个 lightningphi-*-module.ts 与 dse-kinds.ts）。
 * 本函数只留给非打包场景（Node 直接加载、单测）。
 */
export function optionalModule<T>(name: string, load: () => T): T | undefined {
    try {
        return load();
    } catch (e) {
        if (isMissingModule(e, name)) {
            return undefined;
        }
        throw e;
    }
}
