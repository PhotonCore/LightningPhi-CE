import * as fs from 'fs';
import * as path from 'path';
import { removeRun, sandboxRunId } from './analog-sandbox';
import { packInputs } from './spice-tool';
import { ToolBackend } from './tool-backend/types';

/**
 * 沙箱模式下的 RTL elaboration：S 里没有 slang 前端也起不了进程，经 tools.sock 的 `python` 执行工具
 * 在一次性容器 U 里跑工具镜像自带的 `yosys -m slang`。源文件按工作区相对路径带进 /work/in，在它们的共同祖先目录里执行，
 * 所以 `src` 属性里的相对路径和本机模式（复制进临时目录）一样。产物：design.json（裁到转换器用得到的字段）与 yosys.log。
 */

const WALL_S = 300;

export interface SlangRequest {
    /** 工作区根 */
    workspace: string;
    /** 源文件与头文件（绝对路径，须在工作区内） */
    files: string[];
    /** 命令在这个目录里执行；yosys 参数里的路径都相对它 */
    base: string;
    /** `read_slang …`，不含引号（调用方已拒绝带空白 / 引号 / 分号的路径） */
    read: string;
}

export interface SlangResult {
    code: number;
    out: string;
    /** 成功时 write_json 的结果 */
    json?: any;
}

/** 容器里的脚本：跑 yosys，日志只留尾部；JSON 去掉参数、内部线名等转换器不用的内容（工具产物单个 JSON 有大小上限） */
export function slangScript(baseRel: string, read: string): string {
    return [
        'import json, os, subprocess, sys',
        `os.chdir(${JSON.stringify(path.posix.join('/work/in', baseRel))})`,
        "raw = '/work/out/design.raw'",
        `r = subprocess.run(['yosys', '-m', 'slang', '-p', ${JSON.stringify(read)} + '; write_json ' + raw], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)`,
        "open('/work/out/yosys.log', 'wb').write(r.stdout[-4000000:])",
        'if r.returncode == 0:',
        '    with open(raw) as f:',
        '        d = json.load(f)',
        "    pick = lambda o, keys: {k: o[k] for k in keys if k in o}",
        '    def cell(c):',
        "        out = pick(c, ('type', 'port_directions', 'connections'))",
        "        out['attributes'] = pick(c.get('attributes', {}), ('src',))",
        '        return out',
        '    def module(m):',
        "        return {'attributes': pick(m.get('attributes', {}), ('top', 'src', 'blackbox')),",
        "                'ports': m.get('ports', {}),",
        "                'cells': {n: cell(c) for n, c in m.get('cells', {}).items()},",
        "                'netnames': {n: pick(v, ('hide_name', 'bits')) for n, v in m.get('netnames', {}).items() if not v.get('hide_name')}}",
        "    with open('/work/out/design.json', 'w') as f:",
        "        json.dump({'modules': {n: module(m) for n, m in d['modules'].items()}}, f, separators=(',', ':'))",
        'if os.path.exists(raw):',
        '    os.remove(raw)',
        'sys.exit(r.returncode)',
        '',
    ].join('\n');
}

export async function runSlangInUnit(backend: ToolBackend, req: SlangRequest): Promise<SlangResult> {
    const ws = await fs.promises.realpath(req.workspace);
    const rel = async (f: string): Promise<string> => {
        const r = path.relative(ws, await fs.promises.realpath(f));
        if (r.startsWith('..') || path.isAbsolute(r)) {
            throw new Error(`${f} is outside the workspace`);
        }
        return r.split(path.sep).join('/');
    };
    const inputs: string[] = [];
    for (const f of req.files) {
        inputs.push(await rel(f));
    }
    const baseRel = await rel(req.base);
    const dir = await fs.promises.mkdtemp(path.join(ws, '.lf-schematic-'));
    // mkdtemp 固定建 0700；工具服务以另一个账号按组访问工作区，组位要放开
    await fs.promises.chmod(dir, 0o770);
    const run = sandboxRunId('slang', dir);
    const runDir = path.join(ws, 'runs', run);
    try {
        const script = path.join(dir, 'unit.py');
        await fs.promises.writeFile(script, slangScript(baseRel, req.read));
        const result = await backend.call({ name: 'python', run, params: { script: await rel(script), inputs: packInputs(inputs), wall_s: WALL_S } });
        if (result.status !== 'ok' && result.status !== 'failed') {
            throw new Error(result.error ?? (result.status === 'killed' || result.status === 'timeout'
                ? 'the design took too long or too much memory to elaborate' : `the platform returned "${result.status}"`));
        }
        const out = await fs.promises.readFile(path.join(runDir, 'yosys.log'), 'utf8').catch(() => '');
        const code = result.status === 'ok' ? 0 : result.exit_code || 1;
        if (code !== 0) {
            return { code, out };
        }
        const text = await fs.promises.readFile(path.join(runDir, 'design.json'), 'utf8').catch(() => undefined);
        if (text === undefined) {
            throw new Error('the design is too large to draw; open a smaller top module or file');
        }
        return { code, out, json: JSON.parse(text) };
    } finally {
        await removeRun(runDir).catch(() => undefined);
        await fs.promises.rm(dir, { recursive: true, force: true });
    }
}
