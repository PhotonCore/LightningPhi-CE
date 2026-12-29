/**
 * PDK 能力表（设计稿 pdk-selection-and-siepic.md §2.1）：Agent 选工艺的事实来源，机读。
 * 每项带出处 kind：documented（PDK 文档 / 仓库登记）/ measured（我们的仿真结果）/ assumed（没有数据的假设）。
 * Agent 不得把 assumed 当事实引用；保密 PDK 只有管理员给的能力摘要（<PDK 根>/capabilities/*.json），Agent 不读 PDK 内容。
 * 内置表 = 已登记的 PDK（dse scripts/common/sandbox/pdk_registry.json 的 sky130A / gf180mcuD / ihp-sg13g2，tree_digest 同源）
 * + 光子两个工艺（gdsfactory-generic 理论模型；siepic-ebeam 见设计稿 §1 “SiEPIC 核对”）。
 * 纯数据 / 纯函数，前后端共用，不依赖 Theia。
 * 管理员给的保密 PDK 摘要的清洗在商业侧（pdk-capabilities-pro.ts），基础侧经 capabilitySummaryParser 可选地调用。
 */

export type Provenance = 'documented' | 'measured' | 'assumed';
export const PROVENANCE: readonly Provenance[] = ['documented', 'measured', 'assumed'];

export type PdkClassification = 'public' | 'confidential';
export type PdkChipKind = 'digital' | 'analog' | 'pic';

export interface CapDevice {
    available: boolean;
    kind: Provenance;
    source: string;
}

export interface CapLimit {
    key: string;
    value: number | string;
    unit?: string;
    kind: Provenance;
    source: string;
}

export interface CapVariant {
    id: string;
    note?: string;
}

/** 给 Agent 看的一条能力（不含任何 PDK / 模型卡内容） */
export interface PdkCapability {
    id: string;
    /** 适用的芯片类别（chips.json 的 kind） */
    kinds: PdkChipKind[];
    classification: PdkClassification;
    /** 已装：PDK 目录存在于 PDK 根（只 stat，不读内容）；gdsfactory-generic 随软件，恒为 true */
    installed: boolean;
    /** 可流片（有真实代工）；false = 只能做仿真 / 理论模型 */
    fabricable: boolean;
    node?: string;
    devices: Record<string, CapDevice>;
    variants: CapVariant[];
    limits: CapLimit[];
    /** 该 PDK 的环节支持的 allow 参数名（chips.json 校验用） */
    allow_keys?: string[];
    tree_digest?: string;
    license?: string;
    note?: string;
    /** 登记项自带的上游使用声明原文（如“仅限教育 / 研究 / 试流片”）；界面选择该 PDK 时原样显示，不替用户判断 */
    notice?: string;
}

const doc = (available: boolean, source: string): CapDevice => ({ available, kind: 'documented', source });

/** 内置表。installed 在这里一律 false，由后端按 PDK 根里是否有目录改写（gdsfactory-generic 除外） */
export const BUILTIN_PDK_CAPABILITIES: PdkCapability[] = [
    {
        id: 'sky130A', kinds: ['digital', 'analog'], classification: 'public', installed: false, fabricable: true,
        node: '130 nm CMOS',
        devices: {
            nmos_lv: doc(true, 'SKY130 open PDK documentation'),
            pmos_lv: doc(true, 'SKY130 open PDK documentation'),
            hbt: doc(false, 'SKY130 is a CMOS process (no SiGe HBT)'),
            pn_modulator: doc(false, 'electronic process'),
            photodetector: doc(false, 'electronic process'),
        },
        variants: [],
        limits: [],
        allow_keys: [],
        tree_digest: 'cea2dfafdcdbf643b74e25bb7c6bb3fcbac8236a77356eca68d931ac4b324b49',
        license: 'Apache-2.0',
        note: 'Open-source PDK registered in pdk_registry.json (open_pdks 1689ac3f).',
    },
    {
        id: 'gf180mcuD', kinds: ['digital', 'analog'], classification: 'public', installed: false, fabricable: true,
        node: '180 nm CMOS',
        devices: {
            nmos_lv: doc(true, 'GF180MCU open PDK documentation'),
            pmos_lv: doc(true, 'GF180MCU open PDK documentation'),
            hbt: doc(false, 'GF180MCU is a CMOS process (no SiGe HBT)'),
            pn_modulator: doc(false, 'electronic process'),
            photodetector: doc(false, 'electronic process'),
        },
        variants: [],
        limits: [],
        allow_keys: [],
        tree_digest: '31ab79df82304a0a3c44c9f149df255e4385bd51fc458c80586d62e1ef3b7f60',
        license: 'Apache-2.0',
        note: 'Open-source PDK registered in pdk_registry.json (open_pdks 1689ac3f), metal option D.',
    },
    {
        id: 'ihp-sg13g2', kinds: ['digital', 'analog'], classification: 'public', installed: false, fabricable: true,
        node: '130 nm SiGe BiCMOS',
        devices: {
            hbt: doc(true, 'IHP SG13G2 documentation'),
            nmos_lv: doc(true, 'IHP SG13G2 documentation'),
            pn_modulator: doc(false, 'electronic process'),
            photodetector: doc(false, 'electronic process'),
        },
        variants: [
            { id: 'bicmos', note: 'uses the SiGe HBT' },
            { id: 'cmos', note: 'MOS devices only' },
        ],
        limits: [
            { key: 'hbt_ft', value: 350, unit: 'GHz', kind: 'documented', source: 'IHP SG13G2 documentation (as noted in the PDK table of this IDE)' },
            { key: 'hbt_fmax', value: 450, unit: 'GHz', kind: 'documented', source: 'IHP SG13G2 documentation (as noted in the PDK table of this IDE)' },
        ],
        allow_keys: [],
        tree_digest: '84dc8dc911932b232268b93ae7c057abd0b7fe99e9e610d9b6ec5f61a2b364ec',
        license: 'Apache-2.0',
        note: 'Open-source PDK registered in pdk_registry.json (IHP-Open-PDK c271a7e9); free open-source MPW.',
    },
    {
        id: 'ics55', kinds: ['digital'], classification: 'public', installed: false, fabricable: true,
        node: '55 nm CMOS',
        devices: {
            nmos_lv: doc(true, 'ICsprout55 open PDK documentation'),
            pmos_lv: doc(true, 'ICsprout55 open PDK documentation'),
            hbt: doc(false, 'ICS55 is a CMOS process (no SiGe HBT)'),
            pn_modulator: doc(false, 'electronic process'),
            photodetector: doc(false, 'electronic process'),
        },
        variants: [],
        limits: [],
        allow_keys: [],
        tree_digest: '901d6d30d8ab929da3c1180b8dbfac753bc348e6fb837a31a756f19146d08b77',
        license: 'Apache-2.0',
        note: 'Open-source PDK registered in pdk_open.py (icsprout55-pdk e0b1122), 7-track standard cells; standard-cell flow only.',
        notice: 'For education, research and test tapeouts only; see upstream notice.',
    },
    {
        id: 'gdsfactory-generic', kinds: ['pic'], classification: 'public', installed: true, fabricable: false,
        node: 'generic 220 nm SOI (theory models)',
        devices: {
            waveguide: { available: true, kind: 'assumed', source: 'generic layer stack, no foundry data' },
            ring_resonator: { available: true, kind: 'assumed', source: 'theory model (ring_flow), no foundry data' },
            pn_modulator: { available: true, kind: 'assumed', source: 'theory model (ring_flow), no foundry data' },
            photodetector: { available: true, kind: 'assumed', source: 'theory model (ring_flow), no foundry data' },
            heater: { available: true, kind: 'assumed', source: 'theory model (ring_flow), no foundry data' },
        },
        variants: [],
        limits: [],
        allow_keys: [],
        note: 'No foundry behind it: every device is a theory model. Simulation only; cannot be taped out.',
    },
    {
        id: 'siepic-ebeam', kinds: ['pic'], classification: 'public', installed: false, fabricable: true,
        node: '220 nm SOI, electron-beam lithography (UBC openEBL / Applied Nanotools)',
        devices: {
            waveguide: doc(true, 'SiEPIC EBeam PDK core library'),
            heater: doc(true, 'SiEPIC EBeam PDK PCells (wg_heater, ebeam_ring_heater)'),
            pn_modulator: doc(false, 'not in the SiEPIC EBeam PDK'),
            photodetector: doc(false, 'not in the SiEPIC EBeam PDK'),
        },
        variants: [],
        limits: [],
        allow_keys: [],
        license: 'MIT (repository level)',
        note: 'Passive devices and thermal tuning only. Modulators and photodetectors stay theory models and are outside this process.',
    },
];

/** 工具 pdk_list 的返回：能力表原样（已装与未装都列，未装的 Agent 不得选），外加使用规则 */
export function pdkListResult(caps: readonly PdkCapability[]): string {
    return JSON.stringify({
        pdks: caps,
        rules: [
            'Only PDKs with installed=true can be proposed.',
            'Quote only fields of this table. Provenance "assumed" is not a fact; say it is an assumption.',
            'A confidential PDK is described by this summary alone; do not state any property it does not list.',
            'A PDK with fabricable=false cannot be used when fabrication_target is shuttle_tapeout.',
        ],
    });
}

/** 管理员给的 PDK 能力摘要 → 能力表条目的清洗函数（读不懂返回 undefined）。基础侧不带实现，商业侧装配时登记；没登记 = 不支持录入摘要 */
export type CapabilitySummaryParser = (raw: unknown) => PdkCapability | undefined;

/**
 * 内置 PDK 的 allow 键（chips.json 的 process.allow 里这个 PDK 的环节认哪些参数名）。内置表里一律为空：
 * 这些键（如 drv_variant / tia_variant）是 LightningDSE 光链路环节的参数名，公开版没有这些环节，不该写进用户的 chips.json。
 * 商业侧（pdk-capabilities-pro.ts）加载时登记，后端读能力表时经 withRegisteredAllowKeys 补上。
 */
const registeredAllowKeys = new Map<string, string[]>();

export function registerCapabilityAllowKeys(id: string, keys: string[]): void {
    registeredAllowKeys.set(id, [...keys]);
}

export const withRegisteredAllowKeys = (cap: PdkCapability): PdkCapability => {
    const keys = registeredAllowKeys.get(cap.id);
    return keys ? { ...cap, allow_keys: [...keys] } : cap;
};

let summaryParser: CapabilitySummaryParser | undefined;

export function registerCapabilitySummaryParser(parser: CapabilitySummaryParser): void {
    summaryParser = parser;
}

/** 当前登记的摘要清洗函数；没有（公开版）时为 undefined */
export const capabilitySummaryParser = (): CapabilitySummaryParser | undefined => summaryParser;
