import { isLayoutPath } from './layout-protocol';
import { sourceKind } from './schematic-protocol';
import { WAVEFORM_EXTENSIONS } from './waveform-protocol';
import { IDE_DIR } from './workspace-sessions';

/**
 * 工作区文件索引：各视图要的文件（RTL、SPICE、Xschem、版图……）由后端一次遍历归类，
 * 缓存到 <工作区>/.ide/file-index.json；文件变化时增量更新，刷新按钮全量重扫。视图按类型查询，不再各自遍历。
 */
export const WORKSPACE_INDEX_SERVICE_PATH = '/services/lightningflow/workspace-index';
export const WorkspaceIndexService = Symbol('WorkspaceIndexService');

/** 索引文件（不进 git） */
export const INDEX_FILE = `${IDE_DIR}/file-index.json`;

export type IndexKind = 'rtl' | 'spice' | 'xschem' | 'layout' | 'waveform';

export function indexKind(file: string): IndexKind | undefined {
    const lower = file.toLowerCase();
    return sourceKind(file) ?? (isLayoutPath(file) ? 'layout' : WAVEFORM_EXTENSIONS.some(x => lower.endsWith(x)) ? 'waveform' : undefined);
}

export interface IndexedFile {
    /** 绝对路径 */
    file: string;
    kind: IndexKind;
    size: number;
    /** 修改时间（毫秒） */
    mtime: number;
}

export interface IndexStatus {
    root: string;
    /** 上次全量扫描完成的时间；只有从磁盘读来的旧索引时是它写入时的时间 */
    scannedAt?: string;
    /** 上次全量扫描撞上了时间或目录数上限：可能缺文件 */
    truncated: boolean;
    dirs: number;
    files: number;
    /** 正在全量扫描 */
    scanning: boolean;
    /** 当前内容来自 file-index.json，这次 IDE 启动后还没核对过 */
    fromDisk: boolean;
}

export interface WorkspaceIndexService {
    /** 这些工作区根下指定类型的文件；没有索引时先扫一遍，有旧索引时直接返回并在后台核对 */
    query(roots: string[], kinds: IndexKind[]): Promise<IndexedFile[]>;
    status(roots: string[]): Promise<IndexStatus[]>;
    /** 全量重扫（刷新按钮），扫完才返回 */
    rescan(roots: string[]): Promise<IndexStatus[]>;
    /** 文件监听报来的增删改路径：增量更新，返回索引是否有变化 */
    update(paths: string[]): Promise<boolean>;
    /** 定时核对：全量扫描，返回索引是否变了（文件监听漏掉的变化，比如 NFS、容器里生成的文件） */
    verify(roots: string[]): Promise<boolean>;
    /** 等后台核对（启动时读旧索引后的那次全量扫描）结束；返回这期间索引是否变过 */
    settled(roots: string[]): Promise<boolean>;
}

/**
 * `runs/` 下一次性沙箱运行目录的名字（node/analog-sandbox.ts 的 sandboxRunId：`sb-<类>-<8 位哈希>-<时间>`）。
 * 产物取走即删，跑的过程中（或早先版本删不掉时）看得见：版图列表、运行列表都不收。
 */
export const isSandboxTempRun = (name: string): boolean => /^sb-[A-Za-z0-9]{1,12}-[0-9a-f]{8}-[0-9a-z]+$/.test(name);
