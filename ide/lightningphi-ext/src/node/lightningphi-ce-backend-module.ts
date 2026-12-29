import { ModuleBinder } from '../common/optional-module';
import { PdsServiceImpl } from './pds-service';
import { PDS_SERVICE_PATH, PdsService } from '../common/pds-protocol';
import { ConnectionHandler, RpcConnectionHandler } from '@theia/core/lib/common/messaging';
import { bindContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { PdsBackendExtension } from './pds-extension';

/**
 * 公开版（CE）后端绑定：基础装配模块无条件装配本文件；商业绑定（lightningphi-pro-backend-module.ts）可缺省。
 * 往公开版加后端服务：在这里 bind，并同时 bind 对应的 ConnectionHandler。本文件不得 import 商业侧文件。
 */
export const bindCeBackend: ModuleBinder = (bind) => {
    bindContributionProvider(bind, PdsBackendExtension);
    bind(PdsService).to(PdsServiceImpl).inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(PDS_SERVICE_PATH, () => ctx.container.get<PdsService>(PdsService))
    ).inSingletonScope();
};
