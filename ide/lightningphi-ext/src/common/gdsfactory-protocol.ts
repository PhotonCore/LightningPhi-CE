/** gdsfactory 器件库（Layout 视图里浏览、调参数、生成版图） */
export const GDSFACTORY_SERVICE_PATH = '/services/lightningflow/gdsfactory';
export const GdsfactoryService = Symbol('GdsfactoryService');

export interface GfParam {
    name: string;
    default: number | string | boolean | number[] | null;
    kind: 'number' | 'string' | 'bool' | 'null' | 'numbers';
}

export interface GfCell {
    name: string;
    /** 文档字符串第一行 */
    doc: string;
    /** 默认值是普通 JSON 值、可以在界面上改的参数 */
    params: GfParam[];
}

export interface GfLibrary {
    cells: GfCell[];
    /** gdsfactory 不可用时的原因 */
    error?: string;
}

export interface GfBuildResult {
    gds?: string;
    lyp?: string;
    /** 宽、高（µm） */
    bbox?: [number, number];
    ports?: Array<{ name: string; center: [number, number]; width: number; orientation: number }>;
    error?: string;
}

/** PDK 自带的 KLayout PCell：参数由 PCell 声明给出 */
export interface PdkPcellParam {
    name: string;
    /** PCell 声明里的说明 */
    label: string;
    kind: 'number' | 'int' | 'bool' | 'string';
    default: number | string | boolean | null;
    unit?: string | null;
    /** 下拉选项 */
    choices?: Array<{ value: string | number; label: string }>;
}

export interface PdkPcell {
    /** 所在的 KLayout 库（SG13_dev、skywater130……）；gLayout 模拟单元为 gLayout */
    lib: string;
    name: string;
    params: PdkPcellParam[];
    /** gLayout 模拟单元：显示名和说明（引脚等） */
    label?: string;
    doc?: string;
}

export interface PdkPcellLibrary {
    pdk: string;
    cells: PdkPcell[];
    /** 加载时的说明（部分库没加载上等） */
    notes: string[];
    error?: string;
}

/** 装好的、有 PCell 库的 PDK，以及 chips.json 里用它的芯片 */
export interface PdkWithPcells {
    pdk: string;
    label: string;
    chips: string[];
}

export interface PdkBuildResult extends GfBuildResult {
    /** PDK 按回调重算后的参数（sg13g2 的 cmim 按 W / L 算出的 C 等） */
    params?: { [name: string]: number | string | boolean };
    /** 生成的版图归哪颗芯片（写在它的目录下的 pcells/ 里） */
    chip?: string;
    /** gLayout 模拟单元：同名的 LVS 参考网表（<名字>.spice，子电路 = 顶层单元） */
    netlist?: string;
}

/** gLayout 有映射的 PDK（scripts/glayout/lf_pdks.py）， */
export const GLAYOUT_PDKS = ['ihp-sg13g2', 'sky130A', 'gf180mcuD'];

export interface GdsfactoryService {
    /** 装在 pdkRoot 下、有 PCell 库的 PDK */
    pdksWithPcells(roots: string[], pdkRoot?: string): Promise<PdkWithPcells[]>;
    /** 一个 PDK 的全部 PCell（在模拟工具容器里加载，按 PDK 缓存） */
    pdkLibrary(pdk: string, pdkRoot?: string): Promise<PdkPcellLibrary>;
    /**
     * 按参数生成 PDK 的 PCell，写成 GDS：有芯片用这个 PDK 时放在那颗芯片的目录下的 pcells/（于是 DRC / LVS 直接可用），
     * 否则放在工作区的 out/layout/<pdk>/；返回 GDS 和 PDK 的 .lyp
     */
    pdkBuild(roots: string[], pdk: string, lib: string, cell: string, params: { [name: string]: unknown }, pdkRoot?: string): Promise<PdkBuildResult>;
    /** gLayout 模拟单元库：装好了 gLayout、PDK 也在的那些 PDK */
    analogPdks(roots: string[], pdkRoot?: string): Promise<PdkWithPcells[]>;
    /** 一个 PDK 上的模拟单元（差分对、电流镜……），参数结构和 PCell 相同 */
    analogLibrary(pdk: string, pdkRoot?: string): Promise<PdkPcellLibrary>;
    /** 生成模拟单元：GDS + 同名 LVS 参考网表，放在用这个 PDK 的芯片目录下的 acells/ */
    analogBuild(roots: string[], pdk: string, cell: string, params: { [name: string]: unknown }, pdkRoot?: string): Promise<PdkBuildResult>;
    /** 通用 PDK 的全部器件（结果缓存） */
    library(): Promise<GfLibrary>;
    /** 按参数生成器件，写到 outDir（绝对路径）下，返回 GDS 和同名 .lyp；给了 stem 就用它做文件名 */
    build(name: string, params: { [name: string]: unknown }, outDir: string, stem?: string): Promise<GfBuildResult>;
}
