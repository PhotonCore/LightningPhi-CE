import { execFile } from './tool-backend/process-runner';

/**
 * 各 PDK 的 DRC 规则要求的最低 KLayout 版本。
 *  - ihp-sg13g2：IHP-Open-PDK 的 libs.tech/klayout/tech/drc/run_drc.py 自己拒绝低于仓库根 versions.txt 里 klayout 一行的版本
 *    （当前是 0.30.5，README 也写 KLayout 0.30.5）；规则里用到的 `absolute` 关键字在 Ubuntu 24.04 的 apt 版 0.28.16 里不存在，
 *    跑到 5_8_gatpoly.drc 就报 “undefined local variable or method `absolute'”。
 * 表里没有的 PDK 不做版本检查。
 */
export const PDK_MIN_KLAYOUT: Readonly<Record<string, string>> = { 'ihp-sg13g2': '0.30.5' };

/** “0.28.16” / “KLayout 0.30.5” / “0.29.0-rc1” → [0, 28, 16]；读不懂返回 undefined */
export function parseVersion(text: string): [number, number, number] | undefined {
    const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : undefined;
}

/** a 比 b 旧（严格小于） */
export function versionLess(a: string, b: string): boolean {
    const x = parseVersion(a), y = parseVersion(b);
    if (!x || !y) {
        return false;
    }
    for (let i = 0; i < 3; i++) {
        if (x[i] !== y[i]) {
            return x[i] < y[i];
        }
    }
    return false;
}

let cached: { at: number; version: string | undefined } | undefined;
const CACHE_MS = 60_000;

/** 本机 `klayout -b -v` 报的版本；没装 / 读不懂返回 undefined（结果缓存 1 分钟） */
export function installedKlayoutVersion(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
    if (cached && Date.now() - cached.at < CACHE_MS) {
        return Promise.resolve(cached.version);
    }
    return new Promise(resolve => {
        execFile('klayout', ['-b', '-v'], { env, timeout: 20_000, maxBuffer: 1 << 16 }, (e, stdout) => {
            const version = e ? undefined : parseVersion(String(stdout)) && String(stdout).trim().split('\n')[0];
            cached = { at: Date.now(), version };
            resolve(version);
        });
    });
}

export function resetKlayoutVersionCache(): void {
    cached = undefined;
}

/** 版本过旧的提示（界面原样显示）：装的版本、需要的版本、规则来源、怎么办 */
export function klayoutTooOldMessage(pdk: string, installed: string, required: string): string {
    return `KLayout ${installed} is too old to run the DRC rules of ${pdk}: they need KLayout ${required} or newer (the version pinned by the PDK itself, see its libs.tech/klayout/tech/drc/README.md). `
        + 'Install a current KLayout from https://www.klayout.de/build.html (the Ubuntu 24.04 apt package is 0.28.x and is too old), make sure `klayout` on PATH is the new one, and run the check again.';
}

/** DRC 跑失败后的原因：优先 KLayout 自己的 “ERROR:” 行；规则里用了本版本没有的关键字时附上版本提示 */
export function drcFailureMessage(pdk: string, exitCode: number, log: string, installed?: string): string {
    const lines = log.split('\n').map(l => l.trim()).filter(Boolean);
    const firstError = lines.find(l => /^ERROR:/.test(l));
    const reason = firstError ?? lines.slice(-3).join('\n');
    const required = PDK_MIN_KLAYOUT[pdk];
    const unknownKeyword = /undefined local variable or method `?\w+'?/.test(log);
    const hint = required && (unknownKeyword || installed && versionLess(installed, required))
        ? ` ${klayoutTooOldMessage(pdk, installed ?? 'in use', required)}`
        : '';
    return `KLayout DRC failed (exit ${exitCode})${reason ? `: ${reason}` : ''}.${hint}`.replace(/\.\.$/, '.');
}
