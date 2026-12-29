/**
 * 层次框图：后端用 slang 读 RTL，转换成结构图交给前端布局和渲染。
 * 模拟电路（ P3）：SPICE 网表按子电路层级转成同一种结构图（不画晶体管）；Xschem 原理图（.sch）由 xschem 导出 SVG 显示。
 */
export const SCHEMATIC_SERVICE_PATH = '/services/lightningflow/schematic';
export const SchematicService = Symbol('SchematicService');
/** elkjs 的 Web Worker 脚本，由 IDE 后端同源托管 */
export const ELK_WORKER_URL = '/lightningflow/elk/elk-worker.min.js';

/** 能画框图的源文件：Verilog / SystemVerilog，以及 EDA 通用的文件列表 .f */
export const RTL_EXTENSIONS = ['.sv', '.v', '.f'];

export function isRtlPath(path: string): boolean {
    const lower = path.toLowerCase();
    return RTL_EXTENSIONS.some(ext => lower.endsWith(ext));
}

/** SPICE 网表：按 .subckt 层级画框图 */
export const SPICE_NETLIST_EXTENSIONS = ['.spice', '.sp', '.cir', '.cdl'];
/** Xschem 原理图 */
export const XSCHEM_EXTENSIONS = ['.sch'];

export type SourceKind = 'rtl' | 'spice' | 'xschem';

export function sourceKind(path: string): SourceKind | undefined {
    const lower = path.toLowerCase();
    return RTL_EXTENSIONS.some(ext => lower.endsWith(ext)) ? 'rtl'
        : SPICE_NETLIST_EXTENSIONS.some(ext => lower.endsWith(ext)) ? 'spice'
            : XSCHEM_EXTENSIONS.some(ext => lower.endsWith(ext)) ? 'xschem' : undefined;
}

/** SPICE 里的电源 / 地网络（框图可以隐藏它们的连线，和 RTL 隐藏时钟 / 复位一样） */
const SUPPLY_NET = /^(0|gnd!?|agnd|dgnd|vss.*|vdd.*|vcc.*|vee.*|avdd.*|avss.*|dvdd.*|dvss.*|vpwr|vgnd|vpb|vnb|sub|vsub|bulk)$/i;

export function isSupplyNet(name: string): boolean {
    return SUPPLY_NET.test(name);
}

export type SupplyKind = 'power' | 'ground';

const GROUND_NET = /^(0|gnd!?|agnd|dgnd|vss.*|avss.*|dvss.*|vee.*|vgnd|vnb|sub|vsub|bulk)$/i;

/** 电源网络画在器件上方、地网络画在下方；不是电源 / 地的网络返回 undefined */
export function supplyKind(name: string): SupplyKind | undefined {
    return !isSupplyNet(name) ? undefined : GROUND_NET.test(name) ? 'ground' : 'power';
}

/** 叶子电路里最多把这么多个器件画成符号 / 块；再多只显示数量（大块平铺网表的布局会很慢） */
export const MAX_DEVICE_BLOCKS = 200;

/** 器件符号：SPICE 器件（含引用 PDK 器件子电路的 X 实例）按类型映射到的电路符号 */
export type SchSymbol = 'nmos' | 'pmos' | 'npn' | 'pnp' | 'res' | 'cap' | 'ind' | 'diode' | 'vsource' | 'isource';

/** 叶子电路里一个器件：实例名、符号、各引脚连的网络（引脚名同器件伪模块的端口名）和标注 */
export interface SchAnalogDevice {
    inst: string;
    symbol: SchSymbol;
    /** 引脚名 → 网络名 */
    pins: { [pin: string]: string };
    /** 符号旁的第二行标注：模型名，或无源器件 / 源的值 */
    detail?: string;
    /** 器件行上的值和参数原文（悬停提示用） */
    params?: string;
}

/**
 * 识别出的电路结构，画成对称的整体：
 * diffpair：两个同型管源极（发射极）共点、栅极不同、漏极不同；tail 是源极共点处的尾电流管。
 * mirror：ref 是栅漏相连的参考管，members（含 ref，ref 在前）是栅、源同网络的同型管。
 */
export interface SchGroup {
    kind: 'diffpair' | 'mirror';
    members: string[];
    tail?: string;
}

/** 按模拟电路方式排版所需的信息（叶子电路的全部器件；混合层级的电路里与子电路实例并列的裸器件） */
export interface SchAnalog {
    devices: SchAnalogDevice[];
    groups: SchGroup[];
}

/**
 * 电路里的器件怎么画：
 * analog：叶子电路，全部器件有符号，按电源在上、地在下、信号从左到右排版；
 * mixed：非叶子电路，里面既有子电路实例又有裸器件：器件画成符号，和子电路块并列、连在同一张图上；
 *   映射不到符号的器件（unmapped：第一个的名字和类型）单独画成通用方块，不拖累别的器件；
 * blocks：回落成通用方块（unmapped：有器件没有符号）或一个都不画（too-many：叶子电路的器件数超过上限，只显示数量）。
 * 非叶子电路的裸器件数超过上限时是 mixed + reason 'too-many'：不设 analog，器件只计数（logicCells），count 是没画的裸器件数。
 */
export type SchDeviceLayout =
    | { mode: 'analog' }
    | { mode: 'mixed'; unmapped?: string }
    | { mode: 'mixed'; reason: 'too-many'; count: number }
    | { mode: 'blocks'; reason: 'unmapped'; detail: string }
    | { mode: 'blocks'; reason: 'too-many'; count: number };

/** Schematic 视图能打开的文件：RTL、SPICE 网表、Xschem 原理图 */
export function isSchematicPath(path: string): boolean {
    return sourceKind(path) !== undefined;
}

export interface RtlFile {
    /** 绝对路径 */
    file: string;
    size: number;
    kind: SourceKind;
}

/** 源码位置（原始文件的绝对路径；行、列从 1 开始） */
export interface SchSrc {
    file: string;
    line: number;
    col?: number;
}

export type SchDir = 'input' | 'output' | 'inout';

export interface SchPort {
    name: string;
    dir: SchDir;
    width: number;
}

export interface SchInstance {
    /** 实例名（含 generate 路径，如 `row[0].col[1].u_pe`） */
    name: string;
    /** 实例化的模块，是 SchDesign.modules 的键 */
    module: string;
    src?: SchSrc;
}

/** 连线的一端：inst 为空表示所在模块自己的端口 */
export interface SchEndpoint {
    inst?: string;
    port: string;
}

/** 合并后的连线：从驱动端到接收端，同一对端口之间的所有位合成一条 */
export interface SchEdge {
    from: SchEndpoint;
    to: SchEndpoint;
    /** 位数 */
    width: number;
    /** 中间经过了胶水逻辑（mux、寄存器、运算……），不是直连 */
    viaLogic: boolean;
    /** 直连时的线名（有的话） */
    net?: string;
}

export interface SchModule {
    /** slang 特化后的模块名（每个实例一份，如 `pe$top.row[0].col[0].u_pe`） */
    id: string;
    /** 源码里的模块名（`$` 之前） */
    name: string;
    ports: SchPort[];
    instances: SchInstance[];
    edges: SchEdge[];
    /** 模块内胶水逻辑单元的个数（不画出来，连线穿过它们）；SPICE 里是器件（管子、电阻、电源……）的个数 */
    logicCells: number;
    /** 只有端口声明的模块（第三方 IP 的 stub、硬核宏单元） */
    blackbox: boolean;
    src?: SchSrc;
    /** SPICE 器件伪模块（id 以 (device) 开头）的电路符号；映射不到的没有 */
    symbol?: SchSymbol;
    /** SPICE 叶子电路里的器件排版（有器件时才有） */
    deviceLayout?: SchDeviceLayout;
    /** deviceLayout.mode 为 analog 或 mixed 时的（裸）器件连接和识别出的结构 */
    analog?: SchAnalog;
}

export interface SchDesign {
    /** rtl（缺省）：slang 读的 RTL；spice：SPICE 网表的子电路层级，端口方向是按名字猜的 */
    kind?: 'rtl' | 'spice';
    /** 顶层模块（没被别人实例化的），按名字排序 */
    tops: string[];
    modules: { [id: string]: SchModule };
}

export interface SchematicResult {
    design?: SchDesign;
    /** 失败时的原因 */
    error?: string;
    /** slang 前端日志（出错时的诊断在这里） */
    log: string;
    /** 实际参与 elaboration 的文件 */
    files: string[];
    /** 前端的版本行 */
    tool?: string;
    elapsedMs: number;
    /** 缺的模块在工作区里找到定义、自动加进来的文件 */
    resolved?: Array<{ module: string; file: string }>;
    /** 工作区里也找不到定义的模块 */
    unresolved?: string[];
}

export interface SchematicToolStatus {
    ok: boolean;
    /** 可执行文件路径 */
    path: string;
    version?: string;
    message?: string;
    /** 这个产品形态（沙箱模式）没有 RTL 前端：界面只提示“暂不支持”，不报错 */
    unsupported?: boolean;
}

/** Xschem 原理图里的一个实例（坐标是 SVG 的像素坐标） */
export interface XschemInstance {
    name: string;
    /** 符号（如 sg13g2_pr/sg13_lv_nmos.sym） */
    symbol: string;
    /** 符号的 type（nmos、subcircuit、label……） */
    type: string;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    /** 子电路的原理图（主机上存在时），双击钻进去 */
    sch?: string;
    /** 在导出网表里的行（从 1 开始） */
    netlistLine?: number;
}

export interface XschemView {
    file: string;
    /** 深色 / 浅色两套配色的 SVG（xschem 导出，背景是整张矩形） */
    svgDark?: string;
    svgLight?: string;
    width: number;
    height: number;
    instances: XschemInstance[];
    /** xschem 导出的 SPICE 网表 */
    netlist?: string;
    /** 用的 PDK 和 xschemrc */
    pdk?: string;
    rcfile?: string;
    error?: string;
    log: string;
    /** xschem 找不到的符号（日志里的 “Symbol not found: …”）：原理图上这些实例画成 MISSING SYMBOL */
    missingSymbols?: string[];
    elapsedMs: number;
}

export interface SchematicService {
    /** yowasp-yosys（带 slang 前端）是否可用 */
    toolStatus(): Promise<SchematicToolStatus>;
    /** 列出工作区里 Schematic 能打开的文件（.sv / .v / .f、SPICE 网表、.sch） */
    listSources(roots: string[]): Promise<RtlFile[]>;
    /** 在模拟工具容器里用 xschem 导出原理图的 SVG、实例位置和网表（pdkRoot 为空时后端取环境变量 PDK_ROOT） */
    xschem(file: string, searchRoots: string[], pdkRoot?: string): Promise<XschemView>;
    /**
     * 读一个 .sv / .v（单文件）或 .f（文件列表），保留层次 elaborate，返回结构图。
     * 缺模块（unknown module）时在 searchRoots 下找定义它的文件自动加进来重试。
     * SPICE 网表（.spice / .sp / .cir / .cdl）按子电路层级转成结构图，不需要 slang。
     */
    elaborate(file: string, top?: string, searchRoots?: string[]): Promise<SchematicResult>;
}
