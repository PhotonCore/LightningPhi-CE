import { strict as assert } from 'assert';
import { test } from 'node:test';
import { RunFs } from './run-stage-load';
import { TABLE_MAX_ROWS, buildChart, buildTable, isSafeRelPath, parseCsv, layerPropsFor, loadResultDirs, loadRunManifests, parseManifest, toBase64 } from './run-artifacts';

// 对应 mlir-accel-dse-v2 pic/devices/y_splitter_opt/result/manifest.json（docs/mlir/03-layout.md §11）
const SAMPLE = JSON.stringify({
    schema: 1, run_id: 'y_splitter_opt-20260927-053644', generated: '2026-10-21T19:46:22Z',
    spec: { path: 'pic/spec/nn-v1.pic.json', schema: 1, name: 'nn-v1', sha256: 'f48a' }, device: 'y_splitter_opt',
    artifacts: [
        {
            id: 'spectrum', kind: 'spectrum', path: 'y_splitter_opt.spectrum.csv', format: 'csv', title: 'Y 分束器功率传输谱（输入 o1）',
            x: { column: 'wavelength_nm', name: '波长', unit: 'nm' }, y: { name: '传输', unit: 'dB' },
            series: [{ column: 'o1_to_o2_db', label: 'o1→o2' }, { column: 'o1_to_o3_db', label: 'o1→o3' }],
        },
        { id: 'layout', kind: 'gds', path: 'y_splitter_opt.gds', format: 'gds', title: 'Y 分束器版图', lyp: 'y_splitter_opt.lyp', bbox_um: [4.7, 2.72] },
    ],
});
const SPECTRUM_CSV = 'wavelength_nm,o1_to_o2_db,o1_to_o3_db\n1530.0,-2.7739,-3.1276\n1533.5,-2.7445,-3.1157\n';

test('parseManifest: §11 样例（谱 + 版图）', () => {
    const m = parseManifest(SAMPLE);
    assert.equal(m.runId, 'y_splitter_opt-20260927-053644');
    assert.equal(m.device, 'y_splitter_opt');
    assert.equal(m.specName, 'nn-v1');
    assert.deepEqual(m.artifacts.map(a => [a.id, a.kind]), [['spectrum', 'spectrum'], ['layout', 'gds']]);
    assert.deepEqual(m.artifacts[0].series.map(s => s.label), ['o1→o2', 'o1→o3']);
    assert.equal(m.artifacts[1].lyp, 'y_splitter_opt.lyp');
    assert.deepEqual(m.artifacts[1].bboxUm, [4.7, 2.72]);
    assert.equal(m.skipped.length, 0);
});

test('parseManifest: 未知 kind、含 .. / 绝对路径、重复 id 的项跳过，不报错', () => {
    const m = parseManifest(JSON.stringify({
        schema: 1, artifacts: [
            { id: 'a', kind: 'power', path: 'a.csv' },
            { id: 'b', kind: 'spectrum', path: '../b.csv' },
            { id: 'c', kind: 'spectrum', path: '/etc/passwd' },
            { id: 'd', kind: 'eye', path: 'd.csv' },
            { id: 'd', kind: 'eye', path: 'd2.csv' },
            { id: 'e', kind: 'gds', path: 'e.gds', lyp: '../e.lyp' },
            null,
        ],
    }));
    assert.deepEqual(m.artifacts.map(a => a.id), ['d']);
    assert.deepEqual(m.skipped, [
        { id: 'a', title: 'a', reason: 'unsupported kind "power"' },
        { id: 'b', title: 'b', reason: 'unsafe path "../b.csv"' },
        { id: 'c', title: 'c', reason: 'unsafe path "/etc/passwd"' },
        { id: 'd', title: 'd', reason: 'duplicate id "d"' },
        { id: 'e', title: 'e', reason: 'unsafe lyp path "../e.lyp"' },
        { id: '#6', title: '#6', reason: 'missing kind' },
    ]);
});

test('parseManifest: 被跳过的项带 title；缺 kind / path 的项也列出', () => {
    const m = parseManifest(JSON.stringify({ schema: 1, artifacts: [
        { id: 'x', kind: 'waterfall', title: '瀑布图', path: 'x.csv' },
        { id: 'y', kind: 'table', title: '无路径' },
        { kind: 'wave', path: 'w.csv' },
        'str',
    ] }));
    assert.equal(m.artifacts.length, 0);
    assert.deepEqual(m.skipped.map(s => [s.id, s.title, s.reason]), [
        ['x', '瀑布图', 'unsupported kind "waterfall"'],
        ['y', '无路径', 'missing path'],
        ['w.csv', 'w.csv', 'unsupported kind "wave"'],
        ['#3', '#3', 'missing kind'],
    ]);
});

test('parseManifest table：kind 认得，columns 取 label / unit，缺省 label = column，无 column 的项丢掉', () => {
    const m = parseManifest(JSON.stringify({ schema: 1, artifacts: [
        { id: 't1', kind: 'table', path: 't1.csv', format: 'csv', title: '每通道插损', columns: [{ column: 'ch', label: '通道' }, { column: 'il', unit: 'dB' }, { label: 'no column' }] },
        { id: 't2', kind: 'table', path: 't2.json', format: 'json', title: '汇总' },
        { id: 't3', kind: 'table', path: 't3.json', columns: [] },
    ] }));
    assert.equal(m.skipped.length, 0);
    assert.deepEqual(m.artifacts.map(a => [a.id, a.kind]), [['t1', 'table'], ['t2', 'table'], ['t3', 'table']]);
    assert.deepEqual(m.artifacts[0].columns, [{ column: 'ch', label: '通道', unit: undefined }, { column: 'il', label: 'il', unit: 'dB' }]);
    assert.equal(m.artifacts[1].columns, undefined);
    assert.equal(m.artifacts[2].columns, undefined);
});

test('parseCsv：双引号字段可含逗号 / 换行 / 转义引号，空行忽略，BOM 去掉', () => {
    const c = parseCsv('\uFEFFa,b\r\n"x, y",2\n\n"he said ""hi""","l1\nl2"\n');
    assert.deepEqual(c.header, ['a', 'b']);
    assert.deepEqual(c.rows, [['x, y', '2'], ['he said "hi"', 'l1\nl2']]);
    assert.deepEqual(parseCsv(''), { header: [], rows: [] });
});

function tableDef(extra: Record<string, unknown> = {}) {
    return parseManifest(JSON.stringify({ schema: 1, artifacts: [{ id: 't', kind: 'table', path: 't.csv', format: 'csv', title: 't', ...extra }] })).artifacts[0];
}

test('buildTable csv：缺省显示全部列，值原样文本（不重新格式化数字）', () => {
    const t = buildTable(tableDef(), 'ch,il_db,ok\nch0,-1.500,true\nch1,0.10,\n');
    assert.deepEqual(t.columns.map(c => c.label), ['ch', 'il_db', 'ok']);
    assert.deepEqual(t.rows, [['ch0', '-1.500', 'true'], ['ch1', '0.10', '']]);
    assert.equal(t.total, 2);
});

test('buildTable csv：columns 选列并按其顺序排，label / unit 保留；不存在的列抛错', () => {
    const def = tableDef({ columns: [{ column: 'il_db', label: '插损', unit: 'dB' }, { column: 'ch' }] });
    const t = buildTable(def, 'ch,il_db,x\nch0,-1.5,9\n');
    assert.deepEqual(t.columns, [{ column: 'il_db', label: '插损', unit: 'dB' }, { column: 'ch', label: 'ch', unit: undefined }]);
    assert.deepEqual(t.rows, [['-1.5', 'ch0']]);
    assert.throws(() => buildTable(tableDef({ columns: [{ column: 'nope' }] }), 'ch,il_db\nch0,1\n'), /column "nope" not found/);
});

test('buildTable json 数组：列取各元素键的并集（首次出现顺序），缺的键为空，null / 布尔 / 数字按文本', () => {
    const def = tableDef({ path: 't.json', format: 'json' });
    const t = buildTable(def, JSON.stringify([{ a: 1, b: 'x' }, { b: null, c: true }, { a: 2.5 }]));
    assert.deepEqual(t.columns.map(c => c.column), ['a', 'b', 'c']);
    assert.deepEqual(t.rows, [['1', 'x', ''], ['', 'null', 'true'], ['2.5', '', '']]);
    assert.equal(t.total, 3);
});

test('buildTable json 对象：按 key / value 两列展示', () => {
    const t = buildTable(tableDef({ path: 'kv.json', format: 'json' }), '{"fsr_nm": 12.5, "name": "x", "locked": false}');
    assert.deepEqual(t.columns.map(c => c.label), ['key', 'value']);
    assert.deepEqual(t.rows, [['fsr_nm', '12.5'], ['name', 'x'], ['locked', 'false']]);
});

test('buildTable：format 缺省按扩展名；json 里有嵌套值 / 非对象元素 / 坏 JSON、不认识的格式都抛错', () => {
    const noFormat = parseManifest(JSON.stringify({ schema: 1, artifacts: [{ id: 't', kind: 'table', path: 'kv.json' }] })).artifacts[0];
    assert.deepEqual(buildTable(noFormat, '{"a":1}').rows, [['a', '1']]);
    const def = tableDef({ path: 't.json', format: 'json' });
    assert.throws(() => buildTable(def, '[{"a":{"b":1}}]'), /must be flat/);
    assert.throws(() => buildTable(def, '{"a":[1]}'), /must be flat/);
    assert.throws(() => buildTable(def, '[1,2]'), /array of flat objects/);
    assert.throws(() => buildTable(def, '3'), /flat object/);
    assert.throws(() => buildTable(def, '{nope'), /not valid JSON/);
    assert.throws(() => buildTable(tableDef({ path: 't.xlsx', format: 'xlsx' }), ''), /unsupported table format "xlsx"/);
});

test('buildTable：至多 TABLE_MAX_ROWS 行，超出时 total 给总行数（csv 与 json 同）', () => {
    assert.equal(TABLE_MAX_ROWS, 500);
    const n = TABLE_MAX_ROWS + 37;
    const csv = ['i'].concat(Array.from({ length: n }, (_, i) => String(i))).join('\n');
    const t = buildTable(tableDef(), csv);
    assert.equal(t.rows.length, TABLE_MAX_ROWS);
    assert.equal(t.total, n);
    assert.deepEqual(t.rows[TABLE_MAX_ROWS - 1], [String(TABLE_MAX_ROWS - 1)]);
    const j = buildTable(tableDef({ path: 't.json', format: 'json' }), JSON.stringify(Array.from({ length: n }, (_, i) => ({ i }))));
    assert.equal(j.rows.length, TABLE_MAX_ROWS);
    assert.equal(j.total, n);
    const exact = buildTable(tableDef(), ['i'].concat(Array.from({ length: TABLE_MAX_ROWS }, (_, i) => String(i))).join('\n'));
    assert.equal(exact.rows.length, exact.total);
});

test('buildTable：空数据 / 只有表头 → 0 行', () => {
    assert.deepEqual(buildTable(tableDef({ path: 'e.json', format: 'json' }), '[]').rows, []);
    const t = buildTable(tableDef(), 'a,b\n');
    assert.equal(t.total, 0);
    assert.deepEqual(t.columns.map(c => c.column), ['a', 'b']);
});

test('parseManifest: 坏 JSON / 缺 schema / 更新的 schema / artifacts 不是数组 都抛错', () => {
    assert.throws(() => parseManifest('{nope'), /not valid JSON/);
    assert.throws(() => parseManifest('[]'), /top level/);
    assert.throws(() => parseManifest('{"artifacts":[]}'), /schema/);
    assert.throws(() => parseManifest('{"schema":2,"artifacts":[]}'), /newer/);
    assert.throws(() => parseManifest('{"schema":1}'), /artifacts/);
});

test('isSafeRelPath', () => {
    assert.ok(isSafeRelPath('a/b.csv'));
    for (const bad of ['', '/a', '../a', 'a/../b', 'a\\b', 'C:/a', 1, undefined]) {
        assert.equal(isSafeRelPath(bad), false, String(bad));
    }
});

test('buildChart spectrum：按 manifest 的 x.column 与 series 取列，轴标签带单位', () => {
    const def = parseManifest(SAMPLE).artifacts[0];
    const c = buildChart(def, SPECTRUM_CSV);
    assert.equal(c.kind, 'lines');
    assert.equal(c.xLabel, '波长 (nm)');
    assert.equal(c.yLabel, '传输 (dB)');
    assert.equal(c.yLog, false);
    assert.deepEqual(c.series.map(s => s.label), ['o1→o2', 'o1→o3']);
    assert.deepEqual(c.series[1].points, [[1530, -3.1276], [1533.5, -3.1157]]);
});

test('buildChart：缺列抛错；缺值 / NaN 的点丢掉；没写 series 时画除横轴外的所有列', () => {
    const def = parseManifest(SAMPLE).artifacts[0];
    assert.throws(() => buildChart(def, 'wavelength_nm,other\n1,2\n'), /column "o1_to_o2_db" not found/);
    const bare = { ...def, series: [], x: undefined };
    const c = buildChart(bare, 'wl,a,b\n1,2,\n2,NaN,5\n3,4,6\n\n');
    assert.deepEqual(c.series.map(s => s.label), ['a', 'b']);
    assert.deepEqual(c.series[0].points, [[1, 2], [3, 4]]);
    assert.deepEqual(c.series[1].points, [[2, 5], [3, 6]]);
    assert.throws(() => buildChart(def, ''), /not found/, '空文件');
});

test('buildChart ber：y.scale=log 传到 yLog', () => {
    const m = parseManifest(JSON.stringify({ schema: 1, artifacts: [{ id: 'ber', kind: 'ber', path: 'b.csv', x: { column: 'phase_ui', name: '采样相位', unit: 'UI' }, y: { name: 'BER', scale: 'log' }, series: [{ column: 'ch0', label: 'ch0' }] }] }));
    const c = buildChart(m.artifacts[0], 'phase_ui,ch0\n0,1e-3\n0.5,1e-12\n');
    assert.equal(c.yLog, true);
    assert.deepEqual(c.series[0].points, [[0, 1e-3], [0.5, 1e-12]]);
});

test('parseManifest + buildChart crosstalk：kind 认得，复用折线路径，纵轴默认线性', () => {
    const m = parseManifest(JSON.stringify({ schema: 1, artifacts: [{
        id: 'xt', kind: 'crosstalk', path: 'xt.csv', format: 'csv', title: '相邻通道最差串扰抑制 vs 负载 Q',
        x: { column: 'q', name: '负载 Q' }, y: { name: '串扰抑制', unit: 'dB' },
        series: [{ column: 'optical_db', label: '光域' }, { column: 'electrical_db', label: '电域' }],
    }] }));
    assert.deepEqual(m.artifacts.map(a => [a.id, a.kind]), [['xt', 'crosstalk']]);
    assert.equal(m.skipped.length, 0);
    const c = buildChart(m.artifacts[0], 'q,optical_db,electrical_db\n1000,-30.5,-45\n2000,-28,-44.5\n');
    assert.equal(c.kind, 'lines');
    assert.equal(c.yLog, false);
    assert.equal(c.xLabel, '负载 Q');
    assert.equal(c.yLabel, '串扰抑制 (dB)');
    assert.deepEqual(c.series.map(s => s.label), ['光域', '电域']);
    assert.deepEqual(c.series[0].points, [[1000, -30.5], [2000, -28]]);
    assert.throws(() => buildChart(m.artifacts[0], 'q,optical_db\n1,2\n'), /column "electrical_db" not found/);
});

test('buildChart eye：长表 trace,t_ps,v_mv 按 trace 分组', () => {
    const m = parseManifest(JSON.stringify({ schema: 1, artifacts: [{ id: 'eye0', kind: 'eye', path: 'e.csv', x: { name: '时间', unit: 'ps' }, y: { name: '幅度', unit: 'mV' } }] }));
    const c = buildChart(m.artifacts[0], 'trace,t_ps,v_mv\n0,0,1\n0,1,2\n1,0,3\n1,1,4\n');
    assert.equal(c.kind, 'eye');
    assert.deepEqual(c.series.map(s => s.label), ['0', '1']);
    assert.deepEqual(c.series[1].points, [[0, 3], [1, 4]]);
    assert.equal(c.xLabel, '时间 (ps)');
});

// 谱 / 眼图 / BER / 串扰与 manifest 的解析断言由旧的视图专属解析测试原样迁来（只改了导入）

function memFs(files: Record<string, string>, mtimes: Record<string, number> = {}): RunFs {
    return {
        listDirs: async dir => [...new Set(Object.keys(files).filter(f => f.startsWith(`${dir}/`)).map(f => f.slice(dir.length + 1).split('/')[0]))],
        readText: async p => files[p],
        mtimeMs: async p => p in files ? mtimes[p] ?? 0 : undefined,
    };
}

const manifestAt = (generated: string, runId: string, artifacts: unknown[] = []) => JSON.stringify({ schema: 1, run_id: runId, generated, artifacts });

test('loadRunManifests：运行目录下每个环节一个 manifest，环节 id 取子目录名并排序；没有 manifest 的环节不出现', async () => {
    const reads = await loadRunManifests(memFs({
        '/ws/out/runs/r/pic/manifest.json': manifestAt('2026-10-02T00:00:00Z', 'p'),
        '/ws/out/runs/r/extra/manifest.json': manifestAt('2026-10-03T00:00:00Z', 'c'),
        '/ws/out/runs/r/dse/stage.json': '{}',
    }), '/ws/out/runs/r');
    assert.deepEqual(reads.map(r => [r.stage, r.dir, r.manifest?.runId]), [['extra', '/ws/out/runs/r/extra', 'c'], ['pic', '/ws/out/runs/r/pic', 'p']]);
    assert.deepEqual(await loadRunManifests(memFs({}), '/ws/out/runs/none'), []);
});

test('loadRunManifests：stage.json 标 incomplete 的环节带 incomplete 标记，产物照常列出；ok 的环节没有这个键', async () => {
    const reads = await loadRunManifests(memFs({
        '/ws/out/runs/r/drv/manifest.json': manifestAt('2026-10-02T00:00:00Z', 'd'),
        '/ws/out/runs/r/drv/stage.json': JSON.stringify({ status: 'failed', incomplete: true, error: 'disk quota exceeded' }),
        '/ws/out/runs/r/pic/manifest.json': manifestAt('2026-10-02T00:00:00Z', 'p'),
        '/ws/out/runs/r/pic/stage.json': JSON.stringify({ status: 'ok' }),
    }), '/ws/out/runs/r');
    assert.deepEqual(reads.map(r => [r.stage, r.incomplete]), [['drv', true], ['pic', undefined]]);
    assert.equal(reads[0].manifest?.runId, 'd');
});

test('loadRunManifests：坏 manifest 在该环节记 error，不影响别的环节', async () => {
    const reads = await loadRunManifests(memFs({
        '/ws/out/runs/r/a/manifest.json': '{oops',
        '/ws/out/runs/r/b/manifest.json': manifestAt('2026-10-01T00:00:00Z', 'ok'),
    }), '/ws/out/runs/r');
    assert.equal(reads.length, 2);
    assert.match(reads[0].error!, /not valid JSON/);
    assert.equal(reads[1].manifest?.runId, 'ok');
});

const stageWith = (artifacts: unknown[]) => JSON.stringify({ schema: 1, stage: 's', status: 'ok', artifacts });

test('loadRunManifests：stage.json 里 kind=pic_spec 的产物列入该环节；没有 manifest 的 dse 环节也出现', async () => {
    const reads = await loadRunManifests(memFs({
        '/ws/out/runs/r/pic/manifest.json': manifestAt('2026-10-02T00:00:00Z', 'p'),
        '/ws/out/runs/r/pic/stage.json': stageWith([{ path: 'link_report.json', kind: 'json' }, { path: 'link-4ch-200ghz.pic.json', kind: 'pic_spec' }, { path: 'link-4ch-200ghz.pic.json', kind: 'pic_spec' }]),
        '/ws/out/runs/r/dse/stage.json': stageWith([{ path: 'pic/b.pic.json', kind: 'pic_spec' }, { path: 'pic/a.pic.json', kind: 'pic_spec' }]),
        '/ws/out/runs/r/drv/stage.json': stageWith([{ path: 'x.csv', kind: 'csv' }]),
    }), '/ws/out/runs/r');
    assert.deepEqual(reads.map(r => [r.stage, r.manifest?.runId, r.specs]), [['dse', undefined, ['pic/a.pic.json', 'pic/b.pic.json']], ['pic', 'p', ['link-4ch-200ghz.pic.json']]]);
});

test('loadRunManifests：pic_spec 路径不安全（绝对 / .. / 反斜杠 / 非字符串）、坏 stage.json、artifacts 不是数组都按没有处理，不影响 manifest', async () => {
    const reads = await loadRunManifests(memFs({
        '/ws/out/runs/r/a/manifest.json': manifestAt('2026-10-01T00:00:00Z', 'a'),
        '/ws/out/runs/r/a/stage.json': stageWith([{ path: '/etc/x.pic.json', kind: 'pic_spec' }, { path: '../x.pic.json', kind: 'pic_spec' }, { path: 'a\\b.pic.json', kind: 'pic_spec' }, { path: 3, kind: 'pic_spec' }, null, 'str']),
        '/ws/out/runs/r/b/manifest.json': manifestAt('2026-10-01T00:00:00Z', 'b'),
        '/ws/out/runs/r/b/stage.json': '{oops',
        '/ws/out/runs/r/c/stage.json': JSON.stringify({ artifacts: 'nope' }),
    }), '/ws/out/runs/r');
    assert.deepEqual(reads.map(r => [r.stage, r.manifest?.runId, r.specs]), [['a', 'a', []], ['b', 'b', []]]);
});

const EXTRA_DIRS = ['out/link', 'analog/afe/drv/results', 'analog/afe/rx/results'];

test('loadResultDirs：器件结果与扩展给的自定目录都找，id 是相对路径；最新的在前；没有 manifest 的目录不出现；没给自定目录就只找器件结果', async () => {
    const files = {
        '/ws/pic/devices/a/result/manifest.json': manifestAt('2026-10-01T00:00:00Z', 'old'),
        '/ws/pic/devices/b/result/b.gds': '',
        '/ws/out/link/manifest.json': manifestAt('2026-10-03T00:00:00Z', 'link'),
        '/ws/out/link/link_report.json': '{"schema":1}',
        '/ws/analog/afe/drv/results/manifest.json': manifestAt('2026-10-02T00:00:00Z', 'drv'),
        '/ws/analog/afe/other/results/manifest.json': manifestAt('2026-10-04T00:00:00Z', 'ignored'),
        '/ws/out/runs/r/pic/manifest.json': manifestAt('2026-10-05T00:00:00Z', 'in-run'),
    };
    const dirs = await loadResultDirs(memFs(files), '/ws', EXTRA_DIRS);
    assert.deepEqual((await loadResultDirs(memFs(files), '/ws')).map(d => d.id), ['pic/devices/a/result']);
    assert.deepEqual(dirs.map(d => [d.id, d.manifest?.runId]), [['out/link', 'link'], ['analog/afe/drv/results', 'drv'], ['pic/devices/a/result', 'old']]);
    assert.equal(dirs[0].dir, '/ws/out/link');
    assert.deepEqual(await loadResultDirs(memFs({}), '/ws'), []);
});

test('loadResultDirs：坏 manifest 记 error，排在可读的后面', async () => {
    const dirs = await loadResultDirs(memFs({
        '/ws/pic/devices/a/result/manifest.json': '{oops',
        '/ws/pic/devices/b/result/manifest.json': manifestAt('2026-10-01T00:00:00Z', 'ok'),
    }), '/ws');
    assert.deepEqual(dirs.map(d => [d.id, !!d.manifest, !!d.error]), [['pic/devices/b/result', true, false], ['pic/devices/a/result', false, true]]);
});

const GDS = { id: 'layout', kind: 'gds', path: 'ring.gds', format: 'gds', lyp: 'ring.lyp' };

test('layerPropsFor：manifest 里列出这个 gds 且 lyp 文件存在 → lyp 的绝对路径', async () => {
    const fs = memFs({
        '/ws/out/runs/r/layout/manifest.json': manifestAt('2026-10-01T00:00:00Z', 'r', [GDS]),
        '/ws/out/runs/r/layout/ring.gds': '', '/ws/out/runs/r/layout/ring.lyp': '<lyp/>',
    });
    assert.equal(await layerPropsFor(fs, '/ws', '/ws/out/runs/r/layout/ring.gds'), '/ws/out/runs/r/layout/ring.lyp');
});

test('layerPropsFor：向上找；lyp 不存在、文件没被列出、manifest 坏 / 不是产物索引（旧版 PDS 运行记录）都是没有', async () => {
    const files = {
        '/ws/out/runs/r/layout/manifest.json': manifestAt('2026-10-01T00:00:00Z', 'r', [GDS]),
        '/ws/out/runs/r/layout/sub/x.gds': '',
        '/ws/out/runs/r/layout/ring.gds': '',
        '/ws/out/pic/runs/p1/manifest.json': JSON.stringify({ id: 'p1', device: 'ring', status: 'done' }),
        '/ws/out/pic/runs/p1/structure.gds': '',
        '/ws/out/runs/bad/layout/manifest.json': '{oops',
        '/ws/out/runs/bad/layout/ring.gds': '',
    };
    assert.equal(await layerPropsFor(memFs(files), '/ws', '/ws/out/runs/r/layout/ring.gds'), undefined);
    assert.equal(await layerPropsFor(memFs({ ...files, '/ws/out/runs/r/layout/ring.lyp': '<lyp/>' }), '/ws', '/ws/out/runs/r/layout/ring.gds'), '/ws/out/runs/r/layout/ring.lyp');
    assert.equal(await layerPropsFor(memFs(files), '/ws', '/ws/out/runs/r/layout/sub/x.gds'), undefined);
    assert.equal(await layerPropsFor(memFs(files), '/ws', '/ws/out/pic/runs/p1/structure.gds'), undefined);
    assert.equal(await layerPropsFor(memFs(files), '/ws', '/ws/out/runs/bad/layout/ring.gds'), undefined);
    assert.equal(await layerPropsFor(memFs(files), '/elsewhere/ring.gds', '/elsewhere/ring.gds'), undefined);
});

test('toBase64：与 Buffer 一致，大数组分块不爆栈', () => {
    const big = new Uint8Array(100_000).map((_, i) => i % 251);
    assert.equal(toBase64(big), Buffer.from(big).toString('base64'));
    assert.equal(toBase64(new Uint8Array()), '');
});
