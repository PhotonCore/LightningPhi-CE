import * as fs from 'fs';
import * as path from 'path';
import { injectable } from '@theia/core/shared/inversify';
import * as express from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { MANUAL_PATH, fillManualFragments } from '../common/manual';

/**
 * 托管用户手册：lightningphi-ext/manual/ 下的静态页面，挂在 /lightningflow/manual/。
 * 后端从 browser-app 目录启动，打包后的代码里没有可靠的 __dirname，所以按工作目录找（和翻译文件一样）；LF_MANUAL_DIR 可以指定别处。
 */
@injectable()
export class ManualServer implements BackendApplicationContribution {

    protected readonly dir = process.env.LF_MANUAL_DIR ?? path.resolve(process.cwd(), '..', 'lightningphi-ext', 'manual');

    /** 商业版的章节 / 段落（manual/pro/<名字>.html）；没有（公开版）返回 undefined */
    protected fragment(name: string): string | undefined {
        const file = path.join(this.dir, 'pro', `${name}.html`);
        return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
    }

    configure(app: express.Application): void {
        // 目录页按装配补进商业章节（manual/pro/ 下有才补；公开版没有这个目录）
        const index = (_req: express.Request, res: express.Response, next: express.NextFunction) => {
            try {
                const html = fs.readFileSync(path.join(this.dir, 'index.html'), 'utf8');
                res.type('html').send(fillManualFragments(html, name => this.fragment(name)));
            } catch {
                next();
            }
        };
        app.get([MANUAL_PATH, `${MANUAL_PATH}index.html`], index);
        // 其余页面（与目录页同一套规则）：正文里公开版 / 商业版说法不同的段落按装配取舍，见 common/manual.ts 的 lf-or
        app.get(`${MANUAL_PATH}:page([\\w-]+).html`, (req: express.Request, res: express.Response, next: express.NextFunction) => {
            try {
                const html = fs.readFileSync(path.join(this.dir, `${req.params.page}.html`), 'utf8');
                res.type('html').send(fillManualFragments(html, name => this.fragment(name)));
            } catch {
                next();
            }
        });
        // 简体中文手册页不在的安装里（公开版只带英文页），回到对应的英文页，不返回 404
        app.use(`${MANUAL_PATH}zh-cn/`, (req: express.Request, res: express.Response, next: express.NextFunction) => {
            const rel = path.posix.normalize(req.path === '/' ? '/index.html' : req.path);
            if (rel.startsWith('/..') || fs.existsSync(path.join(this.dir, 'zh-cn', rel))) {
                return next();
            }
            res.redirect(`${MANUAL_PATH}${rel.replace(/^\//, '')}`);
        });
        app.use(MANUAL_PATH, express.static(this.dir, { index: 'index.html', fallthrough: false }));
    }
}
