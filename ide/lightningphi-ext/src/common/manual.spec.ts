import { strict as assert } from 'assert';
import { test } from 'node:test';
import { fillManualFragments } from './manual';

const page = '<div class="cards">\n    <a href="a.html">A</a>\n    <!--lf:pro-cards-->\n    <a href="w.html">W</a>\n</div>\n';

test('目录页占位：有商业章节文件就补进去', () => {
    const out = fillManualFragments(page, name => name === 'pro-cards' ? '    <a href="d.html">D</a>\n' : undefined);
    assert.equal(out, '<div class="cards">\n    <a href="a.html">A</a>\n    <a href="d.html">D</a>\n    <a href="w.html">W</a>\n</div>\n');
});

test('目录页占位：没有商业章节文件（公开版）就整行删掉，不留占位', () => {
    const out = fillManualFragments(page, () => undefined);
    assert.equal(out, '<div class="cards">\n    <a href="a.html">A</a>\n    <a href="w.html">W</a>\n</div>\n');
    assert.ok(!out.includes('lf:'));
});

const orPage = '<p>a</p>\n<!--lf-or:model--><p>CE: enter your own key.</p>\n<!--/lf-or:model-->\n<p>b <!--lf-or:inline-->CE<!--/lf-or:inline--> c</p>\n';

test('lf-or：没有商业版文件（公开版）保留基础页面里的公开版文字', () => {
    const out = fillManualFragments(orPage, () => undefined);
    assert.equal(out, '<p>a</p>\n<p>CE: enter your own key.</p>\n\n<p>b CE c</p>\n');
    assert.ok(!out.includes('lf-or'));
});

test('lf-or：有商业版文件就整段取代；空文件 = 删掉这一段', () => {
    const out = fillManualFragments(orPage, name => name === 'model' ? '<p>The administrator configures the model.</p>\n' : name === 'inline' ? '' : undefined);
    assert.equal(out, '<p>a</p>\n<p>The administrator configures the model.</p>\n\n<p>b  c</p>\n');
});

test('lf-or：同一页里几处同名占位互不串；与 lf 占位可同页并存', () => {
    const page = '<!--lf-or:x-->A<!--/lf-or:x--> <!--lf-or:y-->B<!--/lf-or:y-->\n    <!--lf:cards-->\nend\n';
    assert.equal(fillManualFragments(page, name => name === 'y' ? 'PRO-B' : name === 'cards' ? '<i>c</i>\n' : undefined), 'A PRO-B\n<i>c</i>\nend\n');
});

// 手册页里每个 lf-or 都成对，且（商业仓里）每个名字有对应的 pro/ 文件，保证商业版的说法没有被公开版文字悄悄取代
import * as fs from 'fs';
import * as path from 'path';
const manualDir = path.resolve(__dirname, '../../manual');
test('手册页里的 lf-or 占位成对、名字不重复', () => {
    for (const f of fs.readdirSync(manualDir).filter(x => x.endsWith('.html'))) {
        const html = fs.readFileSync(path.join(manualDir, f), 'utf8');
        const opens = [...html.matchAll(/<!--lf-or:([\w-]+)-->/g)].map(m => m[1]);
        const closes = [...html.matchAll(/<!--\/lf-or:([\w-]+)-->/g)].map(m => m[1]);
        assert.deepEqual(opens, closes, f);
        assert.equal(new Set(opens).size, opens.length, `${f}: duplicate lf-or name`);
    }
});

test('公开版手册页（没有 pro/ 目录时）不含管理员配置模型、IHP 独占 DRC 之类的商业版说法', () => {
    const pages = ['home.html', 'agent.html', 'index.html', 'workspace.html', 'layout.html', 'schematic.html'];
    for (const f of pages) {
        const html = fillManualFragments(fs.readFileSync(path.join(manualDir, f), 'utf8'), () => undefined);
        assert.ok(!/configured by the administrator|contact your administrator|ask your administrator|not versioned|support IHP SG13G2 layouts|The platform provides/i.test(html), f);
        assert.ok(!html.includes('<!--lf'), `${f}: placeholder left over`);
    }
});

test('商业仓里：每个 lf-or 名字都有 pro/ 文件，并且是原来的商业版文字（不是空的，除非是仅 CE 的新增段落）', function () {
    const proDir = path.join(manualDir, 'pro');
    if (!fs.existsSync(proDir)) {
        return; // 公开版导出树：没有 pro/
    }
    const emptyAllowed = new Set(['agent-model-section', 'agent-model-toc']);
    for (const f of fs.readdirSync(manualDir).filter(x => x.endsWith('.html'))) {
        for (const m of fs.readFileSync(path.join(manualDir, f), 'utf8').matchAll(/<!--lf-or:([\w-]+)-->/g)) {
            const file = path.join(proDir, `${m[1]}.html`);
            assert.ok(fs.existsSync(file), `${f}: pro/${m[1]}.html missing`);
            assert.ok(emptyAllowed.has(m[1]) || fs.readFileSync(file, 'utf8').trim().length > 0, `pro/${m[1]}.html is empty`);
        }
    }
});
