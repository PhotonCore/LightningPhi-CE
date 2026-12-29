import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter } from '@theia/core/lib/common/event';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { PhotonicsHealth, ToolInfo, ToolchainService } from '../../common/toolchain-protocol';
import { backendFsPath } from '../backend-fs-path';
import { healthView } from './toolchain-health';

export type ToolchainState = 'idle' | 'probing' | 'ready' | 'failed' | 'managed';

/**
 * 光子工具链健康（Simulation 视图的 Toolchain 分节）：调工作区的 scripts/photonics-tools.sh health，
 * 没有脚本时退回在光子 Python 环境里逐包探测。探测要起容器（十几秒），只在分节展开或点刷新时才跑，同时只跑一次。
 */
@injectable()
export class ToolchainModel {

    @inject(ToolchainService)
    protected readonly toolchain!: ToolchainService;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange = this.onDidChangeEmitter.event;

    state: ToolchainState = 'idle';
    required: ToolInfo[] = [];
    optional: ToolInfo[] = [];
    /** photonics-tools.sh health 的原始结果；没有脚本、退回逐包探测时为 undefined */
    health: PhotonicsHealth | undefined;
    protected probing: Promise<void> | undefined;

    /** 还没探测过才探测 */
    ensureProbed(): Promise<void> {
        return this.state === 'idle' ? this.probe() : this.probing ?? Promise.resolve();
    }

    probe(): Promise<void> {
        if (!this.probing) {
            this.state = 'probing';
            this.required = [];
            this.optional = [];
            this.health = undefined;
            this.onDidChangeEmitter.fire();
            this.probing = this.run().finally(() => {
                this.probing = undefined;
                this.onDidChangeEmitter.fire();
            });
        }
        return this.probing;
    }

    protected async run(): Promise<void> {
        try {
            const root = (await this.workspace.roots)[0];
            const health = await this.toolchain.photonicsHealth(root ? backendFsPath(root.resource) : undefined);
            if (health.managed) {
                this.state = 'managed';
            } else if (health.available) {
                const v = healthView(health);
                this.required = v.required;
                this.optional = v.optional;
                this.health = health;
                this.state = v.ok ? 'ready' : 'failed';
            } else if (health.missing) {
                this.required = await this.toolchain.detectPhotonics();
                this.state = this.required.every(t => t.found) ? 'ready' : 'failed';
            } else {
                this.health = health;
                this.state = 'failed';
            }
        } catch (e) {
            this.health = { available: false, ok: false, tools: [], error: e instanceof Error ? e.message : String(e) };
            this.state = 'failed';
        }
    }
}
