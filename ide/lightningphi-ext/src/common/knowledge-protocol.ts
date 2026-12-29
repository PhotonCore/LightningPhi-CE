/**
 * LightningAgent™ 的内置知识库（ P4）：把工作区里的文件夹（缺省 DSE 仓库的 docs/、workloads/ 下的 README）
 * 按 Markdown 标题切成段落，用 BM25 关键词检索，通过 search_knowledge 工具给 agent 用。不做向量库：真正的向量库经 MCP 接入。
 */
/** 设置项：LightningAgent™ 的知识源 */
export const KNOWLEDGE_PREF = 'lightningflow.agent.knowledge';

export interface KnowledgeSource {
    name: string;
    /** folder：工作区里的文件夹（内置关键词检索）；mcp：由某个 MCP 服务提供的向量库 */
    type: 'folder' | 'mcp';
    /** folder：相对工作区根的路径 */
    path?: string;
    /** mcp：服务名、检索工具名、查询参数名（缺省 query）、其余固定参数 */
    server?: string;
    tool?: string;
    queryArg?: string;
    args?: Record<string, unknown>;
    extensions?: string[];
    description?: string;
}

export const KNOWLEDGE_SERVICE_PATH = '/services/lightningflow/knowledge';
export const KnowledgeService = Symbol('KnowledgeService');

/** 一个文件夹知识源（设置项 lightningflow.agent.knowledge 里 type 为 folder 的项） */
export interface FolderSource {
    name: string;
    /** 相对工作区根 */
    path: string;
    /** 缺省 [".md"] */
    extensions?: string[];
}

export interface FolderIndexStatus {
    name: string;
    docs: number;
    chunks: number;
    /** ISO 时间 */
    indexedAt?: string;
    error?: string;
}

export interface KnowledgeHit {
    source: string;
    /** 相对工作区根 */
    file: string;
    /** 段落所在的标题路径（# A > ## B） */
    heading: string;
    /** 段落起始行（从 1 开始） */
    line: number;
    score: number;
    /** 段落正文（截断） */
    text: string;
}

export interface KnowledgeService {
    /** 建立 / 刷新索引（文件没变的不重读），返回各源的文档数和段落数 */
    index(root: string, sources: FolderSource[]): Promise<FolderIndexStatus[]>;
    /** BM25 检索；source 给了就只查这一个源 */
    search(root: string, sources: FolderSource[], query: string, limit?: number, source?: string): Promise<KnowledgeHit[]>;
}
