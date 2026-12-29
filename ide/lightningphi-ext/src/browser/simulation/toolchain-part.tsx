import * as React from 'react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { Message } from '@theia/core/lib/browser';
import { nls } from '@theia/core/lib/common/nls';
import { ToolInfo } from '../../common/toolchain-protocol';
import { MainAreaScopeService } from '../main-area-scope';
import { ListRow, Pane } from '../pane/pane';
import { ToolchainModel } from './toolchain-model';

export const SIM_TOOLCHAIN_ID = 'lightningflow:simulation-toolchain';

/**
 * Simulation 视图的 Toolchain 分节：光子工具链（gdsfactory / sax / femwell …）是否可用。
 * 缺省折起，第一次展开才探测（要起容器）；标题栏的刷新按钮重测。
 */
@injectable()
export class SimToolchainWidget extends ReactWidget {

    @inject(ToolchainModel)
    protected readonly model!: ToolchainModel;

    @inject(MainAreaScopeService)
    protected readonly scope!: MainAreaScopeService;

    @postConstruct()
    protected init(): void {
        this.id = SIM_TOOLCHAIN_ID;
        this.title.label = nls.localize('lightningflow/simulation/toolchain', 'Toolchain');
        this.title.caption = nls.localize('lightningflow/simulation/toolchainCaption', 'Photonics toolchain health (scripts/photonics-tools.sh health)');
        this.addClass('lf-simulation');
        this.toDispose.push(this.model.onDidChange(() => this.update()));
        this.update();
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        this.model.ensureProbed();
        this.scope.enter('simulation');
    }

    /** 标题栏的刷新按钮（pane-toolbar.ts） */
    refresh(): Promise<void> {
        return this.model.probe();
    }

    protected render(): React.ReactNode {
        const m = this.model;
        return <Pane>
            {m.state === 'probing' && <ListRow icon='codicon-loading codicon-modifier-spin' label={nls.localize('lightningflow/simulation/toolchainProbing', 'Checking the toolchain…')} />}
            {m.state === 'managed' && <div className='lf-pane-hint lf-toolchain-managed'>
                {nls.localize('lightningflow/simulation/toolchainManaged', 'Tools are provided by the platform; the toolchain check is not available here.')}
            </div>}
            {m.state !== 'probing' && m.state !== 'idle' && m.state !== 'managed' && <>
                {m.required.map(t => this.renderTool(t, false))}
                {m.optional.map(t => this.renderTool(t, true))}
                {this.renderEnv()}
            </>}
        </Pane>;
    }

    protected renderTool(t: ToolInfo, optional: boolean): React.ReactNode {
        const icon = t.found ? 'codicon-pass-filled' : optional ? 'codicon-circle-large-outline' : 'codicon-error';
        const meta = t.found ? t.version : optional ? nls.localize('lightningflow/simulation/toolchainNotInstalled', 'not installed') : nls.localize('lightningflow/simulation/toolchainFailed', 'failed');
        return <ListRow key={t.name} icon={icon} label={t.name} meta={meta} title={t.version || undefined}
            detail={optional ? nls.localize('lightningflow/simulation/toolchainOptional', 'optional') : t.found ? undefined : t.version} />;
    }

    protected renderEnv(): React.ReactNode {
        const h = this.model.health;
        if (!h) {
            return undefined;
        }
        const env = h.env && [h.env.mode, h.env.image, h.env.python && `python ${h.env.python}`].filter(Boolean).join(' · ');
        return <div className='lf-pane-hint lf-toolchain-env'>
            {nls.localize('lightningflow/simulation/toolchainEnvSource', 'From scripts/photonics-tools.sh health')}{env ? `: ${env}` : ''}{h.error ? ` — ${h.error}` : ''}
        </div>;
    }
}
