/** kweb（KLayout 网页版查看器）经 IDE 后端同源转发的入口 */
export const LAYOUT_BASE_PATH = '/lightningflow/layout';
export const LAYOUT_SERVICE_PATH = '/services/lightningflow/layout';
import { ChipContext } from './chip-process-view';

export const LayoutService = Symbol('LayoutService');

/** KLayout 能读、查看器列出的版图文件 */
export const LAYOUT_EXTENSIONS = ['.gds', '.gds2', '.gdsii', '.gds.gz', '.oas', '.oasis'];

export function isLayoutPath(path: string): boolean {
    const lower = path.toLowerCase();
    return LAYOUT_EXTENSIONS.some(ext => lower.endsWith(ext));
}

/** 版图旁边同名的 KLayout 图层属性文件（ring.gds → ring.lyp）：生成版图的环节把查看用的配色、默认可见层写在这里 */
export function siblingLayerPropsPath(layoutPath: string): string {
    return `${layoutPath.replace(/\.(gds2?|gdsii|gds\.gz|oas|oasis)$/i, '')}.lyp`;
}

export interface LayoutFile {
    /** 绝对路径 */
    file: string;
    size: number;
    /** KLayout 图层配色：同目录同名的 .lyp，没有时用所属芯片的 PDK 的 .lyp（chips.json） */
    layerProps?: string;
    layerPropsFrom?: 'file' | 'pdk';
    /** chips.json 里它属于哪颗芯片、用哪个 PDK */
    chip?: string;
    pdk?: string;
    /** 旁边已有的 DRC 结果（<名字>.drc.lyrdb） */
    drc?: DrcSummary;
    /** 旁边已有的 LVS 结果（<名字>.lvs/lvs.json） */
    lvs?: LvsSummary;
    /** pic 模板（ring_filter / ring_modulator）的 GDS 才有：ring_flow 内置检查的记录，只读，不是 KLayout 签核 DRC */
    ringFlow?: RingFlowCheck;
    /** pdk=siepic-ebeam 的芯片的版图才有：siepic_drc 环节对这份版图内容的最近一次检查（取代 ring_flow 内置检查与 KLayout DRC 入口，同一时刻只显示一个） */
    siepicDrc?: SiepicDrcCheck;
}

/** siepic_drc 环节（SiEPIC EBeam 规则集）对一份版图的检查记录，只读 */
export interface SiepicDrcCheck {
    /** unchecked：没有检查过这份版图内容的记录——不是 0 个违规 */
    state: 'checked' | 'unchecked';
    /** 运行 id；drc.json / drc.lyrdb 的绝对路径（lyrdb 没有时 undefined） */
    run?: string;
    json?: string;
    report?: string;
    at?: string;
    total?: number;
    byRule?: Array<{ rule: string; count: number; description?: string }>;
    /** 规则集的规则条数 */
    rulesTotal?: number;
}

export interface RingFlowViolation {
    layer?: string;
    rule?: string;
    minNm?: number;
    count: number;
}

/** `pic/devices/<dev>/result/<dev>.json` 的 `layout_redraw`：`--stage gds` 重画版图时 ring_flow 自带 DRC 的违例数 */
export interface RingFlowCheck {
    /** unchecked：没有 <dev>.json 或里面没有 layout_redraw 记录——不是 0 个违例 */
    state: 'checked' | 'unchecked';
    /** 读的 <dev>.json */
    json: string;
    total?: number;
    /** 重画时间（layout_redraw.built） */
    at?: string;
    /** 记录里有明细时才有 */
    violations?: RingFlowViolation[];
}

/** LVS 不匹配的一项：网络、器件、引脚或子电路实例；版图 / 原理图一侧为空表示对面没有 */
export interface LvsItem {
    kind: 'net' | 'device' | 'pin' | 'subcircuit';
    layout?: string;
    schematic?: string;
    /** mismatch：对上了但不一致；nomatch：没对上；warning：对上了，参数有差异 */
    status: 'mismatch' | 'nomatch' | 'warning' | 'skipped' | 'none';
    /** 器件类型 */
    class?: string;
    /** 不同的参数：名字 → [版图, 原理图] */
    params?: Record<string, [number, number]>;
}

export interface LvsCircuit {
    layout?: string;
    schematic?: string;
    status: 'match' | 'warning' | 'mismatch' | 'nomatch' | 'skipped' | 'none';
    messages: Array<{ level: string; text: string }>;
    items: LvsItem[];
}

/** 一次 KLayout LVS 的结果 */
export interface LvsSummary {
    /** 结果目录 <名字>.lvs/ */
    dir: string;
    /** 原理图网表和顶层单元 */
    netlist?: string;
    top?: string;
    /** 不匹配标记（.lyrdb），Layout 查看器按 rdb 显示 */
    report?: string;
    status: 'pass' | 'fail' | 'error';
    circuits: LvsCircuit[];
    /** 不匹配项的总数 */
    mismatches: number;
    at?: string;
    error?: string;
    log?: string;
}

/** 一次 KLayout DRC 的结果：报告文件和各规则的违规数 */
export interface DrcSummary {
    /** 报告（.lyrdb）的绝对路径 */
    report: string;
    total: number;
    categories: Array<{ name: string; count: number; description?: string }>;
    /** 报告的修改时间（ISO） */
    at?: string;
    /** 跑的时候出错（没配芯片 / PDK、容器不在、规则出错……） */
    error?: string;
    /** 运行日志（<名字>.drc.log） */
    log?: string;
}

export interface LayoutServerStatus {
    state: 'stopped' | 'starting' | 'ready' | 'failed';
    /** failed 时的原因（没装 kweb 虚拟环境、端口起不来等） */
    message?: string;
}

export interface LayoutService {
    /** 保证 kweb 已经在跑（第一次调用时启动），返回状态 */
    ensureServer(): Promise<LayoutServerStatus>;
    /** 在工作区根目录里找版图文件（跳过隐藏目录与 node_modules，有数量与时间上限）；pdkRoot 是设置项 lightningflow.pdk.root */
    listLayouts(roots: string[], pdkRoot?: string): Promise<LayoutFile[]>;
    /** 用所属芯片的 PDK 的 KLayout DRC 规则检查一个版图（在模拟工具容器里跑），报告写到旁边的 <名字>.drc.lyrdb */
    runDrc(roots: string[], file: string, pdkRoot?: string): Promise<DrcSummary>;
    /** 版图的顶层单元（没被别的单元引用的） */
    topCells(file: string): Promise<string[]>;
    /**
     * 用所属芯片的 PDK 的 KLayout LVS 比对版图和原理图网表（在模拟工具容器里跑）。netlist 可以是 SPICE / CDL，也可以是 Xschem 原理图（先导出网表）。
     * 结果写在旁边的 <名字>.lvs/：PDK 脚本的输出、lvs.json（不匹配列表）、lvs.lyrdb（不匹配标记）
     */
    runLvs(roots: string[], file: string, netlist: string, top: string, pdkRoot?: string): Promise<LvsSummary>;
    /**
     * 工作区根目录 chips.json 里每颗芯片的“当前 PDK 及来源”（只读）：PDK 是否已装、pdk_digest 与已装 PDK 是否一致由后端按 pdkRoot 判断。
     * 没有 chips.json 时为空；chips.json 解析失败时 error 带原因
     */
    chipContexts(roots: string[], pdkRoot?: string): Promise<ChipContextReport>;
}

export interface ChipContextReport {
    chips: ChipContext[];
    /** chips.json 所在的工作区根（后端路径）；没有 chips.json 时缺省 */
    root?: string;
    error?: string;
}
