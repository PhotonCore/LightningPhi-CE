import { PdsDevice, PdsSolver, PdsTask, PicCell, PicSpec } from '../common/pds-protocol';

/**
 * LightningPDS 后端的扩展点：公开版只有参数化（gdsfactory）；别的设计方法由扩展补进求解器、缺省任务和器件结果。
 * 扩展经 bind(PdsBackendExtension).toService(...) 登记，PdsServiceImpl 用 ContributionProvider 读；一个扩展都没有时就是纯参数化。
 */
export const PdsBackendExtension = Symbol('PdsBackendExtension');
export interface PdsBackendExtension {
    /** 追加到求解器列表（gdsfactory 之后）的求解器；sandbox 模式下服务会统一标为不支持 */
    solvers?(ctx: { sandboxed: boolean }): PdsSolver[];
    /** spec 里的器件类型 → 缺省任务；返回 undefined = 不管，交给参数化 */
    proposeTask?(cell: PicCell, spec: PicSpec, specRel: string): PdsTask | undefined;
    /** load 之后改器件表（如按运行加载时用该运行解出的器件顶替）；runId 缺省 = 没按运行加载 */
    adjustDevices?(root: string, runId: string | undefined, devices: Map<string, PdsDevice>): Promise<void>;
}
