import * as fs from 'fs';
import * as path from 'path';
import { RingFlowCheck, RingFlowViolation } from '../common/layout-protocol';
import { PIC_FLOW_TEMPLATES } from './pic-flow';

/**
 * pic 模板（ring_filter / ring_modulator）的 GDS：`.../pic/devices/<dev>/result/<名字>.gds`，且 `<dev>/task.json` 的 template 是 pic 环节支持的。
 * 不是这种 GDS 返回 undefined；是，就读旁边 `<名字>.json` 的 layout_redraw（`--stage gds` 重画时 ring_flow 自带检查的记录），没有记录就是未检查。
 */
export async function readRingFlowCheck(gds: string): Promise<RingFlowCheck | undefined> {
    const resultDir = path.dirname(gds);
    const deviceDir = path.dirname(resultDir);
    if (path.basename(resultDir) !== 'result' || path.basename(path.dirname(deviceDir)) !== 'devices' || !/\.gds$/i.test(gds)) {
        return undefined;
    }
    const task = await readJson(path.join(deviceDir, 'task.json'));
    if (typeof task?.template !== 'string' || !PIC_FLOW_TEMPLATES.has(task.template)) {
        return undefined;
    }
    const json = path.join(resultDir, `${path.basename(gds).replace(/\.gds$/i, '')}.json`);
    const redraw = (await readJson(json))?.layout_redraw;
    if (!isRecord(redraw) || !Number.isInteger(redraw.drc_violations) || (redraw.drc_violations as number) < 0) {
        return { state: 'unchecked', json };
    }
    const check: RingFlowCheck = { state: 'checked', json, total: redraw.drc_violations as number };
    if (typeof redraw.built === 'string') {
        check.at = redraw.built;
    }
    if (Array.isArray(redraw.violations)) {
        check.violations = redraw.violations.filter(isRecord).map((v): RingFlowViolation => ({
            layer: typeof v.layer === 'string' ? v.layer : undefined,
            rule: typeof v.rule === 'string' ? v.rule : undefined,
            minNm: typeof v.min_nm === 'number' ? v.min_nm : undefined,
            count: typeof v.count === 'number' ? v.count : 0,
        }));
    }
    return check;
}

function isRecord(x: unknown): x is Record<string, unknown> {
    return typeof x === 'object' && x !== null && !Array.isArray(x);
}

async function readJson(file: string): Promise<Record<string, unknown> | undefined> {
    try {
        const v: unknown = JSON.parse(await fs.promises.readFile(file, 'utf8'));
        return isRecord(v) ? v : undefined;
    } catch {
        return undefined;
    }
}
