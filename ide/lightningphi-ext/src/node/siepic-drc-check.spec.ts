import { strict as assert } from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { readSiepicDrc } from './siepic-drc-check';

// Layout 的 EBeam 规则检查入口：只认检查过这份版图内容（input_sha256）的 siepic_drc 记录；没有就是未运行，不是 0。

const sha = (b: string) => crypto.createHash('sha256').update(b).digest('hex');
const DRC = (input: string, total: number) => ({
    violations_total: total, by_rule: total ? [{ rule: 'wg_width', count: total, description: 'min width' }] : [], rules_total: 12, top_cell: 'top', input_sha256: sha(input),
});

function ws(files: Record<string, string>): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'siepicdrc-'));
    for (const [rel, c] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), c);
    }
    return root;
}

test('版图内容一致的 siepic_drc 记录：违规数、规则明细、报告路径', async () => {
    const root = ws({ 'chip/a.gds': 'GDS-A', 'out/runs/r1/siepic_drc/drc.json': JSON.stringify(DRC('GDS-A', 2)), 'out/runs/r1/siepic_drc/drc.lyrdb': '<x/>' });
    const c = await readSiepicDrc([root], path.join(root, 'chip/a.gds'));
    assert.equal(c.state, 'checked');
    assert.equal(c.total, 2);
    assert.equal(c.run, 'r1');
    assert.equal(c.rulesTotal, 12);
    assert.deepEqual(c.byRule, [{ rule: 'wg_width', count: 2, description: 'min width' }]);
    assert.equal(c.report, path.join(root, 'out/runs/r1/siepic_drc/drc.lyrdb'));
});

test('0 个违规是 checked / total 0；版图改过后旧记录不算（未运行，不是 0）', async () => {
    const root = ws({ 'a.gds': 'v1', 'out/runs/r1/siepic_drc/drc.json': JSON.stringify(DRC('v1', 0)) });
    assert.equal((await readSiepicDrc([root], path.join(root, 'a.gds'))).total, 0);
    fs.writeFileSync(path.join(root, 'a.gds'), 'v2 changed');
    assert.deepEqual(await readSiepicDrc([root], path.join(root, 'a.gds')), { state: 'unchecked' });
});

test('多次运行取最近一次一致的；工作区模式的 runs/ 也认；坏 drc.json 与别的版图的记录跳过', async () => {
    const root = ws({
        'a.gds': 'GDS', 'out/runs/old/siepic_drc/drc.json': JSON.stringify(DRC('GDS', 5)),
        'runs/bad/siepic_drc/drc.json': '{not json', 'runs/other/siepic_drc/drc.json': JSON.stringify(DRC('other file', 9)),
    });
    const t = new Date(Date.now() + 60_000);
    fs.mkdirSync(path.join(root, 'runs/new/siepic_drc'), { recursive: true });
    fs.writeFileSync(path.join(root, 'runs/new/siepic_drc/drc.json'), JSON.stringify(DRC('GDS', 1)));
    fs.utimesSync(path.join(root, 'runs/new/siepic_drc/drc.json'), t, t);
    const c = await readSiepicDrc([root], path.join(root, 'a.gds'));
    assert.equal(c.run, 'new');
    assert.equal(c.total, 1);
    assert.equal(c.report, undefined);
});

test('没有运行目录 / 文件不在任何根下：未运行', async () => {
    const root = ws({ 'a.gds': 'x' });
    assert.deepEqual(await readSiepicDrc([root], path.join(root, 'a.gds')), { state: 'unchecked' });
    assert.deepEqual(await readSiepicDrc([root], '/nonexistent/a.gds'), { state: 'unchecked' });
});
