import * as fs from 'fs';
import * as path from 'path';

/**
 * 术语守卫：用户可见文字里不出现 "Slurm"，对外统一叫 Remote cluster / 远程集群。
 * 扫描范围（CE 导出树里缺的文件直接跳过）：i18n JSON 的值、应用内手册 HTML、用户手册、宣传 brief、
 * 以及 browser 源码里带空格的界面字符串字面量。
 * 白名单：只有技术文档与内部标识符（注册表 env 值、provider id、i18n 键名、数据属性）——它们不是用户可见文字，
 * 所以不在扫描范围内，而不是在扫描后豁免。
 */
export interface TermHit { file: string; line: number; text: string }

const RE = /slurm/i;

function* walk(dir: string, exts: string[]): Generator<string> {
    if (!fs.existsSync(dir)) { return; }
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== 'node_modules') { yield* walk(p, exts); } }
        else if (exts.some(x => e.name.endsWith(x))) { yield p; }
    }
}

export function scanText(file: string, text: string): TermHit[] {
    const hits: TermHit[] = [];
    text.split('\n').forEach((l, i) => { if (RE.test(l)) { hits.push({ file, line: i + 1, text: l.trim().slice(0, 160) }); } });
    return hits;
}

export function scanJsonValues(file: string, json: string): TermHit[] {
    const hits: TermHit[] = [];
    for (const [k, v] of Object.entries(JSON.parse(json) as Record<string, unknown>)) {
        if (typeof v === 'string' && RE.test(v)) { hits.push({ file, line: 0, text: `${k}: ${v}`.slice(0, 160) }); }
    }
    return hits;
}

/** 源码里的界面字符串字面量：含空格、或恰为 "Slurm" 的字面量；无空格的标识符（'slurm'、'lumerical_slurm'、i18n 键、testid）不算 */
export function scanSourceLiterals(file: string, src: string): TermHit[] {
    const hits: TermHit[] = [];
    const lit = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g;
    // 注释行不扫（技术说明可以提 Slurm）
    const code = src.split('\n').map(l => /^\s*(\/\/|\*|\/\*)/.test(l) ? '' : l).join('\n');
    for (const m of code.matchAll(lit)) {
        // 模板字面量里 ${…} 是表达式（变量名），不是界面文字
        const s = (m[1] ?? m[2] ?? m[3] ?? '').replace(/\$\{[^}]*\}/g, '');
        if (RE.test(s) && (/\s/.test(s) || /^(Slurm|SLURM)$/.test(s))) {
            const line = code.slice(0, m.index).split('\n').length;
            hits.push({ file, line, text: s.slice(0, 160) });
        }
    }
    return hits;
}

export function scanRepo(root: string): { hits: TermHit[]; scanned: number } {
    const hits: TermHit[] = [];
    let scanned = 0;
    const rel = (p: string) => path.relative(root, p);
    const read = (p: string) => { scanned++; return fs.readFileSync(p, 'utf8'); };
    for (const f of walk(path.join(root, 'lightningphi-ext', 'i18n'), ['.json'])) { hits.push(...scanJsonValues(rel(f), read(f))); }
    for (const f of walk(path.join(root, 'lightningphi-ext', 'manual'), ['.html', '.md'])) { hits.push(...scanText(rel(f), read(f))); }
    const product = path.join(root, 'docs', 'product');
    if (fs.existsSync(product)) {
        for (const e of fs.readdirSync(product)) {
            if (/\.html$/.test(e) || e === 'user-manual.md' || e === 'deployment-guide.md') { hits.push(...scanText(rel(path.join(product, e)), read(path.join(product, e)))); }
        }
    }
    for (const sub of ['browser', 'common']) {
        for (const f of walk(path.join(root, 'lightningphi-ext', 'src', sub), ['.ts', '.tsx'])) {
            if (/\.spec\.tsx?$/.test(f) || f.includes('test-support')) { continue; }
            hits.push(...scanSourceLiterals(rel(f), read(f)));
        }
    }
    // 与 provider 的用户可见提示（活动行）
    for (const f of walk(path.join(root, 'integrations', 'agent-epda', 'lumerical-slurm', 'epda_lumerical_slurm'), ['.py'])) {
        scanned++;
        const lines = fs.readFileSync(f, 'utf8').split('\n');
        lines.forEach((l, i) => { if (/["']message["']\s*:\s*f?["'][^"']*slurm|problems\.append\(["'][^"']*slurm|RuntimeError\(f?["'][^"']*slurm/i.test(l)) { hits.push({ file: rel(f), line: i + 1, text: l.trim().slice(0, 160) }); } });
    }
    return { hits, scanned };
}
