export const TOOLCHAIN_SERVICE_PATH = '/services/lightningflow/toolchain';
export const ToolchainService = Symbol('ToolchainService');

export interface ToolInfo {
    /** 工具在工作台里显示的名字 */
    name: string;
    /** 用途分组：sim / synth / compiler / infra / photonics */
    group: 'sim' | 'synth' | 'compiler' | 'infra' | 'photonics';
    found: boolean;
    /** `--version` 输出的第一行；找不到时为报错信息 */
    version: string;
}

/** scripts/photonics-tools.sh health 的单个工具（mlir-accel-dse-v2 ，JSON schema 1） */
export interface PhotonicsHealthTool {
    name: string;
    /** 缺失时为 null */
    version: string | null;
    ok: boolean;
    /** 必需工具（gdsfactory femwell sax simphony piel）；可选工具缺失不影响总 ok */
    required: boolean;
    error: string | null;
}

export interface PhotonicsHealth {
    /** 脚本跑完并给出了 schema 1 的 JSON；false 时 error 说明原因（脚本不存在、超时、输出不是 JSON、schema 不认识） */
    available: boolean;
    /** available=false 的原因是找不到脚本（调用方可退回 detectPhotonics） */
    missing?: boolean;
    /** 沙箱模式：IDE 里没有平台脚本，工具由平台提供，界面不做检测 */
    managed?: boolean;
    /** 脚本报告的总状态：所有必需工具 ok；available=false 时恒为 false */
    ok: boolean;
    env?: { mode: string; image: string; python: string };
    tools: PhotonicsHealthTool[];
    error?: string;
}

export interface ToolchainService {
    detect(): Promise<ToolInfo[]>;
    /**
     * 探测光子工具链（gdsfactory / sax / simphony / femwell / piel）在 IDE 的光子 Python 环境里是否可用。
     * 单项失败只体现在该项的 found=false 上，不会抛出。
     */
    detectPhotonics(): Promise<ToolInfo[]>;
    /**
     * 调用工作区里的 scripts/photonics-tools.sh health（环境变量 LF_PHOTONICS_TOOLS 可指向别处的脚本），
     * 解析它 stdout 的 JSON。脚本的退出码不作判断（环境没建好时退出码非零但 JSON 有效）；任何失败只体现在返回值里，不会抛出。
     * @param workspaceRoot 工作区根目录（绝对路径）
     */
    photonicsHealth(workspaceRoot: string | undefined): Promise<PhotonicsHealth>;
}
