import { inject, injectable } from '@theia/core/shared/inversify';
import { ToolProvider, ToolRequest } from '@theia/ai-core';
import { ToolchainService } from '../common/toolchain-protocol';
import { DETECT_TOOLCHAIN_FUNCTION_ID } from '../common/lightningphi-prompts';

@injectable()
export class DetectToolchainTool implements ToolProvider {

    @inject(ToolchainService)
    protected readonly toolchain!: ToolchainService;

    getTool(): ToolRequest {
        return {
            id: DETECT_TOOLCHAIN_FUNCTION_ID,
            name: DETECT_TOOLCHAIN_FUNCTION_ID,
            providerName: 'lightningphi',
            description: 'Detect which EDA / MLIR / CIRCT tools (verilator, iverilog, yosys, OpenSTA, circt-opt, mlir-opt, docker) '
                + 'are installed on the IDE server, with their version strings.',
            parameters: { type: 'object', properties: {}, required: [] },
            handler: async () => JSON.stringify(await this.toolchain.detect()),
        };
    }
}
