/**
 * Simulation 视图的整网仿真运行：accel-dse 的 flow.py 在运行目录 out/runs/<id>/ 下的
 *   sim/stage.json   第 1–4 层（net_sim.simulate）：各层拍数、逐 bit 比对、耗时，tier{2,4}_out.npy
 *   rtl/stage.json   第 5 层（verilator，缺省送 Slurm；等算力机时 status = pending）：拍数、逐 bit / 逐拍比对，tier5_out.npy、日志
 * UI 只读这些文件；判定以 stage.json 里 DSE 给的为准，npy 比对只用来展开不符的细节。
 */
export const SIM_RUN_SERVICE_PATH = '/services/lightningflow/sim-run';
export const SimRunService = Symbol('SimRunService');

/** 运行 / 环节的状态；pending 是第 5 层在等算力机（Slurm） */
export type FlowStatus = 'running' | 'pending' | 'done' | 'failed' | 'stopped';

export interface FlowArtifact {
    path: string;
    bytes?: number;
    kind?: string;
    desc?: string;
}

export interface FlowStage {
    name: string;
    status: FlowStatus;
    started?: string;
    finished?: string;
    elapsed?: number;
    params: Record<string, unknown>;
    metrics: Record<string, unknown>;
    artifacts: FlowArtifact[];
    /** 环节日志（相对环节目录） */
    log?: string;
    error?: string;
}

/** 一层和参照的比对：ok 为 undefined 表示没有这项结论 */
export interface TierCheck {
    kind: 'bits' | 'cycles' | 'delta';
    /** 和哪一层比 */
    against: number;
    ok?: boolean;
    /** delta：相对偏差（小数） */
    value?: number;
}

export interface TierResult {
    tier: 1 | 2 | 3 | 4 | 5;
    stage: 'sim' | 'rtl';
    state: 'ok' | 'mismatch' | 'skipped' | 'pending' | 'running' | 'failed' | 'absent';
    cycles?: number;
    seconds?: number;
    /** 第 5 层：编译 / 仿真分开的时间 */
    compileSeconds?: number;
    stalls?: number;
    checks: TierCheck[];
    /** 跳过的原因（第 3 层 tier3_note）、失败信息 */
    note?: string;
}

/** 仿真输入：合成（随机权重，固定种子）还是真权重；recorded：DSE 在 params.input 里记了，否则按 workload 推断 */
export interface SimInput {
    kind: 'synthetic' | 'real' | 'unknown';
    seed?: number;
    detail?: string;
    recorded: boolean;
}

/** 模拟电路的 testbench（ P2）：仓库里含分析语句的 .spice / .sp / .cir，按 chips.json 归到芯片和 PDK */
export interface SpiceTestbench {
    file: string;
    rel: string;
    chip?: string;
    pdk?: string;
    /** Xschem 原理图测试平台（.sch）：运行前先用 xschem 生成网表 */
    schematic?: boolean;
}

/** 一次 ngspice 运行：testbench、PDK、.meas 测量值（算不出来的为 null）、转好的波形 */
export interface SpiceInfo {
    testbench: string;
    chip?: string;
    pdk?: string;
    measures: Array<{ name: string; value: number | null }>;
    /** 转成 VCD 的波形（绝对路径），Surfer 打开 */
    waveform?: string;
    /** VCD 里的信号（scope spice 下，按顺序） */
    signals?: string[];
    /** 瞬态分析的时长（秒）；扫描分析没有 */
    span?: number;
    /** 上次从这次运行生成的行为模型初稿 */
    modelDraft?: ModelDraft;
    /** 上次模型对晶体管级的对比仿真（#30 P2） */
    modelCompare?: ModelCompare;
}

/** 行为模型初稿的一个参数 */
export interface DraftParam {
    name: string;
    value: number;
    unit: string;
    /** 从哪里来：「.meas gain」「waveform: out 10–90 % rise time」「default」…… */
    source: string;
    /** false：没提取出来，用的缺省值，需要人工确认 */
    extracted: boolean;
    note?: string;
}

export type DraftPortRole = 'input' | 'output' | 'supply' | 'ground' | 'other';

/** 从一次 SPICE 运行生成的行为模型初稿：Verilog-A、RNM SystemVerilog、参数 JSON */
export interface ModelDraft {
    /** 模型名（被测子电路名，没有子电路时由测试平台名得来） */
    module: string;
    /** 被测电路是测试平台里的子电路实例（instance），还是整个测试平台顶层（testbench） */
    dut: { kind: 'instance' | 'testbench'; instance?: string };
    ports: Array<{ name: string; role: DraftPortRole; net: string; current?: boolean; differential?: string }>;
    params: DraftParam[];
    /** 生成的文件（相对工作区根） */
    files: string[];
    /** OpenVAF 编译、Verilator lint */
    checks: Array<{ tool: string; ok: boolean; log: string }>;
    notes: string[];
    run: string;
    at: string;
}

/** 行为模型对晶体管级的对比（#30 P2）：Verilog-A 模型经 OSDI 换进同一个测试平台跑 ngspice */
export interface ModelCompare {
    module: string;
    at: string;
    /** 各输出的误差（在均匀时间网格上比）：晶体管级摆幅、RMS 误差、最大误差、RMS 误差 / 摆幅 */
    signals: Array<{ name: string; swing: number; rms: number; max: number; nrmse: number }>;
    /** 同名 .meas：晶体管级和模型 */
    measures: Array<{ name: string; transistor: number | null; model: number | null }>;
    /** 叠加用的波形（绝对路径）、信号、时长 */
    waveform?: string;
    vcdSignals?: string[];
    span?: number;
    /** 生成的网表（绝对路径） */
    deck?: string;
    error?: string;
    log?: string;
}

export interface ModelDraftResult {
    draft?: ModelDraft;
    /** 要写的文件已经存在（相对工作区根）：确认后带 force 再调 */
    exists?: string[];
    error?: string;
}

export interface SimRun {
    id: string;
    /** flow：accel-dse 的整网仿真（sim / rtl 环节）；spice：模拟电路的 ngspice testbench */
    kind: 'flow' | 'spice';
    dir: string;
    name?: string;
    created?: string;
    /** 设计点（相对仓库根） */
    design?: string;
    workload?: string;
    target?: string;
    input: SimInput;
    status: FlowStatus;
    stages: { sim?: FlowStage; rtl?: FlowStage; spice?: FlowStage };
    tiers: TierResult[];
    spice?: SpiceInfo;
    /** 这次运行导出的 RTL（export 环节的 core.sv），有的话可以在 Schematic 里看层次框图 */
    rtl?: string;
    /** IDE 启动的进程还在跑 */
    processRunning?: boolean;
    git?: { commit?: string; subject?: string; dirty?: boolean };
}

export interface SimLaunch {
    root: string;
    command: string;
    /** 同一个设计点同时只跑一个 */
    key: string;
    log: string;
    /** 进程异常退出时提示里的主语，缺省是整次 simulation run */
    what?: string;
    /** sandbox 模式：这次启动对应的 tools.sock 工具调用（环节 id / 运行 id / 参数）；local 模式忽略 */
    tool?: { name: string; run: string; params?: Record<string, unknown> };
}

/** 两层输出张量的逐元素比对（从 npy 直接比，不是新指标） */
export interface OutputCompare {
    a: string;
    b: string;
    shape?: number[];
    dtype?: string;
    elements?: number;
    mismatches?: number;
    maxAbs?: number;
    /** 第一处不符的多维下标 */
    first?: number[];
    error?: string;
}

export interface SimRunService {
    /** 仓库 out/runs/ 下含 sim、rtl 或 spice 环节的运行，最新的在前 */
    listRuns(root: string): Promise<SimRun[]>;
    /** 从 offset 起读文本文件（日志），最多 maxBytes；返回文本和文件当前大小 */
    readText(file: string, offset?: number, maxBytes?: number): Promise<{ text: string; size: number }>;
    /** 运行目录里各层输出 npy 与第 2 层（参照）的比对 */
    compareOutputs(runDir: string): Promise<OutputCompare[]>;
    start(launch: SimLaunch): Promise<void>;
    /** sandbox 模式下的环节注册表（随构建产物带的快照；local 模式 undefined，界面直接读工作区里的文件） */
    flowRegistryText(root?: string): Promise<string | undefined>;
    /** 仓库里的 SPICE testbench（chip / pdk 取自 chips.json） */
    testbenches(root: string): Promise<SpiceTestbench[]>;
    /** 在模拟工具容器里跑一个 testbench（rel 相对仓库根），返回运行 id；进程的 key 是 spiceKey(rel) */
    startSpice(root: string, rel: string, pdkRoot?: string): Promise<string>;
    /** 从一次跑完的 SPICE 运行生成被测电路的行为模型初稿；目标文件已存在且没给 force 时只返回 exists */
    modelDraft(root: string, runId: string, force?: boolean): Promise<ModelDraftResult>;
    /** 把模型初稿（models/ 里当前的 .va，改过参数也算）换进这次运行的测试平台跑 ngspice，和晶体管级比（#30 P2） */
    compareModel(root: string, runId: string, pdkRoot?: string): Promise<ModelCompare>;
    stop(key: string): Promise<boolean>;
    isRunning(key: string): Promise<boolean>;
    /** IDE 启动的进程的结束情况（还在跑 / 没启动过时 undefined） */
    ended(key: string): Promise<{ status: FlowStatus; message?: string } | undefined>;
}

/** SPICE 运行在 start / stop / isRunning 里用的 key */
export const spiceKey = (rel: string): string => `spice:${rel}`;

/** 设置项：从 IDE 启动仿真的命令模板 */
export const SIM_COMMAND_PREF = 'lightningflow.simulation.command';
export const SIM_COMMAND_PLACEHOLDERS = ['root', 'design', 'stages'] as const;
export const SIM_COMMAND_DEFAULT = 'python3 scripts/flow.py --design {design} --stages {stages}';

/**
 * DSE 还没在 params.input 里记输入来源时，按 workload 推断（scripts/common/workloads.py::network_case）：
 * nn-v1 只有形状，权重和输入用固定种子随机生成；resnet8-cifar10 是 MLPerf Tiny 的 int8 真权重、数据集第 0 张图
 */
export const KNOWN_INPUTS: Record<string, Omit<SimInput, 'recorded'>> = {
    'nn-v1': { kind: 'synthetic', seed: 7, detail: 'random weights and input, seed 7' },
    'resnet8-cifar10': { kind: 'real', detail: 'MLPerf Tiny int8 weights, dataset image 0' },
};
