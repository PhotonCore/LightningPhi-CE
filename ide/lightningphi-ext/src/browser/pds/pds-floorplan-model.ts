import { FLOORPLAN_GRID_UM, FloorplanDeviceSpec, FloorplanDoc, FloorplanSpec, floorplanHints, gcPositions } from '../../common/pds-floorplan';

/** Chip frame 面板的编辑状态（纯数据，便于单测）：输入框里是字符串，转成 spec 时才解析 */
export interface FloorplanRow {
    name: string;
    cell: string;
    x: string;
    y: string;
    rotation: string;
}

export interface FloorplanForm {
    chip: string;
    pdk: string;
    rows: FloorplanRow[];
    gcOn: boolean;
    gcN: string;
    gcX: string;
    gcY0: string;
}

export const PHOTONIC_FLOORPLAN_PDK = 'siepic-ebeam';

export function emptyForm(chip = 'chip1'): FloorplanForm {
    return { chip, pdk: PHOTONIC_FLOORPLAN_PDK, rows: [], gcOn: true, gcN: '2', gcX: '60', gcY0: '40' };
}

export function newRow(existing: FloorplanRow[]): FloorplanRow {
    let i = existing.length + 1;
    while (existing.some(r => r.name === `dev${i}`)) {
        i++;
    }
    return { name: `dev${i}`, cell: '', x: '200', y: '100', rotation: '0' };
}

const num = (s: string): number => s.trim() === '' ? NaN : Number(s);

/** 表单 → spec；数字解析不了的字段变成 NaN，由 floorplanHints / 后台指出 */
export function formToSpec(f: FloorplanForm): FloorplanSpec {
    return {
        chip: f.chip.trim(),
        pdk: f.pdk,
        devices: f.rows.map(r => ({ name: r.name.trim(), cell: r.cell.trim(), x_um: num(r.x), y_um: num(r.y), rotation: Number(r.rotation) as FloorplanDeviceSpec['rotation'] })),
        ...(f.gcOn ? { gc_array: { n: num(f.gcN), x_um: num(f.gcX), y0_um: num(f.gcY0) } } : {}),
    };
}

/** 后台写出的 floorplan.json → 表单（重开面板时恢复上次的摆放） */
export function docToForm(doc: FloorplanDoc): FloorplanForm {
    return {
        chip: doc.chip,
        pdk: doc.pdk,
        rows: doc.placements.map(p => ({ name: p.name, cell: p.cell, x: String(p.x_um), y: String(p.y_um), rotation: String(p.rotation) })),
        gcOn: !!doc.gc_array,
        gcN: String(doc.gc_array?.n ?? 2),
        gcX: String(doc.gc_array?.x_um ?? 60),
        gcY0: String(doc.gc_array?.y0_um ?? 40),
    };
}

/** 表单与上次构建结果是否一致（不一致 = 结果已过期，界面提示重新构建） */
export function formMatchesDoc(f: FloorplanForm, doc: FloorplanDoc | undefined): boolean {
    if (!doc) {
        return false;
    }
    const a = formToSpec(f);
    const same = (x: number, y: number) => Math.abs(x - y) < 1e-9;
    if (a.chip !== doc.chip || a.devices.length !== doc.placements.length || !!a.gc_array !== !!doc.gc_array) {
        return false;
    }
    const devs = a.devices.every((d, i) => {
        const p = doc.placements[i];
        return d.name === p.name && d.cell === p.cell && same(d.x_um, p.x_um) && same(d.y_um, p.y_um) && d.rotation === p.rotation;
    });
    const g = a.gc_array, dg = doc.gc_array;
    return devs && (!g || !dg || (g.n === dg.n && same(g.x_um, dg.x_um) && same(g.y0_um, dg.y0_um)));
}

/** 预览：每个 GC 的位置（按 profile 间距），没有 profile 间距时不画 */
export function previewGc(f: FloorplanForm, pitch: number | undefined, axis = 'y'): Array<[number, number]> {
    const n = num(f.gcN), x = num(f.gcX), y0 = num(f.gcY0);
    if (!f.gcOn || !pitch || !Number.isInteger(n) || n < 1 || n > 32 || !Number.isFinite(x) || !Number.isFinite(y0)) {
        return [];
    }
    return gcPositions(n, x, y0, pitch, axis);
}

export const formHints = (f: FloorplanForm) => floorplanHints({ ...formToSpec(f), grid_um: FLOORPLAN_GRID_UM });
