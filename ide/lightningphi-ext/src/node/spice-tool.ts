import * as fs from 'fs';
import * as path from 'path';
import { SandboxRequest } from './analog-sandbox';
import { ToolCall } from './tool-backend/types';

/**
 * 沙箱模式下的 SPICE 测试平台：S 里起不了进程，经 tools.sock 的 `python` 执行工具，在一次性容器 U 里跑
 * 与本机模式同一段脚本（prepareSpiceRun 给的 bash -c），所以 .meas / 波形 / 日志和本机一致。用户网表只在 U 里执行。
 */

/** tools.sock `python` 工具的上限（tool_manifest.json 的 params_schema） */
const MAX_INPUTS = 32;
const PUBLIC_PDKS = ['ihp-sg13g2', 'sky130A', 'gf180mcuD'];

/** 网表里写死的 `…/<pdk>/libs.tech/…`（生成它的机器上的 PDK 根，S 里没有）换成 U 里的挂载点 /pdk/<pdk>；返回用到的 public PDK */
export function toPdkMounts(deck: string, chipPdk?: string): { deck: string; pdks: string[] } {
    const used = new Set<string>(chipPdk && PUBLIC_PDKS.includes(chipPdk) ? [chipPdk] : []);
    const out = deck.replace(new RegExp(`(?:\\$\\{?PDK_ROOT\\}?|/[^\\s"'=]*?)/(${PUBLIC_PDKS.join('|')})/(libs\\.(?:tech|ref))/`, 'g'),
        (_m, pdk: string, libs: string) => {
            used.add(pdk);
            return `/pdk/${pdk}/${libs}/`;
        });
    return { deck: out, pdks: [...used].slice(0, 3) };
}

/** 超过工具的输入个数上限时，把同一目录的文件并成传目录（工作区根下的文件不能并，根目录不传） */
export function packInputs(inputs: string[], max = MAX_INPUTS): string[] {
    let out = [...inputs];
    while (out.length > max) {
        const byDir = new Map<string, number>();
        for (const f of out) {
            const d = path.posix.dirname(f);
            if (d !== '.') {
                byDir.set(d, (byDir.get(d) ?? 0) + 1);
            }
        }
        const [dir, n] = [...byDir].sort((a, b) => b[1] - a[1])[0] ?? [];
        if (!dir || n! < 2) {
            throw new Error(`the testbench pulls in ${inputs.length} files from too many folders (limit ${max})`);
        }
        out = [...out.filter(f => f !== dir && !f.startsWith(`${dir}/`)), dir];
    }
    return out;
}

/**
 * 把 prepareSpiceRun 的请求变成一次 `python` 工具调用：run.sp 里的 PDK 路径改到 /pdk，bash 脚本包进一个 python 文件（放在 dir 里，作为输入带进 U）。
 * PDK 的 .spiceinit（加载 OSDI 模型等）S 里读不到，在 U 里拼到前面；它按 $PDK_ROOT/$PDK 找 OSDI，所以一并设 PDK。
 */
export async function spiceToolCall(unit: SandboxRequest, dir: string, chipPdk?: string): Promise<ToolCall> {
    const ws = unit.workspace;
    const rel = (f: string) => path.relative(ws, f).split(path.sep).join('/');
    const deckFile = path.join(await fs.promises.realpath(dir), 'run.sp');
    const { deck, pdks } = toPdkMounts(await fs.promises.readFile(deckFile, 'utf8'), chipPdk);
    await fs.promises.writeFile(deckFile, deck);

    // ngspice 优先读网表同目录的 .spiceinit：S 里写的那份没有 PDK 部分，会盖掉 U 里拼好的，所以换个名字带进去
    const initFile = path.join(path.dirname(deckFile), '.spiceinit');
    const carried = path.join(path.dirname(deckFile), 'spiceinit.in');
    await fs.promises.rename(initFile, carried);
    const inputs = (unit.inputs ?? []).map(f => f === rel(initFile) ? rel(carried) : f);
    const script = unit.argv[unit.argv.length - 1].split(`/work/in/${rel(initFile)}`).join(`/work/in/${rel(carried)}`);
    const init = pdks.map(p => `/pdk/${p}/libs.tech/ngspice/.spiceinit`);
    const prelude = init.length ? `for f in ${init.join(' ')}; do [ -f "$f" ] && cat "$f"; echo; done > .pdkinit; ` : '';
    // 脚本里先把工作区的 .spiceinit 拷到 /work/out，拼接放在那一步之后
    const body = prelude ? script.replace('; export SPICE_USERINIT_DIR=', `; ${prelude}cat .spiceinit >> .pdkinit; rm -f .spiceinit; mv .pdkinit .spiceinit; export PDK=${pdks[0]}; export SPICE_USERINIT_DIR=`) : script;
    const wrapper = path.join(path.dirname(deckFile), 'unit.py');
    await fs.promises.writeFile(wrapper, [
        'import subprocess, sys',
        `subprocess.run(['bash', '-c', ${JSON.stringify(body)}])`,
        'try:',
        "    sys.exit(int(open('/work/out/exit').read().strip()))",
        'except (OSError, ValueError):',
        '    sys.exit(1)',
        '',
    ].join('\n'));
    return {
        name: 'python', run: unit.runId,
        params: {
            script: rel(wrapper),
            inputs: packInputs(inputs.filter(f => f !== rel(wrapper))),
            ...(pdks.length ? { pdk: pdks } : {}),
            wall_s: unit.wallS,
        },
    };
}
