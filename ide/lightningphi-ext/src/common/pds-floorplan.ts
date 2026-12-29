/**
 * 光子最小 floorplan（芯片框 + 器件摆放 + 光栅耦合器阵列）的前后端共用类型与纯函数。
 * 后台是 accel-dse `pic/common/floorplan.py`（设计稿 §5.3）；这里不重复它的校验：
 * 界面只做即时的“落在网格上 / 在框内 / GC 间距”提示，权威结论始终是后台写出的 floorplan/<chip>.json 的 checks。
 */
export const FLOORPLAN_DIR = 'floorplan';
export const FLOORPLAN_ROTATIONS = [0, 90, 180, 270] as const;
export const FLOORPLAN_CHIP_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** 与后台缺省一致（本仓库的假设，不是代工值） */
export const FLOORPLAN_GRID_UM = 0.005;

export interface FloorplanDeviceSpec {
    name: string;
    cell: string;
    x_um: number;
    y_um: number;
    rotation: 0 | 90 | 180 | 270;
}

export interface FloorplanGcSpec {
    n: number;
    x_um: number;
    y0_um: number;
}

export interface FloorplanSpec {
    chip: string;
    pdk: string;
    grid_um?: number;
    devices: FloorplanDeviceSpec[];
    gc_array?: FloorplanGcSpec;
}

export interface FloorplanViolation {
    code: string;
    message: string;
    [k: string]: unknown;
}

/** floorplan/<chip>.json（schema floorplan/1）里界面用到的部分 */
export interface FloorplanDoc {
    schema: number;
    chip: string;
    pdk: string;
    profile_digest: string;
    frame: { layer?: string | null; size_um: [number, number]; bbox_um: [number, number, number, number] };
    placements: Array<FloorplanDeviceSpec & { bbox_um: [number, number, number, number]; ports?: string[] }>;
    gc_array: { cell: string; axis: string; n: number; pitch_um: number; min_spacing_um: number; x_um: number; y0_um: number; positions_um: Array<[number, number]> } | null;
    checks: { ok: boolean; violations: FloorplanViolation[]; rules?: string[] };
    gds: { file: string; sha256: string; top_cell: string };
    pdk_digest?: string;
    scope?: string;
}

export interface FloorplanBuildOptions {
    /** 写出后再跑 siepic_drc */
    drc?: boolean;
    /** 写出后再跑 siepic_verify（只验证能跑起来，不是验收） */
    verify?: boolean;
    /** 有违例也写出（界面“Build anyway”；后台 --allow-violations） */
    allowViolations?: boolean;
}

export interface FloorplanBuildResult {
    doc?: FloorplanDoc;
    /** 绝对路径 */
    gds?: string;
    /** 检出违例且没有允许写出时：不写文件，只返回违例 */
    violations?: FloorplanViolation[];
    /** siepic_drc / siepic_verify 的一行结论 */
    drc?: string;
    verify?: string;
    error?: string;
}

export interface FloorplanReadResult {
    doc?: FloorplanDoc;
    gds?: string;
    /** 没有这颗芯片的 floorplan 不算错误 */
    error?: string;
}

const isMultiple = (v: number, grid: number): boolean => Math.abs(v / grid - Math.round(v / grid)) < 1e-6;

/** 输入框里的数值是否落在网格上 */
export function onGrid(v: number, grid: number = FLOORPLAN_GRID_UM): boolean {
    return Number.isFinite(v) && isMultiple(v, grid);
}

/** GC 阵列各单元原点位置：沿 axis 按 profile 间距排（与后台 gc_positions 同一公式） */
export function gcPositions(n: number, x: number, y0: number, pitch: number, axis: string = 'y'): Array<[number, number]> {
    const out: Array<[number, number]> = [];
    for (let i = 0; i < n; i++) {
        out.push(axis === 'x' ? [x + i * pitch, y0] : [x, y0 + i * pitch]);
    }
    return out;
}

export interface FloorplanHint {
    field: string;
    message: string;
}

/** 提交前的即时提示（不替代后台检查）：名字、网格、数量 */
export function floorplanHints(spec: FloorplanSpec, maxDevices = 64, maxGc = 32): FloorplanHint[] {
    const out: FloorplanHint[] = [];
    const grid = spec.grid_um ?? FLOORPLAN_GRID_UM;
    if (!FLOORPLAN_CHIP_RE.test(spec.chip)) {
        out.push({ field: 'chip', message: 'Chip name: letters, digits, "_", ".", "-"' });
    }
    if (spec.devices.length > maxDevices) {
        out.push({ field: 'devices', message: `At most ${maxDevices} devices` });
    }
    const seen = new Set<string>();
    spec.devices.forEach((d, i) => {
        if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(d.name) || d.name.startsWith('GC') || seen.has(d.name)) {
            out.push({ field: `devices[${i}].name`, message: 'Name must be unique, use letters, digits, "_", ".", "-", and not start with GC' });
        }
        seen.add(d.name);
        if (!d.cell) {
            out.push({ field: `devices[${i}].cell`, message: 'Pick a library cell' });
        }
        for (const k of ['x_um', 'y_um'] as const) {
            if (!onGrid(d[k], grid)) {
                out.push({ field: `devices[${i}].${k}`, message: `Not on the ${grid} µm grid` });
            }
        }
    });
    const g = spec.gc_array;
    if (g) {
        if (!Number.isInteger(g.n) || g.n < 1 || g.n > maxGc) {
            out.push({ field: 'gc_array.n', message: `GC count must be 1–${maxGc}` });
        }
        for (const k of ['x_um', 'y0_um'] as const) {
            if (!onGrid(g[k], grid)) {
                out.push({ field: `gc_array.${k}`, message: `Not on the ${grid} µm grid` });
            }
        }
    }
    return out;
}
