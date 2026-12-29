/**
 * accel-dse 仓库（mlir-accel-dse-v2）第 5 层 RTL 仿真的只读视图。
 *
 * 这里的目录知识（test/RTL、scripts/RTL）是 DSE 仓库自己的布局，暂时写在 IDE 里；
 * 以后由工具链提供解析好的工程信息时，只需要替换 node/dse-service.ts。
 */
export const DSE_SERVICE_PATH = '/services/lightningflow/dse';
export const DseService = Symbol('DseService');

export type Cell = string | number | boolean;

export interface CaseRow {
    cells: Cell[];
    /** 所在行号（1 起） */
    line: number;
    /** 行尾注释 */
    note: string;
    /** 这一行上方的注释（用例说明） */
    context: string;
}

export interface CaseTable {
    /** 变量名：CASES / MUL_CASES / VEC_CASES … */
    name: string;
    line: number;
    /** 取自表内第一行注释；不够时补 #n */
    columns: string[];
    rows: CaseRow[];
}

/** 一个 test/RTL/cross_check_*.py 脚本 */
export interface TestSuite {
    /** 绝对路径 */
    file: string;
    /** docstring 第一行 */
    title: string;
    arches: string[];
    /** 脚本里引用的 testbench 文件名 */
    testbenches: string[];
    tables: CaseTable[];
}

export interface Testbench {
    /** 绝对路径 */
    file: string;
    /** module 名，即 verilator --top-module */
    top: string;
    /** 文件开头的注释第一行 */
    description: string;
    /** `include 的文件：按用例生成在工作目录里 */
    includes: string[];
}

export interface FlowScript {
    /** 绝对路径 */
    file: string;
    /** 英文角色名，界面显示用 */
    role: string;
    /** 脚本开头的注释 / docstring 第一行 */
    description: string;
}

export interface DseSimInfo {
    root: string;
    flow: FlowScript[];
    testbenches: Testbench[];
    suites: TestSuite[];
    /** 解析失败等问题；不影响其余部分 */
    errors: string[];
}

export interface DseService {
    /** 在工作区根目录里找带 test/RTL 的 DSE 仓库；没有时返回 undefined */
    load(roots: string[]): Promise<DseSimInfo | undefined>;
}
