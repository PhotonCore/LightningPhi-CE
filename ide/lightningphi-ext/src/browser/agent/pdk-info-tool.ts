import { inject, injectable } from '@theia/core/shared/inversify';
import { PDK_INFO_DEFINITION, PDK_INFO_PROMPT, buildPdkInfo } from '../../common/pdk-info';
import { ChipContextModel } from '../pane/chip-context';
import { designTool } from './design-tools';
import { AgentToolGroup, AgentToolLoad } from './agent-tool-group';
import { RequirementsModel } from './requirements-model';

/** pdk_info 这一组（CE 与 Pro 共用，基础侧）：只读；每次调用现取能力表与 chips.json 的选择 */
@injectable()
export class PdkInfoToolGroup implements AgentToolGroup {
    readonly id = 'pdk_info';
    readonly order = 4;
    readonly toolOrder = 65;

    @inject(RequirementsModel)
    protected readonly model!: RequirementsModel;

    @inject(ChipContextModel)
    protected readonly chipContext!: ChipContextModel;

    async tools(): Promise<AgentToolLoad> {
        return {
            tools: [designTool(PDK_INFO_DEFINITION, async () => {
                const caps = await this.model.listPdks();
                await this.chipContext.refresh();
                const report = this.chipContext.report;
                return JSON.stringify(buildPdkInfo(caps, report?.chips ?? [], report?.error));
            })],
        };
    }

    promptSection(): string {
        return PDK_INFO_PROMPT;
    }

    unavailableNote(): string {
        return '';
    }
}

