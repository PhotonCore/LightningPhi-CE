import { injectable } from '@theia/core/shared/inversify';
import { HostedPluginServerImpl } from '@theia/plugin-ext/lib/hosted/node/plugin-service';
import { DeployedPlugin, PluginIdentifiers } from '@theia/plugin-ext/lib/common/plugin-protocol';

/**
 * 发给前端的插件元数据去掉语言包的翻译全文。
 *
 * Theia 后端读语言包翻译时，把整份翻译缓存在插件对象的 `contributes.localizations[].translations[].cachedContents` 上，
 * 之后 getDeployedPlugins 把同一个对象原样发给每个前端：中文语言包一项就有约 2 MB，每次连接 / 断线重连都传一遍。
 * 前端和插件宿主都不读这个字段（翻译由后端的 HostedPluginLocalizationService 处理），所以发之前复制一份、去掉它；
 * 后端自己的对象不动，缓存照常有效。
 */
@injectable()
export class LfHostedPluginServer extends HostedPluginServerImpl {

    override async getDeployedPlugins(ids: PluginIdentifiers.VersionedId[]): Promise<DeployedPlugin[]> {
        return (await super.getDeployedPlugins(ids)).map(withoutTranslationCache);
    }
}

function withoutTranslationCache(plugin: DeployedPlugin): DeployedPlugin {
    const localizations = plugin.contributes?.localizations;
    if (!localizations?.some(l => l.translations?.some(t => 'cachedContents' in t))) {
        return plugin;
    }
    return {
        ...plugin,
        contributes: {
            ...plugin.contributes,
            localizations: localizations.map(l => ({
                ...l,
                translations: l.translations.map(({ cachedContents, ...t }) => t),
            })),
        },
    };
}
