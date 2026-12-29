import { execFile } from './tool-backend/process-runner';
import * as fs from 'fs';
import * as path from 'path';
import { GfBuildResult } from '../common/gdsfactory-protocol';

/**
 * gdsfactory 参数化生成的无 DI 版本（命令行用，不依赖 Theia / inversify）。
 * 和 GdsfactoryServiceImpl 的非沙箱路径做同一件事：调 scripts/gf_lib.py build。
 */
export interface GdsfactoryRunnerOptions {
    python?: string;
    script?: string;
}

/** ui 仓根目录：lib/node/xxx.js → 上三级 */
const UI_ROOT = path.resolve(__dirname, '..', '..', '..');

export class GdsfactoryRunner {
    readonly python: string;
    readonly script: string;

    constructor(opts: GdsfactoryRunnerOptions = {}) {
        this.python = opts.python ?? process.env.LF_GDSFACTORY_PYTHON ?? path.join(UI_ROOT, 'vendor', 'gdsfactory-venv', 'bin', 'python');
        this.script = opts.script ?? process.env.LF_GDSFACTORY_SCRIPT ?? path.join(UI_ROOT, 'scripts', 'gf_lib.py');
    }

    /** 缺什么：空数组表示都在 */
    missing(): string[] {
        const out: string[] = [];
        if (!fs.existsSync(this.python)) {
            out.push(`gdsfactory Python interpreter not found at ${this.python} (set LF_GDSFACTORY_PYTHON or --python)`);
        }
        if (!fs.existsSync(this.script)) {
            out.push(`layout helper script not found at ${this.script} (set LF_GDSFACTORY_SCRIPT)`);
        }
        return out;
    }

    available(): boolean {
        return this.missing().length === 0;
    }

    async build(name: string, params: { [name: string]: unknown }, outDir: string, stem?: string): Promise<GfBuildResult> {
        if (!/^[A-Za-z_]\w*$/.test(name) || !path.isAbsolute(outDir) || (stem !== undefined && !/^[\w.-]+$/.test(stem))) {
            return { error: 'bad component name, output directory or file name' };
        }
        const miss = this.missing();
        if (miss.length) {
            return { error: miss.join('; ') };
        }
        try {
            const out = await new Promise<string>((resolve, reject) => {
                execFile(this.python, [this.script, 'build', name, JSON.stringify(params ?? {}), outDir, ...(stem ? [stem] : [])],
                    { maxBuffer: 64 << 20, timeout: 5 * 60 * 1000 }, (err, stdout, stderr) => {
                        if (err) {
                            const last = stderr.trim().split('\n').filter(l => !/Warning/.test(l)).pop();
                            reject(new Error(last || err.message));
                        } else {
                            resolve(stdout.trim().split('\n').pop() ?? '');
                        }
                    });
            });
            return JSON.parse(out) as GfBuildResult;
        } catch (e) {
            return { error: e instanceof Error ? e.message : String(e) };
        }
    }
}
