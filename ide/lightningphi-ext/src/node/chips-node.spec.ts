/**
 * PDK 根目录的解析与「发布物不带开发值」的源头守卫。
 * 会话沙箱 S 镜像（sandbox/image/Dockerfile.s）把 browser-app/package.json、本扩展的前后端 bundle、manual/、i18n/ 带进发布物；
 * 这里在源头就拦住开发值，成品镜像另由 dse 的 `release_tools/cli.py devscan image` 把关。
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { PDK_ROOT_DEFAULT } from '../common/chips';
import { processDigest } from '../common/process-digest';
import { PDK_ROOT_UNSET, chipContexts, chipOf, resolvePdkRoot } from './chips-node';

const REPO = path.resolve(__dirname, '..', '..', '..');
// 与 dse release/inventory.json 的 dev_values 同一组内容值（:latest 只对镜像引用有意义，不在内容扫描里）；拼接书写，免得本文件自己命中
const DEV_VALUES = ['sha' + '-lnx-1', '/data' + '/eda', '/data' + '/mlir', '/data' + '/epda', '/data' + '/pdks'];

test('#884 设置项缺省值为空，不带机器路径', () => {
    assert.equal(PDK_ROOT_DEFAULT, '');
});

test('#884 resolvePdkRoot：设置项优先，其次环境变量 PDK_ROOT，都没有则是不存在的占位路径', () => {
    assert.equal(resolvePdkRoot('/opt/x', { PDK_ROOT: '/env/root' }), '/opt/x');
    assert.equal(resolvePdkRoot('', { PDK_ROOT: '/env/root' }), '/env/root');
    assert.equal(resolvePdkRoot(undefined, { PDK_ROOT: '/env/root' }), '/env/root');
    assert.equal(resolvePdkRoot('   ', { PDK_ROOT: ' /env/root/ ' }), '/env/root', '空白按未设置处理，尾部斜杠去掉');
    assert.equal(resolvePdkRoot('/opt/x//', {}), '/opt/x');
    assert.equal(resolvePdkRoot('/', {}), '/');
    assert.equal(resolvePdkRoot('', {}), PDK_ROOT_UNSET);
    assert.equal(resolvePdkRoot(undefined, { PDK_ROOT: '' }), PDK_ROOT_UNSET);
    assert.ok(path.isAbsolute(PDK_ROOT_UNSET) && !fs.existsSync(PDK_ROOT_UNSET), '占位路径必须是不存在的绝对路径');
});

test('#884 chipOf：没配置 PDK 根时 pdkPath 一律找不到（不落到相对路径）；配置后按根目录展开', async () => {
    const ws = fs.mkdtempSync(path.join(fs.realpathSync(require('node:os').tmpdir()), 'chips-node-'));
    const prev = process.env.PDK_ROOT;
    try {
        fs.writeFileSync(path.join(ws, 'chips.json'), JSON.stringify({ chips: [{ name: 'afe', kind: 'analog', pdk: 'ihp-sg13g2', paths: ['analog/**'] }] }));
        fs.mkdirSync(path.join(ws, 'pdks', 'ihp-sg13g2'), { recursive: true });
        const file = path.join(ws, 'analog', 'a.gds');

        delete process.env.PDK_ROOT;
        const unset = await chipOf([ws], file, '');
        assert.equal(unset.chip?.name, 'afe');
        assert.equal(unset.pdkPath?.('ihp-sg13g2'), undefined);

        process.env.PDK_ROOT = path.join(ws, 'pdks');
        assert.equal((await chipOf([ws], file, '')).pdkPath?.('ihp-sg13g2'), path.join(ws, 'pdks', 'ihp-sg13g2'), '设置项为空 → 环境变量');
        assert.equal((await chipOf([ws], file, path.join(ws, 'nowhere'))).pdkPath?.('ihp-sg13g2'), undefined, '设置项优先于环境变量');
    } finally {
        if (prev === undefined) { delete process.env.PDK_ROOT; } else { process.env.PDK_ROOT = prev; }
        fs.rmSync(ws, { recursive: true, force: true });
    }
});

/** 进 S 镜像的源头文件：browser-app/package.json（theia 把 preferences 生成进前端）、扩展源码（打进前后端 bundle）、手册、i18n */
function shippedSources(): string[] {
    const out = [path.join(REPO, 'browser-app', 'package.json'), path.join(REPO, 'lightningphi-ext', 'package.json')];
    const walk = (dir: string, keep: (f: string) => boolean): void => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) { walk(p, keep); } else if (keep(p)) { out.push(p); }
        }
    };
    // 测试文件（*.spec.ts）不进 bundle：sandbox-callsites.real.spec.ts 等按开发机缺省路径找 PDK，是测试前置而不是发布物
    walk(path.join(REPO, 'lightningphi-ext', 'src'), f => /\.(ts|tsx|css|json)$/.test(f) && !/\.spec\.ts$/.test(f));
    for (const d of ['manual', 'i18n']) {
        const dir = path.join(REPO, 'lightningphi-ext', d);
        if (fs.existsSync(dir)) { walk(dir, f => /\.(html|css|json|js|svg)$/.test(f)); }
    }
    return out;
}

test('#884 进 S 镜像的源头文件（应用 package.json、扩展源码、手册、i18n）不含开发值', () => {
    const files = shippedSources();
    assert.ok(files.length > 100, `扫描到的文件太少（${files.length}），守卫可能失效`);
    assert.ok(files.some(f => f.endsWith(path.join('manual', 'workspace.html'))), '手册没被扫到');
    const hits: string[] = [];
    for (const f of files) {
        const text = fs.readFileSync(f, 'utf8');
        for (const dev of DEV_VALUES) {
            if (text.includes(dev)) { hits.push(`${path.relative(REPO, f)}: ${dev}`); }
        }
    }
    assert.deepEqual(hits, []);
});

test(' chipContexts：没有 chips.json 为空；PDK 根下有 / 没有对应目录 → 已装 / 未装提示；没配 PDK 根不提示；能力表：已装 / 摘要不符 → 过期提示，需求文件的 gap', async () => {
    const ws = fs.mkdtempSync(path.join(fs.realpathSync(require('node:os').tmpdir()), 'chips-ctx-'));
    try {
        assert.deepEqual(await chipContexts([ws], '/nonexistent'), { chips: [] });
        fs.writeFileSync(path.join(ws, 'chips.json'), JSON.stringify({ chips: [
            { name: 'afe', kind: 'analog', pdk: 'ihp-sg13g2', paths: ['analog/**'] },
            { name: 'dig', kind: 'digital', pdk: 'sky130A', paths: ['rtl/**'] },
        ] }));
        const pdks = path.join(ws, 'pdks');
        fs.mkdirSync(path.join(pdks, 'ihp-sg13g2'), { recursive: true });
        const r = await chipContexts([ws], pdks);
        assert.deepEqual(r.chips.map(c => [c.chip, c.source, c.notices.map(n => n.kind)]), [['afe', 'legacy', []], ['dig', 'legacy', ['pdk-not-installed']]]);
        assert.equal(r.chips[1].notices[0].pdkRoot, pdks);
        const prev = process.env.PDK_ROOT;
        delete process.env.PDK_ROOT;
        try {
            assert.deepEqual((await chipContexts([ws])).chips.map(c => c.notices), [[], []], '没有 PDK 根：判断不了，不提示');
        } finally {
            if (prev !== undefined) {
                process.env.PDK_ROOT = prev;
            }
        }
        // 能力表：已装与 pdk_digest 按它判；需求文件里的 gap 经 basis_ref 读出
        fs.mkdirSync(path.join(ws, 'requirements'));
        fs.writeFileSync(path.join(ws, 'requirements', 'x.req.json'), JSON.stringify({ process_plan: { rev: 2, chips: [{
            chip: 'afe', kind: 'analog', proposal: { pdk: 'ihp-sg13g2', variant: null }, basis: [], alternatives: [], status: 'confirmed', confirmed_by: 'k', confirmed_at: 't',
            feasibility: [{ check: 'device_available', need: 'pn_modulator', result: 'gap', detail: 'no PN modulator' }, { check: 'x', result: 'pass', detail: 'ok' }] }] } }));
        const block: Record<string, unknown> = { pdk: 'ihp-sg13g2', variant: null, allow: {}, options: {}, basis_ref: 'requirements/x.req.json#process_plan/afe@rev2', confirmed: { by: 'k', at: 't', rev: 2 }, pdk_digest: 'old' };
        block.digest = processDigest(block);
        fs.writeFileSync(path.join(ws, 'chips.json'), JSON.stringify({ schema: 2, chips: [{ name: 'afe', kind: 'analog', pdk: 'ihp-sg13g2', paths: ['analog/**'], process: block }] }));
        fs.utimesSync(path.join(ws, 'chips.json'), new Date(), new Date(Date.now() + 3000));
        const withCaps = await chipContexts([ws], pdks, [{ id: 'ihp-sg13g2', installed: true, tree_digest: 'new' }]);
        assert.deepEqual(withCaps.chips[0].notices.map(n => n.kind), ['pdk-changed']);
        assert.equal(withCaps.chips[0].source, 'confirmed');
        assert.deepEqual(withCaps.chips[0].gaps, ['gap · pn_modulator: no PN modulator']);
        const noCaps = await chipContexts([ws], pdks, [{ id: 'ihp-sg13g2', installed: false, tree_digest: 'old' }]);
        assert.deepEqual(noCaps.chips[0].notices.map(n => n.kind), ['pdk-not-installed']);
        fs.writeFileSync(path.join(ws, 'chips.json'), '{ not json');
        // 缓存按修改时间：改写后强制 mtime 变化
        fs.utimesSync(path.join(ws, 'chips.json'), new Date(), new Date(Date.now() + 9000));
        const bad = await chipContexts([ws], pdks);
        assert.deepEqual(bad.chips, []);
        assert.ok(bad.error);
    } finally {
        fs.rmSync(ws, { recursive: true, force: true });
    }
});
