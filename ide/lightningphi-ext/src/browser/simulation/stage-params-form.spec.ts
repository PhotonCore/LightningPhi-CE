import { strict as assert } from 'assert';
import { test } from 'node:test';
import { ParamsSchema, parseParamsSchema, renderParams } from '../../common/flow-params';
import { CONFIG_PREVIEW_SHOWN, FormField, commandWithParams, configPreview, evaluateForm, exclusiveNotes, formFields, keepKnown, missingParamsReason, paramsOf, valuesOf } from './stage-params-form';

//：params_schema → 表单模型（规则在 common/flow-params.ts，这里只测表单到 params 的映射与错误归属）

const RAW = {
    params: {
        n_ch: { type: 'integer', minimum: 1, maximum: 64, flag: '--n-ch', description: 'Channel count' },
        spacing_ghz: { type: 'number', minimum: 10, maximum: 400, flag: '--spacing-ghz' },
        no_ngspice: { type: 'boolean', flag: '--no-ngspice' },
        variant: { type: 'string', enum: ['cmos', 'bicmos'], flag: '--variant' },
        target: { type: 'string', pattern: '^[a-z0-9_/-]+$', maxLength: 64, flag: '--target' },
        pdk: { type: 'string', pattern: '^[a-z0-9_]+$', maxLength: 16, flag: '--pdk' },
        set: { type: 'object', flag: '--set', as: 'kv', properties: { vdd: { type: 'number', minimum: 0.5, maximum: 1.5 }, mode: { type: 'string', enum: ['a', 'b'] } } },
        config: {
            type: 'object', flag: '--config', as: 'json_file',
            properties: {
                grid: { type: 'object', properties: { n: { type: 'integer', minimum: 1, maximum: 64 }, fast: { type: 'boolean' } } },
                lambdas_nm: { type: 'array', items: { type: 'number', minimum: 1260, maximum: 1630 }, maxItems: 4 },
            },
        },
    },
    required: ['n_ch'],
    exclusive: [['target', 'spec'], ['target', 'pdk']],
};

const schema = (): ParamsSchema => {
    const r = parseParamsSchema(RAW);
    assert.ok('schema' in r, 'error' in r ? r.error : '');
    return r.schema;
};
const CTX = { run: 'r1', stage: 'pic' };
const find = (fields: FormField[], path: string): FormField => {
    const walk = (fs: FormField[]): FormField | undefined => fs.flatMap(f => [f, ...f.children ? [walk(f.children)] : []]).find(f => f?.path === path) as FormField | undefined;
    const f = walk(fields);
    assert.ok(f, path);
    return f;
};

test('formFields：schema 每种类型对应一种控件，范围 / 枚举 / 必填 / 描述带上', () => {
    const fields = formFields(schema());
    assert.deepEqual(fields.map(f => [f.path, f.kind]), [['n_ch', 'integer'], ['spacing_ghz', 'number'], ['no_ngspice', 'boolean'], ['variant', 'enum'],
        ['target', 'text'], ['pdk', 'text'], ['set', 'group'], ['config', 'group']]);
    const n = find(fields, 'n_ch');
    assert.equal(n.required, true);
    assert.equal(n.hint, '1 – 64');
    assert.equal(n.description, 'Channel count');
    assert.equal(n.flag, '--n-ch');
    assert.equal(find(fields, 'spacing_ghz').required, false);
    assert.deepEqual(find(fields, 'variant').options, ['cmos', 'bicmos']);
    assert.match(find(fields, 'target').hint!, /pattern \^\[a-z0-9_\/-\]\+\$, up to 64 characters/);
    assert.equal(find(fields, 'set').as, 'kv');
    assert.deepEqual(find(fields, 'set').children!.map(c => [c.path, c.kind]), [['set.vdd', 'number'], ['set.mode', 'enum']]);
    assert.equal(find(fields, 'config').as, 'json_file');
    assert.equal(find(fields, 'config.grid.n').hint, '1 – 64');
    assert.equal(find(fields, 'config.grid.fast').nested, true);
    assert.equal(find(fields, 'config.lambdas_nm').kind, 'list');
    assert.match(find(fields, 'config.lambdas_nm').hint!, /number 1260 – 1630, comma separated, 0–4 items/);
});

test('exclusiveNotes：只列表单里有的 param，design / spec 不出现', () => {
    assert.deepEqual(exclusiveNotes(schema()), [['target', 'pdk']]);
});

test('paramsOf：没填的不进 params；数字文本转成数字；布尔勾选 / 三态', () => {
    const fields = formFields(schema());
    assert.deepEqual(paramsOf(fields, {}), {});
    assert.deepEqual(paramsOf(fields, { n_ch: ' 8 ', spacing_ghz: '100.5', no_ngspice: 'true', variant: 'cmos', 'set.vdd': '1.2', 'config.grid.n': '4', 'config.grid.fast': 'false',
        'config.lambdas_nm': '1310, 1550' }), {
        n_ch: 8, spacing_ghz: 100.5, no_ngspice: true, variant: 'cmos', set: { vdd: 1.2 }, config: { grid: { n: 4, fast: false }, lambdas_nm: [1310, 1550] },
    });
    assert.deepEqual(paramsOf(fields, { n_ch: '', no_ngspice: '', 'config.grid.fast': '' }), {});
});

test('paramsOf：不是数字的文本原样交给校验（报类型错），不被悄悄改成 0 / NaN', () => {
    const fields = formFields(schema());
    assert.deepEqual(paramsOf(fields, { n_ch: 'abc', spacing_ghz: '0x10' }), { n_ch: 'abc', spacing_ghz: '0x10' });
});

test('evaluateForm：全空时只缺必填，且错误挂在 n_ch 上', () => {
    const fields = formFields(schema());
    const r = evaluateForm(schema(), fields, {}, CTX);
    assert.equal(r.rendered, undefined);
    assert.deepEqual(r.fieldErrors, { n_ch: ['is required'] });
    assert.deepEqual(r.general, []);
});

test('evaluateForm：必填填好，渲染结果与直接 renderParams 逐字节一致', () => {
    const fields = formFields(schema());
    const values = { n_ch: '8', spacing_ghz: '100', no_ngspice: 'true', variant: 'bicmos', 'set.vdd': '1.2', 'config.grid.n': '4', 'config.lambdas_nm': '1310,1550' };
    const r = evaluateForm(schema(), fields, values, CTX);
    assert.ok(r.rendered, JSON.stringify(r));
    assert.deepEqual(r.rendered, renderParams(schema(), r.params, CTX));
    assert.deepEqual(r.rendered!.args, ["--n-ch '8'", "--spacing-ghz '100'", '--no-ngspice', "--variant 'bicmos'", "--set vdd='1.2'", "--config 'out/runs/r1/pic_config.json'"]);
    assert.equal(r.rendered!.config!.text, '{\n  "grid": {\n    "n": 4\n  },\n  "lambdas_nm": [\n    1310,\n    1550\n  ]\n}\n');
});

test('evaluateForm：越界 / 类型错 / 注入字符串被拒，错误挂在对应字段（含嵌套与列表元素）', () => {
    const fields = formFields(schema());
    const r = evaluateForm(schema(), fields, { n_ch: '65', spacing_ghz: 'fast', target: 'a; rm -rf /', 'set.vdd': '9', 'config.grid.n': '0', 'config.lambdas_nm': '1310, 99' }, CTX);
    assert.equal(r.rendered, undefined);
    assert.deepEqual(Object.keys(r.fieldErrors).sort(), ['config.grid.n', 'config.lambdas_nm', 'n_ch', 'set.vdd', 'spacing_ghz', 'target']);
    assert.match(r.fieldErrors.n_ch[0], /must be between 1 and 64, got 65/);
    assert.match(r.fieldErrors.spacing_ghz[0], /must be a finite number, got string/);
    assert.match(r.fieldErrors.target[0], /does not match pattern/);
    assert.match(r.fieldErrors['config.lambdas_nm'][0], /^config\.lambdas_nm\[1\] must be between 1260 and 1630, got 99/);
    assert.deepEqual(r.general, []);
});

test('evaluateForm：表单拒绝的输入 = 工具层拒绝的输入（同一批 params 的错误条数与文案一致）', () => {
    const fields = formFields(schema());
    const values = { n_ch: '0', variant: '', target: '-x', 'set.mode': 'c', pdk: 'a b' };
    const r = evaluateForm(schema(), fields, values, CTX);
    const tool = renderParams(schema(), r.params, CTX);
    assert.ok('errors' in tool);
    const shown = [...Object.entries(r.fieldErrors).flatMap(([p, es]) => es.map(e => `${p} ${e}`)), ...r.general];
    assert.equal(shown.length, tool.errors.length);
    for (const e of tool.errors) {
        assert.ok(shown.some(s => s === e), `${e} not shown (${shown.join(' | ')})`);
    }
});

test('evaluateForm：互斥冲突挂在涉及的每个字段上', () => {
    const fields = formFields(schema());
    const r = evaluateForm(schema(), fields, { n_ch: '1', target: 'dse', pdk: 'sky130' }, CTX);
    assert.equal(r.rendered, undefined);
    assert.deepEqual(r.fieldErrors.target, ['target and pdk cannot be given together']);
    assert.deepEqual(r.fieldErrors.pdk, ['target and pdk cannot be given together']);
    assert.deepEqual(r.general, []);
});

test('evaluateForm：必填的布尔不勾选 = false（不渲染，也不算缺）', () => {
    const raw = { params: { go: { type: 'boolean', flag: '--go' } }, required: ['go'] };
    const parsed = parseParamsSchema(raw);
    assert.ok('schema' in parsed);
    const fields = formFields(parsed.schema);
    const r = evaluateForm(parsed.schema, fields, {}, CTX);
    assert.deepEqual(r.rendered, { args: [] });
});

test('命令：params 全空 / 全空值时与原命令逐字节一致；有值时按声明顺序追加', () => {
    const fields = formFields(schema());
    const base = "scripts/photonics-tools.sh exec python3 pic/run.py --run out/runs/r1";
    const empty = evaluateForm({ ...schema(), required: [] }, fields, { no_ngspice: '', 'set.vdd': '' }, CTX);
    assert.equal(commandWithParams(base, empty.rendered), base);
    assert.equal(commandWithParams(base, undefined), base);
    const full = evaluateForm(schema(), fields, { variant: 'cmos', n_ch: '2' }, CTX);
    assert.equal(commandWithParams(base, full.rendered), `${base} --n-ch '2' --variant 'cmos'`);
});

test('configPreview：与审批框同一截断口径', () => {
    const short = configPreview({ rel: 'out/runs/r1/pic_config.json', text: '{}\n' });
    assert.deepEqual(short, { path: 'out/runs/r1/pic_config.json', content: '{}\n', truncated: false });
    const long = configPreview({ rel: 'p', text: 'x'.repeat(CONFIG_PREVIEW_SHOWN + 1) });
    assert.equal(long.truncated, true);
    assert.equal(long.content.length, CONFIG_PREVIEW_SHOWN);
});

test('missingParamsReason：有必填项的环节在接力里被拒绝，没有 schema / 没有必填项不拒绝', () => {
    assert.equal(missingParamsReason('pic', schema(), 'r1'), 'Stage pic needs parameters (n_ch is required): start it with its own Run first.');
    assert.equal(missingParamsReason('pic', { ...schema(), required: [] }, 'r1'), undefined);
    assert.equal(missingParamsReason('pic', undefined, 'r1'), undefined);
});

// ----：label / unit 显示 ---------------------------------------------

const labelled = (): ParamsSchema => {
    const raw = JSON.parse(JSON.stringify(RAW));
    raw.params.n_ch.label = 'Channels';
    raw.params.spacing_ghz.label = 'Channel spacing';
    raw.params.spacing_ghz.unit = 'GHz';
    raw.params.set.label = 'Overrides';
    raw.params.set.properties.vdd.unit = 'V';
    raw.params.config.properties.lambdas_nm.unit = 'nm';
    const r = parseParamsSchema(raw);
    assert.ok('schema' in r, 'error' in r ? r.error : '');
    return r.schema;
};

test('formFields：label / unit 带到字段上，范围提示带单位；没写的字段不出现这两个键，key / path 不变', () => {
    const fields = formFields(labelled());
    const spacing = find(fields, 'spacing_ghz');
    assert.equal(spacing.label, 'Channel spacing');
    assert.equal(spacing.unit, 'GHz');
    assert.equal(spacing.hint, '10 – 400 GHz');
    assert.equal(spacing.key, 'spacing_ghz');
    assert.equal(find(fields, 'n_ch').label, 'Channels');
    assert.equal('unit' in find(fields, 'n_ch'), false);
    assert.equal(find(fields, 'n_ch').hint, '1 – 64');
    assert.equal('label' in find(fields, 'variant'), false);
    assert.equal(find(fields, 'set').label, 'Overrides');
    assert.equal(find(fields, 'set.vdd').unit, 'V');
    assert.equal(find(fields, 'set.vdd').hint, '0.5 – 1.5 V');
    assert.match(find(fields, 'config.lambdas_nm').hint!, /number 1260 – 1630 nm, comma separated/);
});

test('label / unit 不改变表单到 params 的映射、错误归属与命令', () => {
    const plain = formFields(schema());
    const lab = formFields(labelled());
    const values = { n_ch: '2', spacing_ghz: '200', 'set.vdd': '0.9', variant: 'cmos' };
    assert.deepEqual(paramsOf(lab, values), paramsOf(plain, values));
    assert.deepEqual(evaluateForm(labelled(), lab, values, CTX).rendered, evaluateForm(schema(), plain, values, CTX).rendered);
    const bad = { n_ch: '0', spacing_ghz: '1' };
    assert.deepEqual(evaluateForm(labelled(), lab, bad, CTX).fieldErrors, evaluateForm(schema(), plain, bad, CTX).fieldErrors);
    assert.deepEqual(lab.map(f => f.path), plain.map(f => f.path));
});

test('valuesOf is the inverse of paramsOf for what the form can express', () => {
    const fields = formFields(schema());
    const params = { n_ch: 8, variant: 'cmos', no_ngspice: true, set: { vdd: 0.9 }, config: { grid: { n: 8, fast: false }, lambdas_nm: [1310, 1311.5] } };
    const { values, dropped } = valuesOf(fields, params);
    assert.deepEqual(dropped, []);
    assert.deepEqual(paramsOf(fields, values), params);
    assert.equal(values['config.grid.fast'], 'false');
    assert.equal(values['config.lambdas_nm'], '1310, 1311.5');
});

test('valuesOf names every key the form cannot take instead of dropping it silently', () => {
    const fields = formFields(schema());
    const { values, dropped } = valuesOf(fields, { config: { grid: { n: 8, spacing_ghz: 200, deep: { a: 1 } }, link: { baud_gbd: 50 } }, n_ch: 'x'.repeat(2), set: 3 });
    assert.deepEqual(dropped, ['config.grid.spacing_ghz', 'config.grid.deep', 'config.link', 'set']);
    assert.equal(values['config.grid.n'], '8');
    assert.equal(values['n_ch'], 'xx');
});

test('keepKnown：只留表单里有的键（按路径递归），没有任何已知键的分组整段不留，值的类型不查', () => {
    const fields = formFields(schema());
    assert.deepEqual(keepKnown(fields, { n_ch: 4, other: 1, config: { grid: { n: 8, nope: 1 }, nope: { a: 1 } }, set: { x: 1 } }), { n_ch: 4, config: { grid: { n: 8 } } });
    assert.deepEqual(keepKnown(fields, { config: { grid: 'bad' }, variant: 3 }), { config: { grid: 'bad' }, variant: 3 });
    assert.deepEqual(keepKnown(fields, { other: 1 }), {});
});

test('required_when：convert 档不给 point 在表单层就被拒，错误挂在 point 字段上；给了 / 换档就放行', () => {
    const r = parseParamsSchema({
        params: {
            tier: { type: 'string', enum: ['demo', 'convert'], flag: '--tier' },
            point: { type: 'object', flag: '--point', as: 'json_file', properties: { n: { type: 'integer', minimum: 1, maximum: 8 } } },
        },
        required: [],
        required_when: [{ param: 'tier', equals: 'convert', require: ['point'] }],
    });
    assert.ok('schema' in r, 'error' in r ? r.error : '');
    const fields = formFields(r.schema);
    const run = (values: Record<string, string>) => evaluateForm(r.schema, fields, values, CTX);
    const bad = run({ tier: 'convert' });
    assert.deepEqual(bad.fieldErrors, { point: ['is required when tier is convert'] });
    assert.deepEqual(bad.general, []);
    assert.ok(!bad.rendered);
    assert.ok(run({ tier: 'convert', 'point.n': '2' }).rendered);
    assert.ok(run({ tier: 'demo' }).rendered);
    assert.ok(run({}).rendered);
});
