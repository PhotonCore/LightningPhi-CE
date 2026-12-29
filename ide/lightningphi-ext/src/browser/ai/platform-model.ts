import { nls } from '@theia/core';
import { injectable } from '@theia/core/shared/inversify';
import { AgentsConfigurationCategory } from '@theia/ai-ide/lib/browser/ai-configuration/categories/agents-configuration-category';
import { GeneralConfigurationCategory } from '@theia/ai-ide/lib/browser/ai-configuration/categories/general-configuration-category';
import { AiSettingsRowService } from '@theia/ai-core-ui/lib/browser/ai-configuration/components/ai-settings-row-service';
import { PreferenceTreeGenerator } from '@theia/preferences/lib/browser/util/preference-tree-generator';
import { CompositeTreeNode } from '@theia/core/lib/browser';
import { isManagedPreference } from '../../common/platform-model';
import { isManaged, platformModel } from './platform-model-info';
import { preferenceSegmentLabel } from '../preference-titles';

/** AI Configuration 视图也能填 provider 的 API key（它不看 hidden），同样要滤掉 */
@injectable()
export class LfAiSettingsRowService extends AiSettingsRowService {

    override isDisplayable(preferenceId: string): boolean {
        return !(isManaged() && isManagedPreference(preferenceId)) && super.isDisplayable(preferenceId);
    }

    /** AI Configuration 视图的条目标题同样从设置 id 拼出来，用设置页的词条 */
    protected override humanizeSegment(segment: string): string {
        return preferenceSegmentLabel(segment, super.humanizeSegment(segment));
    }
}

/** 「概述」页里没有专门分类的设置按 id 段分组，分组标题也用设置页的词条 */
@injectable()
export class LfGeneralConfigurationCategory extends GeneralConfigurationCategory {

    protected override segmentLabel(segment: string): string {
        return preferenceSegmentLabel(segment, super.segmentLabel(segment));
    }
}

/** 上游用 localizeByDefault('Agents')，语言包里没有这一条，分类名一直是英文 */
@injectable()
export class LfAgentsConfigurationCategory extends AgentsConfigurationCategory {

    override readonly label = preferenceSegmentLabel('agents', nls.localizeByDefault('Agents'));

    override get overviewListTitle(): string {
        return this.label;
    }
}

/** sandbox 模式下设置界面不列模型端点 / API key / 模型别名 */
@injectable()
export class LfPreferenceTreeGenerator extends PreferenceTreeGenerator {

    protected managed = false;

    protected override async doInit(): Promise<void> {
        await super.doInit();
        if ((await platformModel()).managed) {
            this.managed = true;
            this.handleChangedSchema();
        }
    }

    override generateTree(): CompositeTreeNode {
        if (this.managed) {
            for (const [id, property] of this.schemaProvider.getSchemaProperties()) {
                if (isManagedPreference(id)) {
                    property.hidden = true;
                }
            }
        }
        return super.generateTree();
    }
}
