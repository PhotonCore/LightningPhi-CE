import * as fs from 'fs';
import * as path from 'path';
import { injectable } from '@theia/core/shared/inversify';
import { LocalizationContribution, LocalizationRegistry } from '@theia/core/lib/node/i18n/localization-contribution';

/**
 * 翻译文件目录：lightningphi-ext/i18n/<范围>.<语言>.json，键是 nls.localize 的 lightningflow/... 键。
 * 后端是 webpack 打包的，__dirname 不可靠；和其他服务一样按工作目录（browser-app）找
 */
const I18N_DIR = process.env.LF_I18N_DIR ?? path.resolve(process.cwd(), '..', 'lightningphi-ext', 'i18n');

/**
 * 界面中文化：把 i18n/ 下的 *.zh-cn.json 注册成 zh-cn 的翻译（和 Theia 自带的 zh-cn 合并）。
 * 按范围分文件，便于各视图各自维护。
 */
@injectable()
export class LightningPhiLocalizationContribution implements LocalizationContribution {
    async registerLocalizations(registry: LocalizationRegistry): Promise<void> {
        for (const file of fs.existsSync(I18N_DIR) ? fs.readdirSync(I18N_DIR) : []) {
            const m = /^[\w-]+\.([\w-]+)\.json$/.exec(file);
            if (m) {
                registry.registerLocalizationFromFile(path.join(I18N_DIR, file), m[1]);
            }
        }
    }
}
