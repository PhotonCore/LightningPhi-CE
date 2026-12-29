/**
 * 工艺选择的后端服务（设计稿 pdk-selection-and-siepic.md §2、§3）：
 *  - listPdks：能力表（内置 + 管理员给的保密 PDK 摘要），installed 按 PDK 根里有无目录改写（只 stat，不读 PDK 内容）；
 *  - commitProcess：需求表“确认”动作的后端一半。读工作区里的需求文件取出已提议的行，原子改 chips.json。模型没有这个入口。
 */
import { PdkCapability } from './pdk-capabilities';

export const PROCESS_SERVICE_PATH = '/services/lightningflow/process';
export const ProcessService = Symbol('ProcessService');

/** 管理员放保密 PDK 能力摘要的目录（相对 PDK 根）；只读这个目录里的 *.json，不读任何 PDK 目录 */
export const CAPABILITIES_DIR = 'capabilities';

export interface ProcessCommitRequest {
    /** 工作区根（后端路径） */
    root: string;
    /** 需求文件名（去掉 .req.json） */
    slug: string;
    chip: string;
    /** 确认人（git 署名等）；空则记 "user" */
    by?: string;
    /** 前端设置项 lightningflow.pdk.root；空 = 取 PDK_ROOT 环境变量 */
    pdkRoot?: string;
}

export type ProcessCommitResult = { ok: true; at: string; by: string; rev: number } | { ok: false; error: string };

/** 用户在界面里给一颗芯片选 PDK（selectProcess 的输入）；芯片在 chips.json 里没有就按 kind 新建 */
export interface ProcessSelectRequest {
    root: string;
    chip: string;
    kind: 'digital' | 'analog' | 'pic';
    pdk: string;
    variant?: string | null;
    by?: string;
    pdkRoot?: string;
    /** 光子芯片本次链路需要的器件（缺省：调制器与探测器），用来判定混合结构 */
    required?: string[];
    /** 用户已确认混合结构（警告框里点了“仍然使用”）；没有它而会产生混合 = 不写，返回 needsConfirm */
    confirmHybrid?: boolean;
}

/** changed:false = 与当前相同，文件没动。changed:true 时 digest 与 previousDigest 不同 = 依赖该工艺的既有结论过期（重算后更新） */
export type ProcessSelectResult =
    | { ok: true; changed: false }
    | { ok: true; needsConfirm: true; theoryDevices: string[]; pdk: string }
    | { ok: true; changed: true; at: string; by: string; digest: string; previousDigest?: string }
    | { ok: false; error: string };

/** 录入 / 修改一条保密 PDK 的能力摘要（只写 <PDK 根>/capabilities/<id>.json；摘要经白名单清洗，PDK 内容与模型卡进不来） */
export interface ConfidentialSaveRequest {
    pdkRoot?: string;
    /** 表单内容（PDK 能力表条目的字段）；后端清洗后才写 */
    summary: unknown;
}

export type ConfidentialSaveResult = { ok: true; id: string } | { ok: false; error: string };

export interface ProcessService {
    listPdks(pdkRoot?: string): Promise<PdkCapability[]>;
    commitProcess(req: ProcessCommitRequest): Promise<ProcessCommitResult>;
    /** 界面选择入口：与 Agent 提议并存，同样只经这个确定性动作写 chips.json */
    selectProcess(req: ProcessSelectRequest): Promise<ProcessSelectResult>;
    /** 保密 PDK 摘要录入（管理员界面）：id 不得与内置 PDK 重名；不碰 PDK 目录 */
    saveConfidential(req: ConfidentialSaveRequest): Promise<ConfidentialSaveResult>;
    /** 删除一条保密摘要（只删 capabilities/<id>.json，不动 PDK 目录） */
    removeConfidential(id: string, pdkRoot?: string): Promise<ConfidentialSaveResult>;
}
