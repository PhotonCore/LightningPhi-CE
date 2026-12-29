import * as fs from 'fs';
import * as path from 'path';
import { GfBuildResult } from '../common/gdsfactory-protocol';
import { PdsBuildResult, PdsResult, PdsTask } from '../common/pds-protocol';

export const readJson = async <T>(file: string): Promise<T | undefined> => JSON.parse(await fs.promises.readFile(file, 'utf8')) as T;
export const exists = (p: string) => fs.promises.access(p).then(() => true, () => false);

/**
 * LightningPDS 的无 DI 核心：参数化任务 → gdsfactory → GDS + 结果说明。
 * 界面里的 PdsServiceImpl 和命令行 pds-cli 共用这一份，不依赖 Theia / inversify。
 */
export const DEVICE_NAME = /^[A-Za-z][\w.-]*$/;

/** 只要能 build 的最小接口（GdsfactoryServiceImpl 与 GdsfactoryRunner 都满足） */
export interface GfBuilder {
    build(name: string, params: { [name: string]: unknown }, outDir: string, stem?: string): Promise<GfBuildResult>;
}

/** 参数化任务是否可生成；不可以时给出原因（界面与命令行用同一句） */
export function parametricProblem(task: PdsTask): string | undefined {
    if (task.method !== 'parametric' || !task.template) {
        return `"Generate" is for parametric templates; this task has no template or uses another method.`;
    }
    return undefined;
}

/** 用 gdsfactory 按任务生成版图，写到 outDir（绝对路径），并在旁边写 <device>.json 说明（路径用相对的） */
export async function buildParametric(gf: GfBuilder, task: PdsTask, outDir: string, stem: string = task.device): Promise<PdsBuildResult> {
    const problem = parametricProblem(task);
    if (problem) {
        return { error: problem };
    }
    const r = await gf.build(task.template!, task.params ?? {}, outDir, stem);
    if (r.error || !r.gds) {
        return { error: r.error ?? 'gdsfactory produced no GDS' };
    }
    const result: PdsResult = {
        gds: r.gds, lyp: r.lyp, bbox: r.bbox, ports: r.ports, built: new Date().toISOString(),
        method: task.method, template: task.template, params: task.params ?? {},
    };
    // 结果的说明和 GDS 放一起（路径写相对的，仓库搬了也能用）
    const meta = { ...result, gds: path.basename(r.gds), lyp: r.lyp ? path.basename(r.lyp) : undefined };
    await fs.promises.writeFile(path.join(outDir, `${stem}.json`), JSON.stringify(meta, undefined, 2) + '\n');
    return { result };
}

/** 读 <dir>/result/ 里的器件结果：优先读说明文件 <name>.json；没有说明文件时只有 GDS 也认 */
export async function readDeviceResult(dir: string, name: string): Promise<PdsResult | undefined> {
    const out = path.join(dir, 'result');
    try {
        const meta = await readJson<PdsResult>(path.join(out, `${name}.json`));
        if (meta?.gds && await exists(path.join(out, meta.gds))) {
            return { ...meta, gds: path.join(out, meta.gds), lyp: meta.lyp ? path.join(out, meta.lyp) : undefined,
                model: meta.model && await exists(path.join(out, meta.model)) ? path.join(out, meta.model) : undefined };
        }
    } catch {
        // 没有说明文件：只有 GDS 也认
    }
    const gds = path.join(out, `${name}.gds`);
    if (await exists(gds)) {
        const lyp = path.join(out, `${name}.lyp`);
        return { gds, lyp: await exists(lyp) ? lyp : undefined };
    }
    return undefined;
}
