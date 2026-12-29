import { injectable } from '@theia/core/shared/inversify';
import { AbstractStreamParsingChatAgent } from '@theia/ai-chat/lib/common';
import { LanguageModelRequirement } from '@theia/ai-core';
import { DETECT_TOOLCHAIN_FUNCTION_ID, lightningphiSystemPrompt } from '../common/lightningphi-prompts';

@injectable()
export class LightningPhiAgent extends AbstractStreamParsingChatAgent {
    id = 'LightningFlow';
    name = 'LightningPhi';
    description = 'LightningPhi EPDA design assistant: answers questions about the DSE / MLIR / CIRCT flow and can probe the toolchain on the server.';
    iconClass = 'codicon codicon-circuit-board';
    languageModelRequirements: LanguageModelRequirement[] = [{ purpose: 'chat', identifier: 'default/universal' }];
    protected defaultLanguageModelPurpose = 'chat';
    prompts = [lightningphiSystemPrompt];
    protected systemPromptId = lightningphiSystemPrompt.id;
    functions = [DETECT_TOOLCHAIN_FUNCTION_ID];
}
