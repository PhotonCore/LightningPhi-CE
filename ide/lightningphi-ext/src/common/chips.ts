/**
 * 芯片与 PDK 配置（ P0）：工作区根目录的 chips.json。
 * 光电融合系统由多颗芯片组成（数字 EIC、模拟前端、PIC……），工艺各不相同；这份配置列出每颗芯片的类型、PDK
 * 和它的文件在哪，Layout / Simulation / Schematic 三个视图据此选 PDK（图层配色、DRC 规则、器件模型）。
 *
 *   {
 *     "schema": 1,   // schema 2 见设计稿 pdk-selection-and-siepic.md §3：每颗芯片可加 process 块
 *     "chips": [
 *       { "name": "afe", "kind": "analog", "pdk": "ihp-sg13g2", "paths": ["analog/afe/**"] },
 *       { "name": "eic", "kind": "digital", "pdk": "sky130A", "paths": ["out/eic/**"] },
 *       { "name": "pic", "kind": "pic", "pdk": "gdsfactory-generic", "paths": ["pic/**"] }
 *     ]
 *   }
 *
 * paths 是相对工作区根的 glob（** 跨目录，* 不跨）；一个文件属于第一个匹配到的芯片。
 * PDK 装在哪由设置项 lightningflow.pdk.root 决定；缺省为空 = 取 IDE 服务器的环境变量 PDK_ROOT（后端 chips-node.ts 的 resolvePdkRoot），
 * 里面的文件位置见 PDKS。
 */

import { processDigest } from './process-digest';

export const CHIPS_FILE = 'chips.json';
export const PDK_ROOT_PREF = 'lightningflow.pdk.root';
/** 设置项的缺省值：空串，不带任何机器路径（发布物里不得出现开发机目录）；实际目录由后端按环境变量 PDK_ROOT 解析 */
export const PDK_ROOT_DEFAULT = '';

export type ChipKind = 'digital' | 'analog' | 'pic';

export interface ChipDef {
    name: string;
    kind: ChipKind;
    /** PDK 名，见 PDKS；schema 2 下与 process.pdk 同步 */
    pdk: string;
    /** 相对工作区根的 glob */
    paths: string[];
    note?: string;
    /** schema 2：选定的工艺（没有 = 旧版配置，PDK 来自上面的 pdk 字段，未经确认） */
    process?: ChipProcess;
    /** schema 2：未识别的字段原样保留（改写 chips.json 时不丢） */
    extra?: Record<string, unknown>;
}

export type ProcessValue = string | number | boolean | null;

/** schema 2 的 process 块（设计稿 §3）。digest = processDigest(原始块)；与 digest 不符 = 手改（handEdited） */
export interface ChipProcess {
    pdk: string;
    variant: string | null;
    /** DSE 搜索范围：键 = 环节参数名，值 = 允许取值 */
    allow: Record<string, ProcessValue[]>;
    /** 该工艺的开关（如 wavelength_band） */
    options: Record<string, unknown>;
    basis_ref?: string;
    confirmed: { by: string; at: string; rev: number } | null;
    pdk_digest?: string;
    digest?: string;
    /** digest 缺失或与块内容不符：用户手改过，只读显示提示 */
    handEdited: boolean;
    /** 未识别的字段原样保留 */
    extra?: Record<string, unknown>;
}

export interface ChipsConfig {
    schema: 1 | 2;
    chips: ChipDef[];
}

/** PDK 能力表条目（dse 的 pdk-capabilities.json，设计稿 §2.1）里 parseChips 用到的部分 */
export interface PdkCapability {
    id: string;
    installed?: boolean;
    variants?: Array<{ id: string }>;
    /** 该 PDK 的环节支持的 allow 参数名；缺省 = 不检查键 */
    allow_keys?: string[];
    tree_digest?: string;
}

export interface ParseChipsOptions {
    /** 给了能力表才校验：PDK 已登记 / allow 键 / variant 取值 / pdk_digest；不给只做结构校验 */
    capabilities?: PdkCapability[];
}

/** 已知 PDK 的文件（相对 PDK 根目录）；PDK 由 IIC-OSIC-TOOLS 镜像里的 /foss/pdks 复制出来 */
export interface PdkInfo {
    label: string;
    /** KLayout 图层配色 */
    lyp?: string;
    /** KLayout DRC 规则（批处理） */
    drc?: string;
    /** ngspice 的模型入口（.lib） */
    models?: string;
    /**
     * KLayout LVS：PDK 自带的 run_lvs.py 和它的参数模板（各 PDK 的参数名不一样）。
     * 占位：{layout} 版图，{netlist} 原理图网表，{top} 顶层单元，{dir} 结果目录；PDK 根目录下的相对路径
     */
    /** prelude：调脚本前在同一个 shell 里执行的命令（比如清掉会误导脚本的环境变量） */
    lvs?: { script: string; args: string; prelude?: string };
    /** 有 KLayout PCell 库（scripts/pdk_pcells.py 里有它的加载方式） */
    pcells?: boolean;
    /** 开放程度 / 流片渠道等一句说明 */
    note?: string;
}

export const PDKS: Record<string, PdkInfo> = {
    'ihp-sg13g2': {
        label: 'IHP SG13G2 (130 nm SiGe BiCMOS)',
        lyp: 'ihp-sg13g2/libs.tech/klayout/tech/sg13g2.lyp',
        drc: 'ihp-sg13g2/libs.tech/klayout/tech/drc/ihp-sg13g2.drc',
        models: 'ihp-sg13g2/libs.tech/ngspice/models/cornerMOSlv.lib',
        pcells: true,
        lvs: { script: 'ihp-sg13g2/libs.tech/klayout/tech/lvs/run_lvs.py', args: '--layout={layout} --netlist={netlist} --topcell={top} --run_dir={dir}' },
        note: 'HBT fT / fmax 350 / 450 GHz; free open-source MPW',
    },
    'sky130A': {
        label: 'SkyWater SKY130 (130 nm CMOS)',
        lyp: 'sky130A/libs.tech/klayout/tech/sky130A.lyp',
        drc: 'sky130A/libs.tech/klayout/macros/run_drc_full.lydrc',
        models: 'sky130A/libs.tech/ngspice/sky130.lib.spice',
        // sky130 的脚本没有 --topcell，版图要只有一个顶层单元
        pcells: true,
        // 设了 PDK_ROOT 时这个脚本按 $PDK_ROOT/$PDK/sky130.lvs 找规则（那里没有），而容器登录 shell 缺省带自己的 PDK_ROOT、PDK=ihp-sg13g2：
        // 清掉这两个变量，让它按脚本自身所在目录找
        lvs: { script: 'sky130A/libs.tech/klayout/lvs/run_lvs.py', args: '--design={layout} --net={netlist} --report={dir}/{top}.lvsdb --output_netlist={dir}/{top}_extracted.cir', prelude: 'unset PDK_ROOT PDK' },
    },
    'gf180mcuD': {
        label: 'GlobalFoundries GF180MCU (180 nm CMOS)',
        lyp: 'gf180mcuD/libs.tech/klayout/tech/gf180mcu.lyp',
        drc: 'gf180mcuD/libs.tech/klayout/tech/drc/gf180mcu.drc',
        models: 'gf180mcuD/libs.tech/ngspice/sm141064.spice',
        // variant D：gf180mcuD 的金属选项
        pcells: true,
        lvs: { script: 'gf180mcuD/libs.tech/klayout/tech/lvs/run_lvs.py', args: '--layout={layout} --netlist={netlist} --variant=D --topcell={top} --run_dir={dir}' },
    },
    'gdsfactory-generic': {
        label: 'gdsfactory generic PDK (photonics)',
        note: 'layer colours come with each generated layout (.lyp next to the GDS)',
    },
};

const CHIP_KEYS = ['name', 'kind', 'pdk', 'paths', 'note', 'process'];
const PROCESS_KEYS = ['pdk', 'variant', 'allow', 'options', 'basis_ref', 'confirmed', 'pdk_digest', 'digest'];

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function unknownKeys(o: Record<string, unknown>, known: string[]): Record<string, unknown> | undefined {
    const rest = Object.keys(o).filter(k => !known.includes(k));
    return rest.length ? Object.fromEntries(rest.map(k => [k, o[k]])) : undefined;
}

function parseProcess(where: string, chip: { pdk: unknown }, p: unknown, opts: ParseChipsOptions, errors: string[], warnings: string[]): ChipProcess | undefined {
    if (!isObj(p)) {
        errors.push(`${where}: "process" must be an object`);
        return undefined;
    }
    const n = errors.length;
    if (typeof p.pdk !== 'string' || !p.pdk) {
        errors.push(`${where}: process.pdk is required`);
    } else if (p.pdk !== chip.pdk) {
        errors.push(`${where}: process.pdk "${p.pdk}" differs from pdk "${chip.pdk}" (the two must stay in sync)`);
    }
    if (p.variant !== undefined && p.variant !== null && typeof p.variant !== 'string') {
        errors.push(`${where}: process.variant must be a string or null`);
    }
    const allow: Record<string, ProcessValue[]> = {};
    if (p.allow !== undefined) {
        if (!isObj(p.allow)) {
            errors.push(`${where}: process.allow must be an object`);
        } else {
            for (const [k, v] of Object.entries(p.allow)) {
                if (!Array.isArray(v) || !v.length || !v.every(x => x === null || ['string', 'number', 'boolean'].includes(typeof x))) {
                    errors.push(`${where}: process.allow.${k} must be a non-empty list of scalars`);
                } else {
                    allow[k] = v as ProcessValue[];
                }
            }
        }
    }
    if (p.options !== undefined && !isObj(p.options)) {
        errors.push(`${where}: process.options must be an object`);
    }
    if (p.basis_ref !== undefined && typeof p.basis_ref !== 'string') {
        errors.push(`${where}: process.basis_ref must be a string`);
    }
    let confirmed: ChipProcess['confirmed'] = null;
    if (p.confirmed !== undefined && p.confirmed !== null) {
        const c = p.confirmed;
        if (!isObj(c) || typeof c.by !== 'string' || !c.by || typeof c.at !== 'string' || !c.at || !Number.isInteger(c.rev)) {
            errors.push(`${where}: process.confirmed must be {"by": string, "at": string, "rev": integer} or null`);
        } else {
            confirmed = { by: c.by, at: c.at, rev: c.rev as number };
        }
    }
    for (const k of ['pdk_digest', 'digest'] as const) {
        if (p[k] !== undefined && typeof p[k] !== 'string') {
            errors.push(`${where}: process.${k} must be a string`);
        }
    }
    // 对能力表校验
    const caps = opts.capabilities;
    if (caps && typeof p.pdk === 'string' && p.pdk) {
        const cap = caps.find(c => c.id === p.pdk);
        if (!cap) {
            errors.push(`${where}: PDK "${p.pdk}" is not registered in the PDK capability table`);
        } else {
            if (cap.installed === false) {
                errors.push(`${where}: PDK "${p.pdk}" is registered but not installed`);
            }
            if (typeof p.variant === 'string' && cap.variants && !cap.variants.some(v => v.id === p.variant)) {
                errors.push(`${where}: variant "${p.variant}" is not one of ${p.pdk}'s variants (${cap.variants.map(v => v.id).join(', ') || 'none'})`);
            }
            if (cap.allow_keys) {
                for (const k of Object.keys(allow)) {
                    if (!cap.allow_keys.includes(k)) {
                        errors.push(`${where}: allow key "${k}" is not supported by PDK "${p.pdk}"`);
                    }
                }
            }
            if (cap.variants) {
                for (const [k, vs] of Object.entries(allow)) {
                    if (k.endsWith('_variant')) {
                        const bad = vs.filter(v => !cap.variants!.some(x => x.id === v));
                        if (bad.length) {
                            errors.push(`${where}: allow.${k} value ${bad.map(b => `"${b}"`).join(', ')} is not one of ${p.pdk}'s variants`);
                        }
                    }
                }
            }
            if (typeof p.pdk_digest === 'string' && cap.tree_digest && p.pdk_digest !== cap.tree_digest) {
                warnings.push(`${where}: pdk_digest does not match the installed PDK "${p.pdk}" (PDK content changed; conclusions depending on it are stale)`);
            }
        }
    }
    if (errors.length > n) {
        return undefined;
    }
    let handEdited = true;
    if (typeof p.digest === 'string') {
        try {
            handEdited = processDigest(p) !== p.digest;
        } catch (e) {
            errors.push(`${where}: process block is not canonicalisable: ${e instanceof Error ? e.message : e}`);
            return undefined;
        }
    }
    if (handEdited) {
        warnings.push(`${where}: process block was edited by hand (digest missing or not matching)`);
    }
    return {
        pdk: p.pdk as string,
        variant: typeof p.variant === 'string' ? p.variant : null,
        allow,
        options: isObj(p.options) ? p.options : {},
        basis_ref: typeof p.basis_ref === 'string' ? p.basis_ref : undefined,
        confirmed,
        pdk_digest: typeof p.pdk_digest === 'string' ? p.pdk_digest : undefined,
        digest: typeof p.digest === 'string' ? p.digest : undefined,
        handEdited,
        extra: unknownKeys(p, PROCESS_KEYS),
    };
}

/**
 * 解析 chips.json。无 process 块的旧文件（schema 1 或缺省）结果与 schema 2 出现前逐项一致（E3）。
 * warnings：不算错误但要只读提示的事项（手改的 process 块、pdk_digest 与已装 PDK 不一致）。
 */
export function parseChips(text: string, opts: ParseChipsOptions = {}): { config?: ChipsConfig; errors: string[]; warnings: string[] } {
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch (e) {
        return { errors: [`${CHIPS_FILE}: ${e instanceof Error ? e.message : e}`], warnings: [] };
    }
    const errors: string[] = [];
    const warnings: string[] = [];
    const d = raw as Partial<ChipsConfig> & { schema?: unknown };
    if (!d || typeof d !== 'object' || !Array.isArray(d.chips)) {
        return { errors: [`${CHIPS_FILE}: expected {"schema": 2, "chips": [...]}`], warnings };
    }
    if (typeof d.schema === 'number' && d.schema > 2) {
        return { errors: [`${CHIPS_FILE}: schema ${d.schema} is newer than this version understands (1 or 2)`], warnings };
    }
    const schema: 1 | 2 = d.schema === 2 ? 2 : 1;
    const chips: ChipDef[] = [];
    const names = new Set<string>();
    d.chips.forEach((c, i) => {
        const where = `${CHIPS_FILE} chips[${i}]`;
        if (!c || typeof c.name !== 'string' || !c.name) {
            errors.push(`${where}: missing "name"`);
            return;
        }
        if (names.has(c.name)) {
            errors.push(`${where}: duplicate name "${c.name}"`);
        }
        names.add(c.name);
        if (!['digital', 'analog', 'pic'].includes(c.kind)) {
            errors.push(`${where} (${c.name}): "kind" must be digital, analog or pic`);
        }
        if (typeof c.pdk !== 'string' || !c.pdk) {
            errors.push(`${where} (${c.name}): missing "pdk"`);
        }
        const paths = Array.isArray(c.paths) ? c.paths.filter((p): p is string => typeof p === 'string') : [];
        if (!paths.length) {
            errors.push(`${where} (${c.name}): "paths" needs at least one glob`);
        }
        const chip: ChipDef = { name: c.name, kind: c.kind, pdk: c.pdk, paths, note: typeof c.note === 'string' ? c.note : undefined };
        const cr = c as unknown as Record<string, unknown>;
        if (cr.process !== undefined) {
            if (schema !== 2) {
                errors.push(`${where} (${c.name}): "process" needs "schema": 2`);
            } else {
                const process = parseProcess(`${where} (${c.name})`, c, cr.process, opts, errors, warnings);
                if (process) {
                    chip.process = process;
                }
            }
        }
        if (schema === 2) {
            const extra = unknownKeys(cr, CHIP_KEYS);
            if (extra) {
                chip.extra = extra;
            }
        }
        chips.push(chip);
    });
    return { config: { schema, chips }, errors, warnings };
}

/** glob → 正则：** 跨目录，* 和 ? 不跨 */
export function globToRegExp(glob: string): RegExp {
    let re = '';
    for (let i = 0; i < glob.length; i++) {
        const ch = glob[i];
        if (ch === '*' && glob[i + 1] === '*') {
            re += '.*';
            i++;
            if (glob[i + 1] === '/') {
                i++;
                re += '(?:/)?';
            }
        } else if (ch === '*') {
            re += '[^/]*';
        } else if (ch === '?') {
            re += '[^/]';
        } else {
            re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
        }
    }
    return new RegExp(`^${re}$`);
}

/** 文件（相对工作区根）属于哪颗芯片：第一个 paths 匹配到的 */
export function chipForFile(config: ChipsConfig | undefined, rel: string): ChipDef | undefined {
    return config?.chips.find(c => c.paths.some(g => globToRegExp(g).test(rel)));
}
