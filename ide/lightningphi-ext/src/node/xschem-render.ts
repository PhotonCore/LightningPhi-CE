import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { XschemInstance, XschemView } from '../common/schematic-protocol';
import { chipOf, resolvePdkRoot } from './chips-node';
import { platformBackend } from './tool-backend/sandbox-hooks';
import { ToolBackend } from './tool-backend/types';
import { localExecEnabled } from './local-exec';
import { OUT_DIR, PDK_MOUNT, collectInputs, copyOutputs, hostPath, inPath, removeRun, runSandboxed, sandboxRunId } from './analog-sandbox';

const TIMEOUT_S = 60;

/**
 * 符号库补路径：有的安装（如 Ubuntu 的 xschem 包）默认的 XSCHEM_LIBRARY_PATH 只含 share/xschem/xschem_library/devices 这个目录本身，
 * 而原理图里的实例写的是 `devices/res.sym`，要从它的上一级 share/xschem/xschem_library 才找得到。--tcl 在 xschemrc 之后、载入原理图之前执行，
 * 所以这里把上一级补进路径（目录存在且还不在路径里才补；原理图旁边或 PDK 的 xschemrc 设的路径照旧在前）。
 * 只在本机直跑时加（容器 / 平台工具里的 xschem 和库是镜像自带的一套，命令行照旧）。
 */
export const XSCHEM_LIBRARY_PRELUDE = 'foreach lf_d [list [file join $XSCHEM_SHAREDIR xschem_library]] { if {[file isdirectory $lf_d] && [lsearch -exact [split $XSCHEM_LIBRARY_PATH :] $lf_d] < 0} { append XSCHEM_LIBRARY_PATH :$lf_d } }';

/** xschem 日志里 “Symbol not found: devices/res.sym” 的符号名（去重，保序） */
export function missingSymbols(log: string): string[] {
    return [...new Set([...log.matchAll(/Symbol not found: (\S+)/g)].map(m => m[1]))];
}

/**
 * 用 xschem 把原理图（.sch）导出成 SVG（ P3）。xschem 没有网页版，这里在一次性沙箱容器 U 里跑它的无 X 模式（-x），一个 Tcl 脚本做完：
 * 缩放到全图，按深色、浅色两套配色各导出一份 SVG，列出每个实例的包围盒（换算成 SVG 坐标）和子电路原理图，再导出 SPICE 网表。
 * 原理图和旁边的符号文件只读拷进容器（工作区不挂进去）；产物从 runs/<沙箱 id>/ 拷到工作区的 out/xschem/<名字>-<哈希>/ 下。
 * 符号库按 xschemrc 找：原理图旁边有 xschemrc 就用它，否则用芯片 PDK（chips.json；PDK 目录下的文件按所在 PDK）的 xschemrc，PDK 在容器里是只读的 /pdk/<id>。
 */
export async function renderXschem(file: string, roots: string[], pdkRootIn?: string,
    backend: ToolBackend | undefined = platformBackend()): Promise<XschemView> {
    const pdkRoot = resolvePdkRoot(pdkRootIn);
    const started = Date.now();
    const view: XschemView = { file, width: 0, height: 0, instances: [], log: '', elapsedMs: 0 };
    const done = (extra: Partial<XschemView>): XschemView => ({ ...view, ...extra, elapsedMs: Date.now() - started });
    if (!path.isAbsolute(file) || !fs.existsSync(file)) {
        return done({ error: `not found: ${file}` });
    }
    const root = roots.filter(r => file.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0] ?? roots[0];
    if (!root) {
        return done({ error: 'open a workspace first: the rendered schematic is written under its out/xschem/' });
    }
    const { pdk, rcfile } = await xschemEnv(file, roots, pdkRoot);

    const stem = path.basename(file, '.sch');
    const hash = crypto.createHash('sha1').update(file).digest('hex').slice(0, 8);
    const out = path.join(root, 'out', 'xschem', `${stem}-${hash}`);
    await fs.promises.mkdir(out, { recursive: true });
    for (const f of ['info.txt', 'dark.svg', 'light.svg', `${stem}.spice`]) {
        await fs.promises.rm(path.join(out, f), { force: true });
    }
    const tcl = (s: string) => `{${s.replace(/[{}\\]/g, '\\$&')}}`;
    const script = `
set lf_out ${tcl(OUT_DIR)}
set lf_f [open [file join $lf_out info.txt] w]
proc lf_try {what body} {
    global lf_f
    if {[catch {uplevel #0 $body} err]} { puts $lf_f "ERR\\t$what\\t$err" }
}
lf_try zoom {xschem zoom_full}
puts $lf_f "ORIGIN\\t[xschem get xorigin]\\t[xschem get yorigin]\\t[xschem get zoom]"
lf_try dark {set dark_colorscheme 1; xschem build_colors; xschem print svg [file join $lf_out dark.svg]}
lf_try light {set dark_colorscheme 0; xschem build_colors; xschem print svg [file join $lf_out light.svg]}
set lf_n [xschem get instances]
for {set i 0} {$i < $lf_n} {incr i} {
    if {[catch {
        set bb [xschem instance_bbox $i]
        if {[regexp {Instance: (\\S+) (\\S+) (\\S+) (\\S+)} $bb -> x1 y1 x2 y2]} {
            # get_sch_from_sym 是 xschem 3.4.5 起的命令；更早的版本（如 Ubuntu 24.04 的 3.4.4）没有它，
            # 不能让它把整条实例记录带丢：退回按库路径找同名 .sch（找不到就空，Node 侧再核对文件在不在）
            if {[catch {xschem get_sch_from_sym $i} lf_sch]} {
                if {[catch {abs_sym_path [xschem getprop instance $i cell::name] .sch} lf_sch]} { set lf_sch {} }
            }
            puts $lf_f "INST\\t[xschem getprop instance $i name]\\t[xschem getprop instance $i cell::name]\\t[xschem getprop instance $i cell::type]\\t$x1\\t$y1\\t$x2\\t$y2\\t$lf_sch"
        }
    } err]} { puts $lf_f "ERR\\tinstance $i\\t$err" }
}
set netlist_dir $lf_out
lf_try netlist {xschem set netlist_type spice; xschem netlist}
puts $lf_f DONE
close $lf_f
exit
`;
    // 装好的产品（sandbox 模式）里没有 photonics-tools.sh：交给平台的 xschem_render 工具，脚本是平台那一份（产物同名同格式）
    const run = backend ? await renderViaTool(backend, root, out, file, pdk) : await runXschem(root, out, 'render.tcl', script, file, pdk, rcfile, pdkRoot);
    const code = run.code;
    const log = (await fs.promises.readFile(path.join(out, 'xschem.log'), 'utf8').catch(() => '')).slice(-20000);
    const info = await fs.promises.readFile(path.join(out, 'info.txt'), 'utf8').catch(() => '');
    const errors = info.split('\n').filter(l => l.startsWith('ERR\t')).map(l => l.split('\t').slice(1).join(': '));
    const fullLog = [log.trim(), ...errors].filter(Boolean).join('\n');
    if (run.error) {
        return done({ error: run.error, log: fullLog, pdk, rcfile });
    }
    const missing = missingSymbols(fullLog);
    // 去掉 xschem 画的整张背景（黑 / 白），原理图直接画在 IDE 的背景上
    const readSvg = (name: string) => fs.promises.readFile(path.join(out, name), 'utf8')
        .then(t => t.replace(/<rect class="l0" x="0" y="0" width="[\d.]+" height="[\d.]+"\s*\/>/, ''), () => undefined);
    const svgDark = await readSvg('dark.svg');
    const svgLight = await readSvg('light.svg');
    if (!svgDark && !svgLight) {
        return done({ error: `xschem did not export the schematic (exit ${code})`, log: fullLog, pdk, rcfile });
    }
    const size = /<svg[^>]*\swidth="([\d.]+)"[^>]*\sheight="([\d.]+)"/.exec(svgDark ?? svgLight ?? '');
    const origin = info.split('\n').find(l => l.startsWith('ORIGIN\t'))?.split('\t').slice(1).map(Number);
    const netlist = path.join(out, `${stem}.spice`);
    const netlistLines = fs.existsSync(netlist) ? (await fs.promises.readFile(netlist, 'utf8')).split('\n') : undefined;
    const instances: XschemInstance[] = [];
    if (origin && origin.length === 3 && origin[2]) {
        const [xo, yo, zoom] = origin;
        // xschem 的屏幕坐标：(x + xorigin) / zoom
        const sx = (x: number) => (x + xo) / zoom;
        const sy = (y: number) => (y + yo) / zoom;
        for (const l of info.split('\n').filter(x => x.startsWith('INST\t'))) {
            const [, name, symbol, type, x1, y1, x2, y2, sch] = l.split('\t');
            const lower = name.toLowerCase();
            const idx = netlistLines?.findIndex(t => {
                const first = t.split(/\s+/)[0]?.toLowerCase();
                return first === lower || first === `x${lower}`;
            }) ?? -1;
            // get_sch_from_sym 给的是沙箱里的路径：换回宿主路径，否则下钻永远找不到子电路
            const child = type === 'subcircuit' && sch ? hostPath(sch, root, pdkRoot) : undefined;
            instances.push({
                name, symbol, type,
                x1: sx(Number(x1)), y1: sy(Number(y1)), x2: sx(Number(x2)), y2: sy(Number(y2)),
                sch: child && fs.existsSync(child) && fs.realpathSync(child) !== fs.realpathSync(file) ? child : undefined,
                netlistLine: idx >= 0 ? idx + 1 : undefined,
            });
        }
    }
    return done({
        svgDark, svgLight, width: Number(size?.[1] ?? 1000), height: Number(size?.[2] ?? 700), instances,
        netlist: netlistLines ? netlist : undefined, pdk, rcfile, log: fullLog, ...missing.length ? { missingSymbols: missing } : {},
    });
}

/**
 * 交给沙箱的工作区相对路径：先解开软链接（工作区垫片 out/runs -> ../runs 让 “This design” 给的路径带软链接，沙箱逐级拒绝软链接），
 * 再要求仍在工作区的真实根目录里；出了工作区或不存在返回 undefined
 */
function realRel(root: string, file: string): string | undefined {
    try {
        const rel = path.relative(fs.realpathSync(root), fs.realpathSync(file));
        return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? undefined : rel;
    } catch {
        return undefined;
    }
}

/** tools.sock 的 inputs 上限（tool_manifest.json 的 xschem_render） */
const MAX_TOOL_INPUTS = 32;

/** 经平台工具渲染：带上原理图目录下的符号和子原理图；产物从 runs/<沙箱 id>/ 拷到 out。工作区里的 xschemrc 不带（平台工具不读工作区的 Tcl） */
async function renderViaTool(backend: ToolBackend, root: string, out: string, file: string, pdk: string | undefined): Promise<{ code: number; error?: string }> {
    const schematic = realRel(root, file);
    if (schematic === undefined) {
        return { code: -1, error: `${path.basename(file)} is outside the workspace, so the sandbox cannot see it` };
    }
    const realRoot = fs.realpathSync(root);
    const inputs = (await collectInputs(realRoot, path.dirname(path.join(realRoot, schematic)))).filter(f => /\.(sym|sch)$/.test(f) && f !== schematic).slice(0, MAX_TOOL_INPUTS);
    const runId = sandboxRunId('xschem', file);
    const runDir = path.join(root, 'runs', runId);
    try {
        const r = await backend.call({ name: 'xschem_render', run: runId, params: { schematic, inputs, ...pdk ? { pdk: [pdk] } : {}, wall_s: TIMEOUT_S } });
        await copyOutputs(runDir, out);
        await fs.promises.writeFile(path.join(out, 'xschem.log'), await fs.promises.readFile(path.join(runDir, 'sandbox.stdout.txt'), 'utf8').catch(() => ''));
        return r.status === 'ok' || r.status === 'failed'
            ? { code: r.exit_code ?? -1 }
            : { code: -1, error: r.error ?? `xschem was ${r.status === 'rejected' ? 'refused' : 'stopped'} by the sandbox (${r.status})` };
    } catch (e) {
        return { code: -1, error: `Could not render the schematic: ${e instanceof Error ? e.message : e}` };
    } finally {
        await removeRun(runDir);
    }
}

/** 原理图用哪个 PDK、哪个 xschemrc：PDK 目录里的文件按所在 PDK，工作区里的按 chips.json；原理图旁边有 xschemrc 就用它 */
async function xschemEnv(file: string, roots: string[], pdkRoot: string): Promise<{ pdk?: string; rcfile?: string }> {
    const inPdk = file.startsWith(`${pdkRoot}/`) ? file.slice(pdkRoot.length + 1).split('/')[0] : undefined;
    const pdk = inPdk ?? (await chipOf(roots, file, pdkRoot)).chip?.pdk;
    const local = path.join(path.dirname(file), 'xschemrc');
    const pdkRc = pdk ? path.join(pdkRoot, pdk, 'libs.tech', 'xschem', 'xschemrc') : undefined;
    const rcfile = fs.existsSync(local) ? local : pdkRc && fs.existsSync(pdkRc) ? pdkRc : undefined;
    return { pdk, rcfile };
}

/**
 * 在沙箱容器 U 里跑 xschem 无界面模式（-x），执行 Tcl 脚本；脚本在 out 目录里（先写到工作区，作为输入拷进去），产物和日志从 runs/<沙箱 id>/ 拷回 out。
 * 返回 xschem 的退出码；沙箱起不来 / 拒绝 / 把它杀了时带 error（调用方直接给用户看）
 */
async function runXschem(root: string, out: string, scriptName: string, script: string, file: string, pdk: string | undefined, rcfile: string | undefined, pdkRoot: string): Promise<{ code: number; error?: string }> {
    await fs.promises.writeFile(path.join(out, scriptName), script);
    const outside = { code: -1, error: `${path.basename(file)} is outside the workspace and the PDK directory, so the sandbox cannot see it` };
    const scriptRel = realRel(root, path.join(out, scriptName));
    const inPdk = file.startsWith(`${pdkRoot}/`);
    const fileRel = inPdk ? undefined : realRel(root, file);
    const rcRel = rcfile && !rcfile.startsWith(`${pdkRoot}/`) ? realRel(root, rcfile) : undefined;
    if (scriptRel === undefined || !inPdk && fileRel === undefined) {
        return outside;
    }
    if (rcfile && !rcfile.startsWith(`${pdkRoot}/`) && rcRel === undefined) {
        return { code: -1, error: `the xschemrc next to ${path.basename(file)} points outside the workspace, so the sandbox cannot see it` };
    }
    const inputs = new Set<string>([scriptRel]);
    if (fileRel !== undefined) {
        const realRoot = fs.realpathSync(root);
        for (const f of await collectInputs(realRoot, path.dirname(path.join(realRoot, fileRel)))) {
            inputs.add(f);
        }
        inputs.add(fileRel);
    }
    if (rcRel !== undefined) {
        inputs.add(rcRel);
    }
    // PDK 里的文件 / xschemrc 按容器里的只读挂载 /pdk/<id> 的路径给；工作区里的在 /work/in/<相对路径>
    const pdkPath = (f: string): string => `${PDK_MOUNT}/${f.slice(pdkRoot.length + 1)}`;
    const fileCtr = fileRel === undefined ? pdkPath(file) : inPath(fileRel);
    const rcCtr = rcfile ? rcRel === undefined ? pdkPath(rcfile) : inPath(rcRel) : undefined;
    const filePdk = inPdk ? file.slice(pdkRoot.length + 1).split('/')[0] : undefined;
    const pdks = [...new Set([pdk, filePdk].filter((p): p is string => !!p))];
    const runId = sandboxRunId('xschem', file);
    const argv = ['xschem', '-x', '-q', ...rcCtr ? ['--rcfile', rcCtr] : [], ...localExecEnabled(root) ? ['--tcl', XSCHEM_LIBRARY_PRELUDE] : [], '--script', inPath(scriptRel), fileCtr];
    const r = await runSandboxed({ workspace: root, runId, inputs: [...inputs], pdks, argv, wallS: TIMEOUT_S, pdkRoot, translate: [scriptRel] }, 'xschem');
    await copyOutputs(r.runDir, out);
    await fs.promises.writeFile(path.join(out, 'xschem.log'), await fs.promises.readFile(path.join(r.runDir, 'sandbox.stdout.txt'), 'utf8').catch(() => ''));
    await removeRun(r.runDir);
    return r.status === 'unavailable' || r.status === 'refused' || r.status === 'killed' ? { code: -1, error: r.message } : { code: r.exitCode };
}

/**
 * 把原理图测试平台导出成 SPICE 网表：xschem 无界面模式，网表写到 out 目录（<名字>.spice）。
 * 符号库和 PDK 的找法和查看器一样（xschemEnv）
 */
export async function netlistXschem(file: string, out: string, roots: string[], pdkRootIn?: string): Promise<{ netlist?: string; pdk?: string; log: string; error?: string }> {
    const pdkRoot = resolvePdkRoot(pdkRootIn);
    const { pdk, rcfile } = await xschemEnv(file, roots, pdkRoot);
    await fs.promises.mkdir(out, { recursive: true });
    const stem = path.basename(file, '.sch');
    const tcl = (s: string) => `{${s.replace(/[{}\\]/g, '\\$&')}}`;
    const script = `
set netlist_dir ${tcl(OUT_DIR)}
if {[catch {xschem set netlist_type spice; xschem netlist} err]} { puts stderr "netlist failed: $err" }
exit
`;
    const root = roots.filter(r => file.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0] ?? roots[0];
    if (!root) {
        return { pdk, log: '', error: 'open a workspace first' };
    }
    const run = await runXschem(root, out, 'netlist.tcl', script, file, pdk, rcfile, pdkRoot);
    const log = (await fs.promises.readFile(path.join(out, 'xschem.log'), 'utf8').catch(() => '')).slice(-20000).trim();
    if (run.error) {
        return { pdk, log, error: run.error };
    }
    const netlist = path.join(out, `${stem}.spice`);
    if (!fs.existsSync(netlist)) {
        return { pdk, log, error: `xschem did not write a netlist for ${path.basename(file)}${log ? `: ${log.split('\n').slice(-3).join(' ')}` : ''}` };
    }
    return { netlist, pdk, log };
}
