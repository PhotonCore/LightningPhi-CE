import * as fs from 'fs';
import * as path from 'path';
import { inject, injectable, named, optional } from '@theia/core/shared/inversify';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { GdsfactoryService } from '../common/gdsfactory-protocol';
import {
    PIC_DIR, PdsBuildResult, PdsDevice, PdsInfo, PdsService, PdsSolver, PdsTask,
    PicSpecEntry, taskFromSpec,
} from '../common/pds-protocol';
import { foldComposites } from '../common/pic-spec';
import { GdsfactoryServiceImpl } from './gdsfactory-service';
import { isolationMode } from './tool-backend/mode';
import { picSpecFiles, readSpecEntry, readTopologies, runSpecSkipReason } from './pic-spec-files';
import { picFlowAvailable, picStale, runPicGdsStage } from './pic-flow';
import { stringifyKeepingFloats } from './py-canonical';
import { DEVICE_NAME, buildParametric, parametricProblem, exists, readDeviceResult, readJson } from './pds-core';
import { PdsBackendExtension } from './pds-extension';
import { buildFloorplan, checkFloorplan, readFloorplan } from './pds-floorplan';
import type { FloorplanBuildOptions, FloorplanSpec } from '../common/pds-floorplan';

/** 装好的产品里没有接入的求解器 */
const NOT_SUPPORTED = 'Not supported in this version';

/**
 * LightningPDS 的后端：读 pic/spec 与 pic/devices，写任务，参数化方法调 gdsfactory 生成版图。
 * 求解后端列表：gdsfactory 参数化现在就能用；其它方法的求解器、缺省任务和器件结果由 PdsBackendExtension 补进。
 */
@injectable()
export class PdsServiceImpl implements PdsService {

    @inject(GdsfactoryService)
    protected readonly gf!: GdsfactoryServiceImpl;

    @inject(ContributionProvider) @named(PdsBackendExtension) @optional()
    protected readonly extensions?: ContributionProvider<PdsBackendExtension>;

    async load(root: string, runId?: string): Promise<PdsInfo> {
        const specs = await this.readSpecs(root, runId);
        const devices = new Map<string, PdsDevice>();
        const devDir = path.join(root, PIC_DIR, 'devices');
        for (const name of await fs.promises.readdir(devDir).catch(() => [] as string[])) {
            const dir = path.join(devDir, name);
            if (!DEVICE_NAME.test(name) || !(await fs.promises.stat(dir)).isDirectory()) {
                continue;
            }
            const d: PdsDevice = { name, dir };
            try {
                d.task = await readJson<PdsTask>(path.join(dir, 'task.json'));
            } catch (e) {
                if (await exists(path.join(dir, 'task.json'))) {
                    d.error = `task.json: ${e instanceof Error ? e.message : e}`;
                }
            }
            d.result = await readDeviceResult(dir, name);
            if (d.task && d.result) {
                const taskText = await fs.promises.readFile(path.join(dir, 'task.json'), 'utf8');
                const st = picStale(taskText, d.task, d.result);
                d.stale = st.stale;
                d.needsFullRerun = st.needsFullRerun || undefined;
            } else {
                d.stale = false;
            }
            devices.set(name, d);
        }
        // spec 里有、还没建任务的器件
        for (const s of specs) {
            for (const cell of s.spec?.cells ?? []) {
                const name = cell.device ?? cell.type;
                if (!devices.has(name) && DEVICE_NAME.test(name)) {
                    devices.set(name, { name, dir: path.join(devDir, name), proposed: this.proposeTask(cell, s.spec!, s.rel) });
                }
            }
        }
        const reason = runId ? await runSpecSkipReason(root, runId) : undefined;
        for (const ext of this.extensionList()) {
            await ext.adjustDevices?.(root, runId, devices);
        }
        return { root, specs, ...(runId && reason ? { specSkipped: { runId, reason } } : {}), devices: [...devices.values()], solvers: this.solvers() };
    }

    async saveTask(root: string, task: PdsTask): Promise<void> {
        if (!DEVICE_NAME.test(task.device)) {
            throw new Error(`bad device name: ${task.device}`);
        }
        const dir = path.join(root, PIC_DIR, 'devices', task.device);
        await fs.promises.mkdir(dir, { recursive: true });
        const file = path.join(dir, 'task.json');
        const old = await fs.promises.readFile(file, 'utf8').catch(() => undefined);
        await fs.promises.writeFile(file, stringifyKeepingFloats(task, old) + '\n');
    }

    floorplanRead(root: string, chip: string) {
        return readFloorplan(root, chip);
    }

    floorplanBuild(root: string, spec: FloorplanSpec, opts?: FloorplanBuildOptions) {
        return buildFloorplan(root, spec, opts);
    }

    floorplanCheck(root: string, chip: string) {
        return checkFloorplan(root, chip);
    }

    async build(root: string, device: string): Promise<PdsBuildResult> {
        if (!DEVICE_NAME.test(device)) {
            return { error: `bad device name: ${device}` };
        }
        const dir = path.join(root, PIC_DIR, 'devices', device);
        let task: PdsTask;
        try {
            task = (await readJson<PdsTask>(path.join(dir, 'task.json')))!;
        } catch (e) {
            return { error: `task.json: ${e instanceof Error ? e.message : e}` };
        }
        const problem = parametricProblem(task);
        if (problem) {
            return { error: problem };
        }
        const out = path.join(dir, 'result');
        // sandbox 模式下 pic 环节的重画入口是平台进程，起不了；走 gdsfactory 通用库
        if (!this.sandboxed() && picFlowAvailable(root, task)) {
            return this.buildViaPicFlow(root, device, dir);
        }
        return buildParametric(this.gf, task, out, device);
    }

    /** accel-dse 的 pic 模板：版图来源是 pic 环节（ring_flow），只重画 GDS，不走 gdsfactory 通用库 */
    protected async buildViaPicFlow(root: string, device: string, dir: string): Promise<PdsBuildResult> {
        const o = await this.runStage(root, device);
        if (!o.ok) {
            return { error: o.error, needsFullRerun: o.needsFullRerun };
        }
        const result = await readDeviceResult(dir, device);
        if (!result) {
            return { error: `The pic flow finished but pic/devices/${device}/result has no GDS.` };
        }
        return { result: { ...result, built: result.layout_redraw?.built ?? result.built } };
    }

    protected runStage(root: string, device: string): ReturnType<typeof runPicGdsStage> {
        return runPicGdsStage(root, device);
    }

    protected async readSpecs(root: string, runId?: string): Promise<PicSpecEntry[]> {
        let topologies: ReturnType<typeof readTopologies> | undefined;
        const lazy = () => topologies ??= readTopologies(root);
        const entries = await Promise.all((await picSpecFiles(root, { runId })).map(f => readSpecEntry(f, lazy)));
        // 设计任务按组合器件（微环）算，不按里面的耦合器 / 直波导原语
        return entries.map(e => {
            if (!e.spec || !e.composites) {
                return e;
            }
            const folded = foldComposites(e.spec.cells, e.counts ?? {}, e.composites);
            return { ...e, spec: { ...e.spec, cells: folded.cells }, counts: folded.counts };
        });
    }

    protected readonly extensionList = (): PdsBackendExtension[] => [...(this.extensions?.getContributions() ?? [])];

    /** 缺省任务：扩展先挑（返回 undefined 表示不管），其余是参数化任务 */
    protected proposeTask(cell: Parameters<typeof taskFromSpec>[0], spec: Parameters<typeof taskFromSpec>[1], rel: string): PdsTask {
        for (const ext of this.extensionList()) {
            const t = ext.proposeTask?.(cell, spec, rel);
            if (t) {
                return t;
            }
        }
        return taskFromSpec(cell, spec, rel);
    }

    protected sandboxed(): boolean {
        return isolationMode() === 'sandbox';
    }

    protected solvers(): PdsSolver[] {
        const gf = this.gf.available();
        const sandboxed = this.sandboxed();
        const own: PdsSolver = { id: 'gdsfactory', label: 'gdsfactory parametric', kind: 'parametric', methods: ['parametric', 'circuit'],
            state: gf ? 'ready' : 'unavailable', detail: gf ? 'Generic PDK templates → GDS' : 'gdsfactory venv not found; run `npm run plugins` in the interface directory' };
        const more = this.extensionList().flatMap(e => e.solvers?.({ sandboxed }) ?? []);
        // sandbox 模式下只有 gdsfactory 走工具后端，扩展带来的求解器一律列为不支持
        return [own, ...more.map((s): PdsSolver => sandboxed ? { ...s, state: 'unsupported', detail: NOT_SUPPORTED } : s)];
    }
}
