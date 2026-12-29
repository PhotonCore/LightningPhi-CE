import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { SiepicDrcCheck } from '../common/layout-protocol';
import { SIEPIC_DRC_JSON, SIEPIC_DRC_LYRDB, SIEPIC_DRC_STAGE, parseSiepicDrc } from '../common/siepic-result';

/** 运行目录的两种位置：IDE 的 out/runs/<run>/<环节>/ 与工作区模式的 runs/<run>/<环节>/ */
const RUN_PARENTS = [['out', 'runs'], ['runs']];
const SHA_MAX_BYTES = 128 * 1024 * 1024;
const shaCache = new Map<string, { key: string; sha: string | undefined }>();

async function sha256Of(file: string): Promise<string | undefined> {
    try {
        const st = await fs.promises.stat(file);
        const key = `${st.mtimeMs}:${st.size}`;
        const hit = shaCache.get(file);
        if (hit?.key === key) {
            return hit.sha;
        }
        const sha = st.size > SHA_MAX_BYTES ? undefined : crypto.createHash('sha256').update(await fs.promises.readFile(file)).digest('hex');
        shaCache.set(file, { key, sha });
        return sha;
    } catch {
        return undefined;
    }
}

/**
 * pdk=siepic-ebeam 的芯片的版图：找 siepic_drc 环节检查过这份版图（input_sha256 与文件内容一致）的最近一次运行，读 drc.json。
 * 没有一致的记录就是 unchecked（没跑过，或版图改过后没重跑）——不是 0 个违规。
 */
export async function readSiepicDrc(roots: string[], gds: string): Promise<SiepicDrcCheck> {
    const root = roots.filter(r => gds.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
    const sha = await sha256Of(gds);
    if (!root || !sha) {
        return { state: 'unchecked' };
    }
    let best: SiepicDrcCheck | undefined;
    let bestAt = -1;
    for (const parent of RUN_PARENTS) {
        const base = path.join(root, ...parent);
        let runs: string[];
        try {
            runs = await fs.promises.readdir(base);
        } catch {
            continue;
        }
        for (const run of runs) {
            const json = path.join(base, run, SIEPIC_DRC_STAGE, SIEPIC_DRC_JSON);
            try {
                const st = await fs.promises.stat(json);
                if (!st.isFile() || st.mtimeMs <= bestAt) {
                    continue;
                }
                const rec = parseSiepicDrc(await fs.promises.readFile(json, 'utf8'));
                if (!rec || rec.inputSha256 !== sha) {
                    continue;
                }
                const lyrdb = path.join(base, run, SIEPIC_DRC_STAGE, SIEPIC_DRC_LYRDB);
                bestAt = st.mtimeMs;
                best = {
                    state: 'checked', run, json, report: fs.existsSync(lyrdb) ? lyrdb : undefined, at: st.mtime.toISOString(),
                    total: rec.total, byRule: rec.byRule, rulesTotal: rec.rulesTotal,
                };
            } catch {
                // 没有这个环节目录 / 文件读不了：不算记录
            }
        }
    }
    return best ?? { state: 'unchecked' };
}
