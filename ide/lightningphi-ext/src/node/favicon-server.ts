import { injectable } from '@theia/core/shared/inversify';
import * as express from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { FAVICON_PATHS, FAVICON_SVG } from '../common/favicon';

/** 服务端 favicon：浏览器在页面脚本跑起来之前就会请求 /favicon.ico，没有会是一条 404（控制台 error）。内容是 common/favicon.ts 里的 SVG，没有二进制资源 */
@injectable()
export class FaviconServer implements BackendApplicationContribution {

    configure(app: express.Application): void {
        app.get(FAVICON_PATHS, (_req: express.Request, res: express.Response) => {
            res.set('Cache-Control', 'public, max-age=86400').type('image/svg+xml').send(FAVICON_SVG);
        });
    }
}
