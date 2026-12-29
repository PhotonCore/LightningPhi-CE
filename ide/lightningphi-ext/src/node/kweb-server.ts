import { ChildProcess, spawnImagePython } from './tool-backend/process-runner';
import { ToolBackend } from './tool-backend/types';
import { insideWorkspace, kwebGuardScript, sandboxDrc, sandboxLvs, sandboxWorkspace } from './layout-sandbox';
import { isolationMode } from './tool-backend/mode';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { inject, injectable } from '@theia/core/shared/inversify';
import * as express from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import * as httpProxy from 'http-proxy';
import { readRingFlowCheck } from './pic-layout-check';
import { ChipContextReport, DrcSummary, LAYOUT_BASE_PATH, LayoutFile, LayoutServerStatus, LayoutService, LvsCircuit, LvsSummary, isLayoutPath } from '../common/layout-protocol';
import { WorkspaceIndexServiceImpl } from './workspace-index-service';
import { chipContexts, chipOf, resolvePdkRoot } from './chips-node';
import { loadCapabilities, servicePdks } from './process-service';
import { renderXschem } from './xschem-render';
import { OUT_DIR, PDK_MOUNT, copyOutputs, inPath, inputFile, removeRun, runSandboxed, sandboxRunId } from './analog-sandbox';
import { readSiepicDrc } from './siepic-drc-check';
import { SIEPIC_PDK } from '../common/siepic-result';
import { PDK_MIN_KLAYOUT, drcFailureMessage, installedKlayoutVersion, klayoutTooOldMessage, versionLess } from './klayout-version';
import { localExecEnabled } from './local-exec';

/** 沙箱容器 U 的墙钟上限是 600 s（调用方只能收紧），所以 DRC / LVS 最长 10 分钟 */
const DRC_TIMEOUT_MS = 10 * 60 * 1000;
const LVS_TIMEOUT_MS = 10 * 60 * 1000;
/** 把 .lvsdb 整理成不匹配列表和标记库（跟 LVS 一起在沙箱容器里跑，要 klayout Python 模块） */
const LVS_REPORT_SCRIPT = path.resolve(process.cwd(), '..', 'scripts', 'lvs_report.py');
const LVS_SHIM_SCRIPT = path.resolve(process.cwd(), '..', 'scripts', 'lvs_pdk_shim.py');
const stemOf = (file: string) => file.replace(/\.(gds2?|gdsii|gds\.gz|oas|oasis)$/i, '');

/** 列版图文件时最多看这么多目录、这么久 */

/**
 * kweb（gdsfactory 的 KLayout 网页版查看器，MIT；渲染用 klayout Python 模块，GPL-3.0，独立进程）：
 * 第一次用到时在 127.0.0.1 的空闲端口启动，IDE 后端把 /lightningflow/layout/**（含 websocket）转发过去，
 * 与 IDE 同源。uvicorn 带 --root-path，kweb 生成的静态资源与 websocket 地址都落在这个前缀下。
 * 虚拟环境在 ui/vendor/kweb-venv（`npm run plugins`；S 镜像里是 /opt/app/vendor/kweb-venv），本机模式可用 LF_KWEB_PYTHON 指定别的 python。
 * sandbox 模式下只读工作区里的文件，DRC / LVS 走 tools.sock（layout-sandbox.ts）。
 */
@injectable()
export class KwebServer implements BackendApplicationContribution, LayoutService {

    @inject(WorkspaceIndexServiceImpl)
    protected readonly index!: WorkspaceIndexServiceImpl;

    @inject(ToolBackend)
    protected readonly tools!: ToolBackend;

    protected readonly python = (isolationMode() === 'sandbox' ? undefined : process.env.LF_KWEB_PYTHON)
        ?? path.resolve(process.cwd(), '..', 'vendor', 'kweb-venv', 'bin', 'python');

    protected child: ChildProcess | undefined;
    protected port: number | undefined;
    protected starting: Promise<LayoutServerStatus> | undefined;
    protected status: LayoutServerStatus = { state: 'stopped' };
    protected readonly proxy = httpProxy.createProxyServer({ ws: true, xfwd: false });

    constructor() {
        this.proxy.on('error', (err, _req, res) => {
            if (res instanceof http.ServerResponse && !res.headersSent) {
                res.writeHead(502, { 'Content-Type': 'text/plain' }).end(`kweb: ${err.message}`);
            } else if (res instanceof net.Socket) {
                res.destroy();
            }
        });
        process.on('exit', () => this.child?.kill());
    }

    configure(app: express.Application): void {
        // app.use 挂载后 req.url 已经去掉前缀，正好对上 uvicorn 的 --root-path
        app.use(LAYOUT_BASE_PATH, async (req, res) => {
            if (req.path === '/view') {
                const file = typeof req.query.file === 'string' ? req.query.file : '';
                const lyp = typeof req.query.layer_props === 'string' ? req.query.layer_props : undefined;
                const rdb = typeof req.query.rdb === 'string' ? req.query.rdb : undefined;
                if (!path.isAbsolute(file) || !isLayoutPath(file) || (lyp && !(path.isAbsolute(lyp) && lyp.endsWith('.lyp')))
                    || (rdb && !(path.isAbsolute(rdb) && /\.(lyrdb|rdb)$/.test(rdb)))) {
                    res.status(400).send('expected an absolute path to a .gds / .oas file (and optionally a .lyp and a .lyrdb)');
                    return;
                }
                if (isolationMode() === 'sandbox' && [file, lyp, rdb].some(f => f !== undefined && !insideWorkspace(f))) {
                    res.status(403).send('only files in the workspace can be viewed');
                    return;
                }
            }
            const status = await this.ensureServer();
            if (status.state !== 'ready') {
                res.status(503).type('text/plain').send(`kweb is not available: ${status.message ?? status.state}`);
                return;
            }
            this.proxy.web(req, res, { target: `http://127.0.0.1:${this.port}` });
        });
    }

    onStart(server: http.Server): void {
        // 只接自己前缀下的 websocket；Theia 自己的 websocket 由它自己的 upgrade 监听处理
        server.on('upgrade', async (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
            if (!req.url?.startsWith(`${LAYOUT_BASE_PATH}/`)) {
                return;
            }
            const status = await this.ensureServer();
            if (status.state !== 'ready') {
                socket.destroy();
                return;
            }
            req.url = req.url.slice(LAYOUT_BASE_PATH.length);
            this.proxy.ws(req, socket, head, { target: `ws://127.0.0.1:${this.port}` });
        });
    }

    ensureServer(): Promise<LayoutServerStatus> {
        if (this.status.state === 'ready' || this.status.state === 'failed') {
            return Promise.resolve(this.status);
        }
        this.starting ??= this.start();
        return this.starting;
    }

    protected async start(): Promise<LayoutServerStatus> {
        if (!fs.existsSync(this.python)) {
            return this.fail(`Python for kweb not found at ${this.python}. Run \`npm run plugins\` in the interface directory.`);
        }
        this.status = { state: 'starting' };
        this.port = await freePort();
        const script = [
            // IDE 后端被 SIGTERM 结束时不会跑 exit 回调；父进程没了（被过继给 init）就自己退出，不留孤儿进程
            'import os, threading, time',
            'ppid = os.getppid()',
            'def watch():',
            '    while os.getppid() == ppid:',
            '        time.sleep(1)',
            '    os._exit(0)',
            'threading.Thread(target=watch, daemon=True).start()',
            'import uvicorn',
            'from kweb.viewer import get_app',
            // kweb 2.0.4 的 bug：.lyp 里有、版图里没有的图层（PDK 的 .lyp 覆盖整个工艺，单个版图只用一部分），
            // layer_index() 是 -1（按无符号数传成 2^64-1），bbox_per_layer 抛异常，websocket 断开、画面空白。
            // 只在 layer_dump 里把 current_cell 换成遇到这种图层返回空框的包装，不改 kweb 源码
            'import klayout.db as kdb',
            'from kweb.layout_server import LayoutViewServerEndpoint as E',
            'class _SafeCell:',
            '    def __init__(self, c): self._c = c',
            '    def __getattr__(self, n): return getattr(self._c, n)',
            '    def bbox_per_layer(self, i): return self._c.bbox_per_layer(i) if 0 <= i < 2**31 else kdb.Box()',
            '_dump = E.layer_dump',
            // layer_dump 遇到分组图层（gdsfactory 导出的 .lyp 就有）会递归调用自己，只在最外层替换和恢复
            'def _layer_dump(self, *a, **k):',
            '    own = "current_cell" not in self.__dict__',
            '    if own: self.current_cell = lambda: _SafeCell(E.current_cell(self))',
            '    try: return _dump(self, *a, **k)',
            '    finally:',
            '        if own: del self.current_cell',
            'E.layer_dump = _layer_dump',
            // 配色跟随 IDE 主题：画布背景是服务端渲染的，由 LayoutView 的 background-color 决定。
            // 连接时读 lf_kweb_bg cookie（IDE 同源设置，websocket 握手自动带上；kweb 的 /view 只转发它认识的参数，
            // 所以不用 URL 参数），第一帧就是对的颜色、不闪黑；之后页面发 {msg: "lf-theme", bg} 实时换，不重新加载。
            // LayoutView 在 connection() 开头同步创建，创建前设好 _pending 不会和别的连接串
            'import re as _re, json as _json',
            'from http.cookies import SimpleCookie as _Cookie',
            'import kweb.layout_server as _ls',
            '_real_lay = _ls.lay',
            '_pending = {}',
            'def _color(v): return v if isinstance(v, str) and _re.fullmatch(r"#[0-9a-fA-F]{6}", v) else None',
            'class _Lay:',
            '    def __getattr__(self, n): return getattr(_real_lay, n)',
            '    def LayoutView(self, *a, **k):',
            '        v = _real_lay.LayoutView(*a, **k)',
            '        for key, val in _pending.items(): v.set_config(key, val)',
            '        return v',
            '_ls.lay = _Lay()',
            '_orig_connection = E.connection',
            'async def _connection(self, websocket, path=None):',
            '    _pending.clear()',
            '    raw = dict(self.scope.get("headers", [])).get(b"cookie", b"").decode("latin-1")',
            '    c = _Cookie()',
            '    try: c.load(raw)',
            '    except Exception: pass',
            '    bg = _color("#" + c["lf_kweb_bg"].value) if "lf_kweb_bg" in c else None',
            '    if bg: _pending["background-color"] = bg',
            '    return await _orig_connection(self, websocket, path)',
            'E.connection = _connection',
            '_orig_reader = E.reader',
            'async def _reader(self, websocket, data):',
            '    js = _json.loads(data)',
            '    if js.get("msg") == "lf-theme":',
            '        bg = _color(js.get("bg"))',
            '        if bg: self.layout_view.set_config("background-color", bg)',
            '        return',
            '    return await _orig_reader(self, websocket, data)',
            'E.reader = _reader',
            // kweb 的条目名取 tags，我们的报告没有 tags，全是 <no tags>（ 第 1 条）：用条目里的说明文字，没有就用类别名加序号
            'def _item_label(db, i, item):',
            '    if item.tags_str: return item.tags_str',
            '    for v in item.each_value():',
            '        if v.is_string(): return v.string()',
            '    cat = db.category_by_id(item.category_id())',
            '    return "%s #%d" % (cat.name() if cat else "item", i + 1)',
            '_orig_records = E.reader',
            'async def _records(self, websocket, data):',
            '    js = _json.loads(data)',
            '    if js.get("msg") != "rdb-records": return await _orig_records(self, websocket, data)',
            '    found = await self.get_records(category_id=js["category_id"], cell_id=js["cell_id"])',
            '    self.rdb_items = {i: item for i, item in zip(range(self.max_rdb_limit), found)}',
            '    await websocket.send_json({"msg": "rdb-items", "items": {i: _item_label(self.db, i, item) for i, item in self.rdb_items.items()}})',
            'E.reader = _records',
            // fileslocation = /：/view 的 file 参数是绝对路径（IDE 这边已经校验过扩展名）；sandbox 里另套一层只许工作区的拦截
            ...isolationMode() === 'sandbox' ? kwebGuardScript(sandboxWorkspace()) : ['def _guard(app): return app'],
            `uvicorn.run(_guard(get_app(fileslocation="/")), host="127.0.0.1", port=${this.port}, root_path="${LAYOUT_BASE_PATH}", log_level="warning")`,
        ].join('\n');
        const child = spawnImagePython(this.python, ['-c', script]);
        this.child = child;
        let output = '';
        child.stdout?.on('data', d => output = (output + d).slice(-2000));
        child.stderr?.on('data', d => output = (output + d).slice(-2000));
        child.on('exit', code => {
            if (this.child === child) {
                this.child = undefined;
                this.starting = undefined;
                this.status = { state: 'failed', message: `kweb exited with code ${code}: ${output.trim().split('\n').pop() ?? ''}` };
            }
        });
        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
            if (this.status.state === 'failed') {
                return this.status;
            }
            if (await probe(this.port)) {
                this.status = { state: 'ready' };
                return this.status;
            }
            await new Promise(r => setTimeout(r, 250));
        }
        child.kill();
        return this.fail(`kweb did not start within 30 s: ${output.trim().split('\n').pop() ?? ''}`);
    }

    protected fail(message: string): LayoutServerStatus {
        this.status = { state: 'failed', message };
        this.starting = undefined;
        return this.status;
    }

    async runDrc(roots: string[], file: string, pdkRoot?: string): Promise<DrcSummary> {
        const report = `${stemOf(file)}.drc.lyrdb`;
        const log = `${stemOf(file)}.drc.log`;
        // 上一次的结果先清掉：这次跑不出结果（规则报错、KLayout 太旧、超时）时，列表里不能还挂着旧报告的 ✓，
        // 签核检查也不能把残留的半份报告当成“没有违规”
        await fs.promises.rm(report, { force: true });
        await fs.promises.rm(log, { force: true });
        const owner = await chipOf(roots, file, pdkRoot);
        if (!owner.chip) {
            return { report, total: 0, categories: [], error: 'This layout does not belong to any chip in chips.json, so there is no PDK to check it against.' };
        }
        if (owner.chip.pdk === SIEPIC_PDK) {
            return { report, total: 0, categories: [], error: 'The EBeam rule check for this chip is the siepic_drc stage: run it from Simulation, and the result shows on this layout.' };
        }
        if (isolationMode() === 'sandbox') {
            // S 里没有 PDK：规则文件在 U 里，这里不查它是否存在
            try {
                const top = await this.singleTop(file);
                await sandboxDrc({ backend: this.tools, workspace: sandboxWorkspace(), file, pdk: owner.chip.pdk, top }, report, log);
            } catch (e) {
                return { report, total: 0, categories: [], log, error: errorMessage(e) };
            }
            return { ...await readDrcReport(report), log };
        }
        const deck = owner.pdkPath?.(owner.pdk?.drc);
        if (!deck) {
            return { report, total: 0, categories: [], error: `No KLayout DRC deck for PDK ${owner.chip.pdk} under the PDK root (run scripts/analog-tools.sh).` };
        }
        // 本机直跑用的是本机的 KLayout：规则要求更新的版本时先说清楚，不白跑几分钟再报一个看不懂的 Ruby 错误
        const required = PDK_MIN_KLAYOUT[owner.chip.pdk];
        const installed = required && localExecEnabled(owner.root) ? await installedKlayoutVersion() : undefined;
        if (required && installed && versionLess(installed, required)) {
            return { report, total: 0, categories: [], error: klayoutTooOldMessage(owner.chip.pdk, installed, required) };
        }
        // 在一次性沙箱容器 U 里跑：版图只读拷进去，PDK 是只读的 /pdk/<id>，报告写 /work/out 再拷回版图旁边；各 PDK 的规则都认 input / report 这两个变量
        const input = owner.root ? await inputFile(owner.root, file) : undefined;
        if (!owner.root || !input) {
            return { report, total: 0, categories: [], error: `${path.basename(file)} must be a plain file inside the workspace (no symbolic or hard links) to be checked in the sandbox.` };
        }
        const reportName = path.basename(report);
        const run = await runSandboxed({
            workspace: owner.root, runId: sandboxRunId('drc', file), inputs: [input], pdks: [owner.chip.pdk], pdkRoot: resolvePdkRoot(pdkRoot), wallS: Math.ceil(DRC_TIMEOUT_MS / 1000),
            argv: ['klayout', '-b', '-r', `${PDK_MOUNT}/${owner.pdk!.drc}`, '-rd', `input=${inPath(input)}`, '-rd', `report=${OUT_DIR}/${reportName}`, '-rd', 'threads=4'],
        }, 'KLayout DRC');
        await copyOutputs(run.runDir, path.dirname(report), [reportName]);
        await fs.promises.writeFile(log, await fs.promises.readFile(path.join(run.runDir, 'sandbox.stdout.txt'), 'utf8').catch(() => run.message));
        await removeRun(run.runDir);
        if (run.status !== 'ok' || !fs.existsSync(report)) {
            // 失败时 KLayout 可能已写出半份报告：删掉，免得它被当成一次成功的结果
            await fs.promises.rm(report, { force: true });
            const text = await fs.promises.readFile(log, 'utf8').catch(() => '');
            return { report, total: 0, categories: [], log, error: run.status === 'failed' || run.status === 'ok' ? drcFailureMessage(owner.chip.pdk, run.exitCode, text, installed) : run.message };
        }
        return { ...await readDrcReport(report), log };
    }

    topCells(file: string): Promise<string[]> {
        const code = 'import sys, klayout.db as k\nl = k.Layout()\nl.read(sys.argv[1])\nprint("\\n".join(sorted(c.name for c in l.top_cells())))';
        return new Promise(resolve => {
            let out = '';
            const child = spawnImagePython(this.python, ['-c', code, file]);
            const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
            child.stderr?.resume();
            child.stdout?.on('data', d => out += d);
            child.on('error', () => { clearTimeout(timer); resolve([]); });
            child.on('exit', () => { clearTimeout(timer); resolve(out.split('\n').map(x => x.trim()).filter(Boolean)); });
        });
    }

    protected async singleTop(file: string): Promise<string> {
        const tops = await this.topCells(file);
        if (tops.length !== 1) {
            throw new Error(tops.length ? `DRC needs a single top cell; this layout has ${tops.length}: ${tops.slice(0, 5).join(', ')}` : `Could not read the top cell of ${path.basename(file)}.`);
        }
        return tops[0];
    }

    async runLvs(roots: string[], file: string, netlist: string, top: string, pdkRoot?: string): Promise<LvsSummary> {
        const dir = `${stemOf(file)}.lvs`;
        const fail = (error: string, log?: string): LvsSummary => ({ dir, netlist, top, status: 'error', circuits: [], mismatches: 0, error, log });
        const owner = await chipOf(roots, file, pdkRoot);
        if (!owner.chip) {
            return fail('This layout does not belong to any chip in chips.json, so there is no PDK to compare it with.');
        }
        const lvs = owner.pdk?.lvs;
        if (isolationMode() === 'sandbox') {
            if (netlist.toLowerCase().endsWith('.sch')) {
                return fail('Xschem schematics cannot be exported here: choose a SPICE netlist (.spice / .cir).');
            }
            await fs.promises.rm(dir, { recursive: true, force: true });
            await fs.promises.mkdir(dir, { recursive: true });
            await fs.promises.writeFile(path.join(dir, 'lvs.meta.json'), JSON.stringify({ netlist, schematic: netlist, top, pdk: owner.chip.pdk }, undefined, 1));
            try {
                await sandboxLvs({ backend: this.tools, workspace: sandboxWorkspace(), file, pdk: owner.chip.pdk, top }, netlist, dir, LVS_REPORT_SCRIPT, this.python);
            } catch (e) {
                return fail(errorMessage(e), path.join(dir, 'lvs.log'));
            }
            return readLvs(dir);
        }
        const script = owner.pdkPath?.(lvs?.script);
        if (!lvs || !script) {
            return fail(`No KLayout LVS for PDK ${owner.chip.pdk} under the PDK root (run scripts/analog-tools.sh).`);
        }
        // Xschem 原理图先导出网表
        let schematic = netlist;
        if (netlist.toLowerCase().endsWith('.sch')) {
            const view = await renderXschem(netlist, roots, pdkRoot);
            if (!view.netlist) {
                return fail(`Could not export a netlist from ${path.basename(netlist)}: ${view.error ?? 'xschem wrote no netlist'}`);
            }
            schematic = view.netlist;
        }
        if (!fs.existsSync(schematic)) {
            return fail(`Netlist not found: ${schematic}`);
        }
        await fs.promises.rm(dir, { recursive: true, force: true });
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.writeFile(path.join(dir, 'lvs.meta.json'), JSON.stringify({ netlist, schematic, top, pdk: owner.chip.pdk }, undefined, 1));
        // 在一次性沙箱容器 U 里跑：版图 / 网表 / 报告脚本只读拷进去，PDK 是只读的 /pdk/<id>；结果写 /work/out，再拷回 <名字>.lvs/
        const root = owner.root;
        const layoutIn = root ? await inputFile(root, file) : undefined;
        const netlistIn = root ? await inputFile(root, schematic) : undefined;
        if (!root || !layoutIn || !netlistIn) {
            return fail('The layout and the netlist must be plain files inside the workspace (no symbolic or hard links) to be checked in the sandbox.');
        }
        const reportCopy = path.join(dir, 'lvs_report.py');
        await fs.promises.copyFile(LVS_REPORT_SCRIPT, reportCopy);
        // 沙箱只挂 /pdk/<id>：PDK 根目录的 versions.txt（IHP 的 run_lvs.py 要读）随输入拷进去，由垫片接上
        const shimCopy = path.join(dir, 'lvs_pdk_shim.py');
        await fs.promises.copyFile(LVS_SHIM_SCRIPT, shimCopy);
        const versionsCopy = path.join(dir, 'versions.txt');
        const hasVersions = await fs.promises.copyFile(path.join(resolvePdkRoot(pdkRoot), 'versions.txt'), versionsCopy).then(() => true, () => false);
        const q = (x: string) => `'${x.replace(/'/g, `'\\''`)}'`;
        const vars: Record<string, string> = { layout: inPath(layoutIn), netlist: inPath(netlistIn), top, dir: OUT_DIR };
        // 每个占位换成带引号的值；--report={dir}/{top}.lvsdb 这样拼起来的，相邻的引号段 shell 会连成一个参数
        const args = lvs.args.replace(/\{(\w+)\}/g, (m, k) => vars[k] !== undefined ? q(vars[k]) : m);
        const cmd = [
            lvs.prelude ?? ':',
            `python3 ${q(inPath(path.relative(root, shimCopy)))} ${hasVersions ? q(inPath(path.relative(root, versionsCopy))) : '-'} ${q(`${PDK_MOUNT}/${lvs.script}`)} ${args} > lvs.log 2>&1; echo $? > exit`,
            `f=$(ls *.lvsdb 2>/dev/null | head -1); if [ -n "$f" ]; then python3 ${q(inPath(path.relative(root, reportCopy)))} "$f" lvs.json lvs.lyrdb >> lvs.log 2>&1; fi`,
        ].join('; ');
        const run = await runSandboxed({
            workspace: root, runId: sandboxRunId('lvs', file), inputs: [layoutIn, netlistIn, path.relative(root, reportCopy), path.relative(root, shimCopy), ...hasVersions ? [path.relative(root, versionsCopy)] : []], pdks: [owner.chip.pdk],
            wallS: Math.ceil(LVS_TIMEOUT_MS / 1000), argv: ['bash', '-c', cmd],
        }, 'KLayout LVS');
        await copyOutputs(run.runDir, dir);
        await removeRun(run.runDir);
        if (run.status === 'unavailable' || run.status === 'refused' || run.status === 'killed') {
            return fail(run.message);
        }
        return readLvs(dir);
    }

    async chipContexts(roots: string[], pdkRoot?: string): Promise<ChipContextReport> {
        const service = await servicePdks();
        return chipContexts(roots, pdkRoot, loadCapabilities(pdkRoot, process.env, service), service !== undefined);
    }

    async listLayouts(roots: string[], pdkRoot?: string): Promise<LayoutFile[]> {
        const out: LayoutFile[] = [];
        for (const f of await this.index.query(roots, ['layout'])) {
            const p = f.file;
            const dir = path.dirname(p);
            const base = path.basename(p).replace(/\.(gds2?|gdsii|gds\.gz|oas|oasis)$/i, '');
            const has = (name: string) => fs.existsSync(path.join(dir, name));
            const entry: LayoutFile = { file: p, size: f.size };
            if (has(`${base}.lyp`)) {
                entry.layerProps = path.join(dir, `${base}.lyp`);
                entry.layerPropsFrom = 'file';
            }
            // chips.json：属于哪颗芯片；没有同名 .lyp 时用那颗芯片的 PDK 的配色
            const owner = await chipOf(roots, p, pdkRoot);
            if (owner.chip) {
                entry.chip = owner.chip.name;
                entry.pdk = owner.chip.pdk;
                const pdkLyp = owner.pdkPath?.(owner.pdk?.lyp);
                if (!entry.layerProps && pdkLyp) {
                    entry.layerProps = pdkLyp;
                    entry.layerPropsFrom = 'pdk';
                }
            }
            if (entry.pdk !== SIEPIC_PDK && has(`${base}.drc.lyrdb`)) {
                entry.drc = await readDrcReport(path.join(dir, `${base}.drc.lyrdb`));
            }
            if (entry.pdk === SIEPIC_PDK) {
                // 光子 EBeam 工艺：DRC 入口是 siepic_drc 的结果；ring_flow 内置检查与 KLayout DRC 入口不并列显示
                entry.siepicDrc = await readSiepicDrc(roots, p);
            } else {
                entry.ringFlow = await readRingFlowCheck(p);
            }
            if (has(`${base}.lvs`)) {
                entry.lvs = await readLvs(path.join(dir, `${base}.lvs`));
            }
            out.push(entry);
        }
        return out.sort((a, b) => a.file.localeCompare(b.file));
    }
}

/** 读 LVS 结果目录（<名字>.lvs/）：lvs_report.py 写的 lvs.json；没有它就是 LVS 本身没跑出结果，给日志尾部 */
export async function readLvs(dir: string): Promise<LvsSummary> {
    const meta = await fs.promises.readFile(path.join(dir, 'lvs.meta.json'), 'utf8').then(t => JSON.parse(t) as { netlist?: string; top?: string }, () => ({} as { netlist?: string; top?: string }));
    const log = path.join(dir, 'lvs.log');
    const base = { dir, netlist: meta.netlist, top: meta.top, log };
    try {
        const file = path.join(dir, 'lvs.json');
        const data = JSON.parse(await fs.promises.readFile(file, 'utf8')) as { status: 'pass' | 'fail'; circuits: LvsCircuit[] };
        const report = path.join(dir, 'lvs.lyrdb');
        return {
            ...base, status: data.status, circuits: data.circuits, mismatches: data.circuits.reduce((a, c) => a + c.items.length, 0),
            report: fs.existsSync(report) ? report : undefined, at: (await fs.promises.stat(file)).mtime.toISOString(),
        };
    } catch {
        const tail = await fs.promises.readFile(log, 'utf8').then(t => t.split('\n').filter(l => /error|fail|exception/i.test(l)).slice(-3).join('\n') || t.trim().split('\n').slice(-3).join('\n'), () => '');
        return { ...base, status: 'error', circuits: [], mismatches: 0, error: `KLayout LVS produced no result${tail ? `: ${tail}` : ''}` };
    }
}

/** 读 KLayout 报告数据库（.lyrdb，XML）：各规则的违规数 */
export async function readDrcReport(report: string): Promise<DrcSummary> {
    let xml: string;
    let at: string | undefined;
    try {
        xml = await fs.promises.readFile(report, 'utf8');
        at = (await fs.promises.stat(report)).mtime.toISOString();
    } catch (e) {
        return { report, total: 0, categories: [], error: e instanceof Error ? e.message : String(e) };
    }
    const desc = new Map<string, string>();
    for (const m of xml.matchAll(/<category>\s*<name>([^<]*)<\/name>\s*<description>([^<]*)<\/description>/g)) {
        desc.set(m[1], unescapeXml(m[2]));
    }
    const counts = new Map<string, number>();
    const items = xml.slice(xml.indexOf('<items>'));
    for (const m of items.matchAll(/<item>[\s\S]*?<category>([^<]*)<\/category>/g)) {
        const name = m[1].replace(/^'(.*)'$/, '$1');
        counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const categories = [...counts].map(([name, count]) => ({ name, count, description: desc.get(name) })).sort((a, b) => b.count - a.count);
    return { report, total: categories.reduce((a, c) => a + c.count, 0), categories, at };
}

function unescapeXml(s: string): string {
    return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

const errorMessage = (e: unknown): string => e instanceof Error ? e.message : String(e);

function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const port = (srv.address() as net.AddressInfo).port;
            srv.close(() => resolve(port));
        });
    });
}

function probe(port: number): Promise<boolean> {
    return new Promise(resolve => {
        const req = http.get({ host: '127.0.0.1', port, path: '/status', timeout: 1000 }, res => {
            res.resume();
            resolve(res.statusCode === 200);
        });
        req.on('error', () => resolve(false));
        req.on('timeout', () => { req.destroy(); resolve(false); });
    });
}
