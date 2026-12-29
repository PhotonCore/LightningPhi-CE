import { PhotonicsHealth, ToolInfo } from '../../common/toolchain-protocol';

export interface HealthView {
    /** 脚本标记为必需的工具；失败时 version 为原因 */
    required: ToolInfo[];
    /** 脚本报告的其余工具（klayout / gmsh / meep …）；缺失不影响总状态 */
    optional: ToolInfo[];
    ok: boolean;
}

/** 把 photonics-tools.sh health 的结果转成界面用的 ToolInfo；不碰 vscode / theia，便于单测 */
export function healthView(health: PhotonicsHealth): HealthView {
    const info = (t: PhotonicsHealth['tools'][number]): ToolInfo =>
        ({ name: t.name, group: 'photonics', found: t.ok, version: t.ok ? t.version ?? '' : t.error ?? t.version ?? 'failed' });
    return {
        required: health.tools.filter(t => t.required).map(info),
        optional: health.tools.filter(t => !t.required).map(info),
        ok: health.available && health.ok && health.tools.filter(t => t.required).every(t => t.ok),
    };
}
