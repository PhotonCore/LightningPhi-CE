import { injectable } from '@theia/core/shared/inversify';
import { PreferenceConfigurations } from '@theia/core/lib/common/preferences/preference-configurations';

/** 工作区里的 IDE 配置目录（settings.json、tasks.json 等）。Theia 缺省是 `.theia` */
export const IDE_CONFIG_FOLDER = '.ide';

/** 工作区配置目录用 `.ide` 代替 `.theia`；`.vscode` 照样读（很多仓库自带）。前后端都要换掉 */
@injectable()
export class IdePreferenceConfigurations extends PreferenceConfigurations {
    override getPaths(): string[] {
        return [IDE_CONFIG_FOLDER, '.vscode'];
    }
}
