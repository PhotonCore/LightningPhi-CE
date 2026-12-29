import { injectable } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { FAVICON_SVG, LOGO_PATH, LOGO_VIEWBOX } from '../common/favicon';

export { LOGO_PATH, LOGO_VIEWBOX };

/** Theia 生成的 index.html 不带 favicon，启动时注入（服务端另在 /favicon.ico 给同一个图形） */
@injectable()
export class BrandingContribution implements FrontendApplicationContribution {

    initialize(): void {
        const link = document.createElement('link');
        link.rel = 'icon';
        link.type = 'image/svg+xml';
        link.href = `data:image/svg+xml,${encodeURIComponent(FAVICON_SVG)}`;
        document.head.appendChild(link);
    }
}
