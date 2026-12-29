import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface YowaspEnv {
    env: NodeJS.ProcessEnv;
    /** 可执行文件是否存在（单测可替换） */
    executable?: (file: string) => boolean;
    home?: string;
}

const isExecutable = (file: string): boolean => {
    try {
        fs.accessSync(file, fs.constants.X_OK);
        return fs.statSync(file).isFile();
    } catch {
        return false;
    }
};

function onPath(name: string, env: NodeJS.ProcessEnv, executable: (file: string) => boolean): string | undefined {
    for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
        const candidate = path.join(dir, name);
        if (executable(candidate)) {
            return candidate;
        }
    }
    return undefined;
}

/**
 * RTL 框图用的 yowasp-yosys 可执行文件，按顺序取第一个可用的：
 *  1. LF_YOWASP_YOSYS / ACCEL_YOWASP_YOSYS（显式指定，原样采用，不检查存在性）
 *  2. 环节用的 Python 解释器（EPDA_SIEPIC_PYTHON）所在目录里的 yowasp-yosys：公开版的依赖都装在这个环境里（ci/install-core-deps.sh）
 *  3. 设计仓的缓存环境 `$ACCEL_EDA_HOME/venv/bin/yowasp-yosys`（缺省 ~/.cache/accel-dse-eda）：原有行为，存在就仍然优先于 PATH
 *  4. PATH 里的 yowasp-yosys，其次 yosys
 *  5. 都没有时返回第 3 项的路径（文件不存在，报错信息里能看到找过哪里）
 */
export function resolveYowasp(opts: YowaspEnv): string {
    const { env } = opts;
    const executable = opts.executable ?? isExecutable;
    const explicit = env.LF_YOWASP_YOSYS ?? env.ACCEL_YOWASP_YOSYS;
    if (explicit) {
        return explicit;
    }
    if (env.EPDA_SIEPIC_PYTHON) {
        const sibling = path.join(path.dirname(env.EPDA_SIEPIC_PYTHON), 'yowasp-yosys');
        if (executable(sibling)) {
            return sibling;
        }
    }
    const cached = path.join(env.ACCEL_EDA_HOME ?? path.join(opts.home ?? os.homedir(), '.cache', 'accel-dse-eda'), 'venv', 'bin', 'yowasp-yosys');
    return (executable(cached) ? cached : undefined) ?? onPath('yowasp-yosys', env, executable) ?? onPath('yosys', env, executable) ?? cached;
}

/**
 * `yowasp-yosys -V` 的时限。首次运行要把 WASM 编译进缓存，慢机器上超过一分钟（公开 CI 实测 60 s 不够）；
 * 中途杀掉则缓存写不下来，之后每次都从头编译、永远超时。
 */
export const YOWASP_PROBE_TIMEOUT_MS = 10 * 60_000;

export const YOWASP_INSTALL_HINT = 'Install yowasp-yosys into the Python environment used by the stages (ci/install-core-deps.sh does this), or set LF_YOWASP_YOSYS.';
