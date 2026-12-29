import { execFile } from './tool-backend/process-runner';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { GLAYOUT_PDKS, GdsfactoryService, GfBuildResult, GfLibrary, PdkBuildResult, PdkPcellLibrary, PdkWithPcells } from '../common/gdsfactory-protocol';
import { PDKS } from '../common/chips';
import { readChips, resolvePdkRoot } from './chips-node';
import { isolationMode } from './tool-backend/mode';
import { ToolBackend } from './tool-backend/types';
import { OUT_DIR, PDK_MOUNT, SandboxRequest, collectInputs, copyOutputs, inPath, removeRun, runSandboxed, sandboxRunId } from './analog-sandbox';

const SANDBOX_WALL_S = 5 * 60;
/** tools.sock 的 python 工具要读的脚本和请求放这里（工作区相对路径），调用完即删 */
const GF_WORK = path.join('out', 'gdsfactory-sandbox');

/**
 * gdsfactory 器件库：调用 ui/scripts/gf_lib.py，跑在单独的 vendor/gdsfactory-venv 里
 * （gdsfactory 依赖多，不和 kweb 的环境混；可用 LF_GDSFACTORY_PYTHON 指定别的 python）。
 */
@injectable()
export class GdsfactoryServiceImpl implements GdsfactoryService {

    protected readonly python = process.env.LF_GDSFACTORY_PYTHON
        ?? path.resolve(process.cwd(), '..', 'vendor', 'gdsfactory-venv', 'bin', 'python');
    protected readonly script = path.resolve(process.cwd(), '..', 'scripts', 'gf_lib.py');
    protected cached: Promise<GfLibrary> | undefined;
    /** sandbox 模式（装好的产品）：S 里没有 gdsfactory，经 tools.sock 的 python 工具在一次性容器 U 里跑 gf_lib.py */
    @inject(ToolBackend) @optional()
    protected readonly toolBackend?: ToolBackend;
    /** PDK 的 PCell 库：scripts/pdk_pcells.py，在沙箱（一次性加固容器）里跑 */
    protected readonly pcellScript = path.resolve(process.cwd(), '..', 'scripts', 'pdk_pcells.py');
    protected pdkCache = new Map<string, Promise<PdkPcellLibrary>>();
    /** gLayout 模拟单元库：scripts/glayout_cells.py，在沙箱里用 vendor/glayout-venv 跑（scripts/install-glayout.sh；venv 只读挂进去） */
    protected readonly glayoutPython = process.env.LF_GLAYOUT_PYTHON
        ?? path.resolve(process.cwd(), '..', 'vendor', 'glayout-venv', 'bin', 'python');
    protected readonly glayoutScript = path.resolve(process.cwd(), '..', 'scripts', 'glayout_cells.py');
    protected analogCache = new Map<string, Promise<PdkPcellLibrary>>();

    library(): Promise<GfLibrary> {
        if (!this.cached) {
            const cells = this.sandboxed()
                ? this.viaTools({ cmd: 'list' }, result => result as GfLibrary['cells'])
                : this.run(['list']).then(out => JSON.parse(out) as GfLibrary['cells']);
            this.cached = cells.then(
                list => ({ cells: list }),
                e => {
                    this.cached = undefined;
                    return { cells: [], error: e.message };
                });
        }
        return this.cached;
    }

    async build(name: string, params: { [name: string]: unknown }, outDir: string, stem?: string): Promise<GfBuildResult> {
        if (!/^[A-Za-z_]\w*$/.test(name) || !path.isAbsolute(outDir) || (stem !== undefined && !/^[\w.-]+$/.test(stem))) {
            return { error: 'bad component name, output directory or file name' };
        }
        try {
            if (this.sandboxed()) {
                return await this.viaTools({ cmd: 'build', name, params: params ?? {}, stem }, async (result, runDir) => {
                    const r = result as GfBuildResult;
                    const names = [r.gds, r.lyp].filter((n): n is string => !!n && path.basename(n) === n);
                    const copied = await copyOutputs(runDir, outDir, names);
                    if (!r.gds || !copied.includes(r.gds)) {
                        throw new Error('The layout tool produced no GDS.');
                    }
                    return { ...r, gds: path.join(outDir, r.gds), lyp: r.lyp && copied.includes(r.lyp) ? path.join(outDir, r.lyp) : undefined };
                });
            }
            return JSON.parse(await this.run(['build', name, JSON.stringify(params ?? {}), outDir, ...(stem ? [stem] : [])]));
        } catch (e) {
            return { error: e instanceof Error ? e.message : String(e) };
        }
    }

    async pdksWithPcells(roots: string[], pdkRootIn?: string): Promise<PdkWithPcells[]> {
        const pdkRoot = resolvePdkRoot(pdkRootIn);
        const chips = (await Promise.all(roots.map(r => readChips(r)))).flatMap(c => c.config?.chips ?? []);
        return Object.entries(PDKS).filter(([name, info]) => info.pcells && fs.existsSync(path.join(pdkRoot, name)))
            .map(([name, info]) => ({ pdk: name, label: info.label, chips: chips.filter(c => c.pdk === name).map(c => c.name) }));
    }

    pdkLibrary(pdk: string, pdkRootIn?: string): Promise<PdkPcellLibrary> {
        const pdkRoot = resolvePdkRoot(pdkRootIn);
        const key = `${pdkRoot}\u0000${pdk}`;
        let cached = this.pdkCache.get(key);
        if (!cached) {
            cached = this.inContainer(['list', pdkRoot, pdk], pdk).then(out => {
                const data = JSON.parse(out) as { libraries: Array<{ name: string; cells: Array<{ name: string; params: PdkPcellLibrary['cells'][number]['params'] }> }>; notes: string[] };
                return { pdk, notes: data.notes, cells: data.libraries.flatMap(l => l.cells.map(c => ({ lib: l.name, ...c }))) };
            }, e => {
                this.pdkCache.delete(key);
                return { pdk, cells: [], notes: [], error: e instanceof Error ? e.message : String(e) };
            });
            this.pdkCache.set(key, cached);
        }
        return cached;
    }

    /**
     * 生成的版图放哪：用这个 PDK 的芯片的目录下（glob 里第一个通配符之前的部分）的 sub/，这样就归那颗芯片，能直接 DRC / LVS；
     * 没有芯片用它时放在工作区的 out/layout/<pdk>/
     */
    protected async chipDir(roots: string[], pdk: string, sub: string): Promise<{ dir?: string; chip?: string }> {
        for (const root of roots) {
            const def = (await readChips(root)).config?.chips.find(c => c.pdk === pdk);
            const base = def?.paths[0]?.split(/[*?[]/)[0].replace(/\/+$/, '');
            if (def && base !== undefined) {
                return { dir: path.join(root, base, sub), chip: def.name };
            }
        }
        return { dir: roots[0] ? path.join(roots[0], 'out', 'layout', pdk) : undefined };
    }

    async pdkBuild(roots: string[], pdk: string, lib: string, cell: string, params: { [name: string]: unknown }, pdkRootIn?: string): Promise<PdkBuildResult> {
        const pdkRoot = resolvePdkRoot(pdkRootIn);
        if (!PDKS[pdk]?.pcells || !/^[\w.$-]+$/.test(lib) || !/^[\w.$-]+$/.test(cell)) {
            return { error: 'bad PDK, library or cell name' };
        }
        const { dir, chip } = await this.chipDir(roots, pdk, 'pcells');
        if (!dir) {
            return { error: 'open a workspace first' };
        }
        const hash = Object.keys(params).length ? `_${crypto.createHash('sha1').update(JSON.stringify(params)).digest('hex').slice(0, 8)}` : '';
        const gds = path.join(dir, `${cell}${hash}.gds`);
        try {
            const r = JSON.parse(await this.inContainer(['build', pdkRoot, pdk, lib, cell, JSON.stringify(params ?? {}), gds], pdk)) as GfBuildResult;
            const lyp = PDKS[pdk].lyp ? path.join(pdkRoot, PDKS[pdk].lyp!) : undefined;
            return { ...r, lyp: lyp && fs.existsSync(lyp) ? lyp : undefined, chip };
        } catch (e) {
            return { error: e instanceof Error ? e.message : String(e) };
        }
    }

    async analogPdks(roots: string[], pdkRootIn?: string): Promise<PdkWithPcells[]> {
        const pdkRoot = resolvePdkRoot(pdkRootIn);
        if (!fs.existsSync(this.glayoutPython)) {
            return [];
        }
        return (await this.pdksWithPcells(roots, pdkRoot)).filter(p => GLAYOUT_PDKS.includes(p.pdk));
    }

    analogLibrary(pdk: string, pdkRootIn?: string): Promise<PdkPcellLibrary> {
        const pdkRoot = resolvePdkRoot(pdkRootIn);
        const key = `${pdkRoot}\u0000${pdk}`;
        let cached = this.analogCache.get(key);
        if (!cached) {
            cached = this.inGlayout(['list', pdk], pdkRoot, pdk).then(out => {
                const data = JSON.parse(out) as { cells: PdkPcellLibrary['cells']; notes: string[] };
                return { pdk, cells: data.cells, notes: data.notes };
            }, e => {
                this.analogCache.delete(key);
                return { pdk, cells: [], notes: [], error: e instanceof Error ? e.message : String(e) };
            });
            this.analogCache.set(key, cached);
        }
        return cached;
    }

    async analogBuild(roots: string[], pdk: string, cell: string, params: { [name: string]: unknown }, pdkRootIn?: string): Promise<PdkBuildResult> {
        const pdkRoot = resolvePdkRoot(pdkRootIn);
        if (!GLAYOUT_PDKS.includes(pdk) || !/^\w+$/.test(cell)) {
            return { error: 'bad PDK or cell name' };
        }
        const { dir, chip } = await this.chipDir(roots, pdk, 'acells');
        if (!dir) {
            return { error: 'open a workspace first' };
        }
        // 文件名即顶层单元名，也是 LVS 参考网表的子电路名；改过参数的带上参数的哈希
        const hash = Object.keys(params).length ? `_${crypto.createHash('sha1').update(JSON.stringify(params)).digest('hex').slice(0, 8)}` : '';
        const gds = path.join(dir, `${cell}${hash}.gds`);
        try {
            const r = JSON.parse(await this.inGlayout(['build', pdk, cell, JSON.stringify(params ?? {}), gds], pdkRoot, pdk)) as PdkBuildResult;
            const lyp = PDKS[pdk]?.lyp ? path.join(pdkRoot, PDKS[pdk].lyp!) : undefined;
            return { ...r, lyp: lyp && fs.existsSync(lyp) ? lyp : undefined, chip };
        } catch (e) {
            return { error: e instanceof Error ? e.message : String(e) };
        }
    }

    /**
     * 在沙箱里用 gLayout 的 venv 跑 glayout_cells.py。venv 和它的 Python（uv 装的，venv 里是绝对路径软链接）按原路径只读挂进去，
     * PDK 用 --pdk 只读挂在 /pdk（PDK_ROOT=/pdk）；容器的环境里没有 PYTHONPATH，不需要再清
     */
    protected async inGlayout(args: string[], _pdkRoot: string, pdk: string): Promise<string> {
        if (!fs.existsSync(this.glayoutPython)) {
            throw new Error(`gLayout is not installed (${this.glayoutPython}). Run scripts/install-glayout.sh in the interface directory.`);
        }
        const venv = await fs.promises.realpath(path.resolve(path.dirname(this.glayoutPython), '..'));
        const pyHome = await fs.promises.realpath(path.join(venv, 'bin', 'python')).catch(() => undefined);
        const uvRoot = pyHome?.split(path.sep).reduce<string[]>((acc, seg, i, all) => acc.length || seg !== '.uv-python' ? acc : all.slice(0, i + 1), []);
        const roMounts = [venv, ...uvRoot?.length ? [uvRoot.join(path.sep)] : []];
        return this.inSandbox(path.join(venv, 'bin', 'python'), this.glayoutScript, args, pdk, roMounts, true);
    }

    /**
     * 在沙箱里跑 pdk_pcells.py（PDK 自带的 PCell 库）：有的 PCell 会在当前目录写临时文件，沙箱的当前目录（/work/out）是可写的。
     * 结果是 stdout 的最后一行（PDK 的库加载时自己也会打印东西）
     */
    protected inContainer(args: string[], pdk: string): Promise<string> {
        return this.inSandbox('python3', this.pcellScript, args, pdk, [], false);
    }

    /** 沙箱的工作区：只放受信的脚本副本和 runs/<id>/（不是用户的工作区，用户的工作区一个字节也不进容器） */
    protected async sandboxWorkspace(): Promise<string> {
        const root = process.env.LF_SANDBOX_WORKSPACE ?? path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache'), 'lightningphi', 'sandbox-ws');
        await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
        return fs.promises.realpath(root);
    }

    /** 把受信的脚本（和 glayout_cells.py 旁边的 glayout/ 目录）复制到沙箱工作区的 scripts/ 下，内容不变就不重写 */
    protected async stageScripts(ws: string): Promise<void> {
        const scripts = path.dirname(this.pcellScript);
        const files = ['pdk_pcells.py', 'glayout_cells.py', ...(await fs.promises.readdir(path.join(scripts, 'glayout')).catch(() => [] as string[])).filter(f => f.endsWith('.py')).map(f => path.join('glayout', f))];
        for (const f of files) {
            const dest = path.join(ws, 'scripts', f);
            const text = await fs.promises.readFile(path.join(scripts, f)).catch(() => undefined);
            if (text !== undefined && !(await fs.promises.readFile(dest).catch(() => undefined))?.equals(text)) {
                await fs.promises.mkdir(path.dirname(dest), { recursive: true });
                await fs.promises.writeFile(dest, text);
            }
        }
    }

    /**
     * 沙箱里跑一个 Python 脚本，结果是 stdout 的最后一行 JSON。参数里的输出路径（build 的最后一个参数）改成容器里的 /work/out/<文件名>，
     * 跑完把以它的文件名（去掉扩展名）开头的产物拷到原来的目录，返回的 JSON 里的路径也改回宿主路径
     */
    protected async inSandbox(python: string, script: string, args: string[], pdk: string, roMounts: string[], isGlayout: boolean): Promise<string> {
        const ws = await this.sandboxWorkspace();
        await this.stageScripts(ws);
        const building = args[0] === 'build';
        const outGds = building ? args[args.length - 1] : undefined;
        const stem = outGds ? path.basename(outGds).replace(/\.gds$/, '') : undefined;
        const inArgs = args.map(a => a === outGds ? `${OUT_DIR}/${path.basename(a)}` : a)
            .map((a, i) => !isGlayout && i === 1 ? PDK_MOUNT : a);
        const scriptRel = path.join('scripts', path.basename(script));
        const req: SandboxRequest = {
            workspace: ws, runId: sandboxRunId(isGlayout ? 'glayout' : 'pcell', `${args.join(' ')}`),
            inputs: await collectInputs(ws, path.join(ws, 'scripts')), pdks: [pdk], roMounts: roMounts.length ? roMounts : undefined,
            // 镜像里的 PYTHONPATH 指向系统 Python 3.12，venv 的 3.11 会因此装载错标准库
            argv: [...isGlayout ? ['env', '-u', 'PYTHONPATH', '-u', 'PYTHONHOME'] : [], python, inPath(scriptRel), ...inArgs], wallS: SANDBOX_WALL_S,
        };
        const run = await runSandboxed(req, `the ${isGlayout ? 'gLayout' : 'PDK PCell'} library`);
        try {
            const log = await fs.promises.readFile(path.join(run.runDir, 'sandbox.stdout.txt'), 'utf8').catch(() => run.stdout);
            // gLayout 的 rich / colorama 在日志里给 JSON 行前面加了终端转义
            const last = (log.trim().split('\n').pop() ?? '').replace(/\x1b\[[0-9;]*m/g, '');
            if (run.status !== 'ok' || !last.startsWith('{')) {
                const why = (run.status === 'ok' || run.status === 'failed' ? `${log}\n${run.stderr}` : run.message).trim().split('\n').filter(l => l && !l.startsWith('[INFO]') && !/Warning/.test(l)).pop();
                throw new Error(run.status === 'killed' || run.status === 'refused' || run.status === 'unavailable' ? run.message : why || 'no output');
            }
            if (!outGds || !stem) {
                return last;
            }
            const names = (await fs.promises.readdir(run.runDir)).filter(f => f.startsWith(`${stem}.`));
            await copyOutputs(run.runDir, path.dirname(outGds), names);
            const outDir = path.dirname(outGds);
            return JSON.stringify(JSON.parse(last, (_k, v) => typeof v === 'string' && v.startsWith(`${OUT_DIR}/`) ? path.join(outDir, v.slice(OUT_DIR.length + 1)) : v));
        } finally {
            await removeRun(run.runDir);
        }
    }

    /** 本机：gdsfactory 的 Python 是否在；sandbox：由平台工具提供（工具不可用时调用时报原因） */
    available(): boolean {
        return this.sandboxed() || fs.existsSync(this.python);
    }

    protected sandboxed(): boolean {
        return this.toolBackend?.mode === 'sandbox' || isolationMode() === 'sandbox';
    }

    /** 经 tools.sock 跑一次 gf_lib.py request；collect 在 runs/<run>/ 还在时读产物 */
    protected async viaTools<T>(request: object, collect: (result: unknown, runDir: string) => T | Promise<T>): Promise<T> {
        const root = process.env.LF_WORKSPACE || process.env.EPDA_WORKSPACE;
        if (!this.toolBackend || !root) {
            throw new Error('The platform layout tool is not available in this session.');
        }
        const run = sandboxRunId('gf', JSON.stringify(request));
        const work = path.join(root, GF_WORK, run);
        const runDir = path.join(root, 'runs', run);
        try {
            await fs.promises.mkdir(work, { recursive: true });
            await fs.promises.copyFile(this.script, path.join(work, 'gf_lib.py'));
            await fs.promises.writeFile(path.join(work, 'request.json'), JSON.stringify(request), { flag: 'wx' });
            const rel = (name: string) => path.join(GF_WORK, run, name).split(path.sep).join('/');
            const r = await this.toolBackend.call({
                name: 'python', run,
                params: { script: rel('gf_lib.py'), inputs: [rel('request.json')], args: ['request', inPath(rel('request.json'))], wall_s: SANDBOX_WALL_S },
            });
            if (r.status !== 'ok') {
                const log = await fs.promises.readFile(path.join(runDir, 'sandbox.stdout.txt'), 'utf8').catch(() => '');
                const why = log.trim().split('\n').filter(l => l && !/Warning/.test(l)).pop() ?? r.error;
                throw new Error(`The layout tool ${r.status}${why ? `: ${why}` : ''}`);
            }
            return await collect(JSON.parse(await fs.promises.readFile(path.join(runDir, 'result.json'), 'utf8')), runDir);
        } finally {
            await removeRun(work);
            await removeRun(runDir);
        }
    }

    protected run(args: string[]): Promise<string> {
        if (!fs.existsSync(this.python)) {
            return Promise.reject(new Error(`gdsfactory Python not found at ${this.python}. Run \`npm run plugins\` in the interface directory.`));
        }
        return new Promise((resolve, reject) => {
            execFile(this.python, [this.script, ...args], { maxBuffer: 64 << 20, timeout: 5 * 60 * 1000 }, (err, stdout, stderr) => {
                if (err) {
                    // Python 的异常最后一行最有用
                    const last = stderr.trim().split('\n').filter(l => !/Warning/.test(l)).pop();
                    reject(new Error(last || err.message));
                } else {
                    resolve(stdout.trim().split('\n').pop() ?? '');
                }
            });
        });
    }
}
