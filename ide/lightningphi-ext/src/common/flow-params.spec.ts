import { strict as assert } from 'assert';
import { test } from 'node:test';
import { ParamsSchema, formatParamErrors, parseParamsSchema, paramsSchemaView, renderParams } from './flow-params';

//：params_schema 的解析 / 校验 / 渲染（协议  评论 22175，CTO 同意 22177）

const RAW = {
    params: {
        n_ch: { type: 'integer', minimum: 1, maximum: 64, flag: '--n-ch' },
        spacing_ghz: { type: 'number', minimum: 10, maximum: 400, flag: '--spacing-ghz' },
        no_ngspice: { type: 'boolean', flag: '--no-ngspice' },
        variant: { type: 'string', enum: ['cmos', 'bicmos'], flag: '--variant' },
        rates: { type: 'string', pattern: '^[0-9]+(,[0-9]+)*$', maxLength: 32, flag: '--rates' },
        target: { type: 'string', pattern: '^[a-z0-9_/-]+$', maxLength: 64, flag: '--target' },
        set: { type: 'object', flag: '--set', as: 'kv', properties: { vdd: { type: 'number', minimum: 0.5, maximum: 1.5 }, mode: { type: 'string', enum: ['a', 'b'] } } },
        config: {
            type: 'object', flag: '--config', as: 'json_file',
            properties: {
                grid: { type: 'object', properties: { n: { type: 'integer', minimum: 1, maximum: 64 }, spacing_ghz: { type: 'number', minimum: 10, maximum: 400 } } },
                ring: { type: 'object', properties: { radius_um: { type: 'number', minimum: 1, maximum: 50 } } },
                lambdas_nm: { type: 'array', items: { type: 'number', minimum: 1260, maximum: 1630 }, maxItems: 8 },
            },
        },
    },
    required: [],
    exclusive: [['target', 'spec']],
};

const parsed = (raw: unknown = RAW): ParamsSchema => {
    const r = parseParamsSchema(raw);
    assert.ok('schema' in r, 'error' in r ? r.error : '');
    return r.schema;
};
const schemaError = (raw: unknown): string => {
    const r = parseParamsSchema(raw);
    assert.ok('error' in r, 'expected a schema error');
    return r.error;
};
const patch = (f: (r: any) => void): unknown => {
    const c = JSON.parse(JSON.stringify(RAW));
    f(c);
    return c;
};
const CTX = { run: 'r1', stage: 'pic' };
const ok = (params: unknown, ctx: Parameters<typeof renderParams>[2] = CTX) => {
    const r = renderParams(parsed(), params, ctx);
    assert.ok(!('errors' in r), 'errors' in r ? r.errors.join('; ') : '');
    return r;
};
const errors = (params: unknown, ctx: Parameters<typeof renderParams>[2] = CTX): string[] => {
    const r = renderParams(parsed(), params, ctx);
    assert.ok('errors' in r, 'expected params errors');
    return r.errors;
};

// ---- 注册表侧 ---------------------------------------------------------------

test('parseParamsSchema：合格的声明按顺序读出', () => {
    const s = parsed();
    assert.deepEqual(s.params.map(p => p.name), ['n_ch', 'spacing_ghz', 'no_ngspice', 'variant', 'rates', 'target', 'set', 'config']);
    assert.deepEqual(s.exclusive, [['target', 'spec']]);
});

test('parseParamsSchema：保留 flag、重复 flag、坏 flag 都不采用', () => {
    for (const flag of ['--run', '--out', '--design', '--spec', '--force', '--stages', '--container']) {
        assert.match(schemaError(patch(r => { r.params.n_ch.flag = flag; })), /reserved/, flag);
    }
    assert.match(schemaError(patch(r => { r.params.spacing_ghz.flag = '--n-ch'; })), /duplicate flag/);
    for (const flag of ['n-ch', '--N', '--a b', '--a;rm', '-n', '--', '--1x']) {
        assert.match(schemaError(patch(r => { r.params.n_ch.flag = flag; })), /flag must match/, flag);
    }
    assert.match(schemaError(patch(r => { delete r.params.n_ch.flag; })), /flag must match/);
});

test('parseParamsSchema：数值必须声明 min / max；字符串只能 enum 或锚定 pattern + maxLength ≤ 64', () => {
    assert.match(schemaError(patch(r => { delete r.params.n_ch.maximum; })), /minimum <= maximum/);
    assert.match(schemaError(patch(r => { r.params.n_ch.minimum = 9; r.params.n_ch.maximum = 2; })), /minimum <= maximum/);
    assert.match(schemaError(patch(r => { r.params.n_ch.maximum = 1e300; })), /safe integers/);
    assert.match(schemaError(patch(r => { r.params.variant = { type: 'string', flag: '--variant' }; })), /exactly one of enum or an anchored pattern/);
    assert.match(schemaError(patch(r => { r.params.rates.pattern = '[0-9]+'; })), /anchored/);
    assert.match(schemaError(patch(r => { r.params.rates.pattern = '^(a$'; })), /valid regular expression/);
    assert.match(schemaError(patch(r => { delete r.params.rates.maxLength; })), /maxLength/);
    assert.match(schemaError(patch(r => { r.params.rates.maxLength = 65; })), /maxLength/);
    assert.match(schemaError(patch(r => { r.params.variant.enum = ['-x']; })), /enum/);
    assert.match(schemaError(patch(r => { r.params.variant.enum = ['a b']; })), /enum/);
    assert.match(schemaError(patch(r => { r.params.variant.enum = []; })), /enum/);
    assert.match(schemaError(patch(r => { r.params.n_ch.type = 'array'; })), /cannot be an array/);
    assert.match(schemaError(patch(r => { r.params.n_ch.type = 'null'; })), /type must be/);
});

test('parseParamsSchema：未知键、坏名字、object 无 as、as 用在标量上、两个 json_file、kv 里的布尔', () => {
    assert.match(schemaError(patch(r => { r.params.n_ch.default = 4; })), /unknown key "default"/);
    assert.match(schemaError({ ...RAW, extra: 1 }), /unknown key "extra"/);
    assert.match(schemaError(patch(r => { r.params.Bad = r.params.n_ch; })), /bad param name/);
    assert.match(schemaError(patch(r => { r.params.spec = r.params.n_ch; r.params.spec.flag = '--x'; })), /bad param name/);
    assert.match(schemaError(patch(r => { delete r.params.set.as; })), /needs as/);
    assert.match(schemaError(patch(r => { r.params.n_ch.as = 'kv'; })), /only for object params/);
    assert.match(schemaError(patch(r => { r.params.config2 = { ...r.params.config, flag: '--config2' }; })), /at most one json_file/);
    assert.match(schemaError(patch(r => { r.params.set.properties.on = { type: 'boolean' }; })), /number or a string/);
    assert.match(schemaError(patch(r => { r.params.set.properties['a b'] = { type: 'number', minimum: 0, maximum: 1 }; })), /bad property name/);
    assert.match(schemaError(patch(r => { r.params.set.properties = {}; })), /non-empty/);
    assert.match(schemaError({ params: {} }), /non-empty/);
    assert.match(schemaError('x'), /must be an object/);
});

test('parseParamsSchema：required / exclusive 只能引用已声明的名字（互斥组可含 design / spec）', () => {
    assert.match(schemaError(patch(r => { r.required = ['nope']; })), /required/);
    assert.match(schemaError(patch(r => { r.exclusive = [['target']]; })), /exclusive/);
    assert.match(schemaError(patch(r => { r.exclusive = [['target', 'nope']]; })), /exclusive/);
    parsed(patch(r => { r.exclusive = [['target', 'design'], ['n_ch', 'spacing_ghz']]; }));
});

test('parseParamsSchema：json_file 嵌套深度 ≤ 4，数组要 maxItems', () => {
    const deep = (n: number): unknown => n === 0 ? { type: 'number', minimum: 0, maximum: 1 } : { type: 'object', properties: { x: deep(n - 1) } };
    parsed(patch(r => { r.params.config.properties = { a: { type: 'object', properties: { b: { type: 'object', properties: { c: { type: 'number', minimum: 0, maximum: 1 } } } } } }; }));
    assert.match(schemaError(patch(r => { r.params.config.properties = { a: deep(4) }; })), /nesting deeper/);
    assert.match(schemaError(patch(r => { delete r.params.config.properties.lambdas_nm.maxItems; })), /maxItems/);
    assert.match(schemaError(patch(r => { r.params.config.properties.lambdas_nm.items = { type: 'object', properties: {} }; })), /type must be/);
});

// ---- 提案侧：校验 + 渲染 ------------------------------------------------------

test('渲染：各类型的命令行片段，值一律 quote，顺序按 schema 声明而非调用方 key 顺序', () => {
    const a = ok({ variant: 'cmos', spacing_ghz: 100, n_ch: 8, no_ngspice: true, rates: '50,64' });
    assert.deepEqual(a.args, ["--n-ch '8'", "--spacing-ghz '100'", '--no-ngspice', "--variant 'cmos'", "--rates '50,64'"]);
    const b = ok({ rates: '50,64', no_ngspice: true, n_ch: 8, variant: 'cmos', spacing_ghz: 100 });
    assert.deepEqual(b.args, a.args);
});

test('渲染：kv 每键一个 --set KEY=值，按声明顺序', () => {
    assert.deepEqual(ok({ set: { mode: 'b', vdd: 0.9 } }).args, ["--set vdd='0.9'", "--set mode='b'"]);
});

test('渲染：json_file 写固定路径的规范 JSON（键排序、2 空格、换行），路径不可由调用方给', () => {
    const r = ok({ config: { ring: { radius_um: 10 }, grid: { spacing_ghz: 100, n: 8 }, lambdas_nm: [1310, 1550] } });
    assert.deepEqual(r.args, ["--config 'out/runs/r1/pic_config.json'"]);
    assert.equal(r.config!.rel, 'out/runs/r1/pic_config.json');
    assert.equal(r.config!.text, JSON.stringify({ grid: { n: 8, spacing_ghz: 100 }, lambdas_nm: [1310, 1550], ring: { radius_um: 10 } }, null, 2) + '\n');
    assert.deepEqual(ok({ config: { grid: { n: 8 } } }, { run: 'r2', stage: 'siepic_sim' }).config!.rel, 'out/runs/r2/siepic_sim_config.json');
    assert.match(errors({ config: { path: '/etc/passwd' } }).join(), /config\.path is not a declared key/);
    assert.match(errors({ config_path: 'x.json' }).join(), /unknown param "config_path"/);
});

test('渲染：空值等价于没写——无 params、{}、false 布尔、空 config / set 都不追加任何片段', () => {
    for (const params of [{}, { no_ngspice: false }, { config: {} }, { set: {} }, { no_ngspice: false, config: {}, set: {} }]) {
        const r = ok(params);
        assert.deepEqual(r.args, [], JSON.stringify(params));
        assert.equal(r.config, undefined);
    }
});

test('白名单：未声明的 key 拒绝并列出允许的名字（含 __proto__ / 保留名 / flag 形态）', () => {
    for (const key of ['bogus', 'run', 'out', '--out', 'argv', 'env', '__proto__', 'design']) {
        const e = errors(JSON.parse(`{"${key}": 1}`));
        assert.match(e.join(), new RegExp(`unknown param "${key}" \\(allowed: n_ch, `), key);
    }
});

test('类型 / 范围：整数、浮点、布尔、枚举、pattern、非有限数、以 - 开头', () => {
    assert.match(errors({ n_ch: 0 }).join(), /n_ch must be between 1 and 64, got 0/);
    assert.match(errors({ n_ch: 65 }).join(), /between 1 and 64/);
    assert.match(errors({ n_ch: 4.5 }).join(), /must be an integer/);
    assert.match(errors({ n_ch: '4' }).join(), /must be an integer, got string/);
    assert.match(errors({ n_ch: null }).join(), /got null/);
    assert.match(errors({ n_ch: true }).join(), /must be an integer, got boolean/);
    assert.match(errors({ n_ch: 2 ** 60 }).join(), /must be an integer|between/);
    assert.match(errors({ spacing_ghz: NaN }).join(), /finite number/);
    assert.match(errors({ spacing_ghz: Infinity }).join(), /finite number/);
    assert.match(errors({ spacing_ghz: 9.99 }).join(), /between 10 and 400/);
    assert.match(errors({ no_ngspice: 'yes' }).join(), /must be a boolean/);
    assert.match(errors({ variant: 'fancy' }).join(), /must be one of cmos, bicmos/);
    assert.match(errors({ variant: ['cmos'] }).join(), /must be a string, got array/);
    assert.match(errors({ rates: '50;rm -rf /' }).join(), /does not match pattern/);
    assert.match(errors({ rates: '50,\n64' }).join(), /does not match pattern/);
    assert.match(errors({ rates: '5'.repeat(33) }).join(), /does not match pattern/);
    assert.match(errors({ rates: '' }).join(), /does not match pattern/);
    assert.match(errors({ target: '-x' }).join(), /does not match pattern/);
    assert.match(errors({ target: "a'b" }).join(), /does not match pattern/);
    assert.match(errors({ set: { vdd: 2 } }).join(), /set\.vdd must be between 0\.5 and 1\.5/);
    assert.match(errors({ set: { mode: 'c' } }).join(), /set\.mode must be one of a, b/);
    assert.match(errors({ set: { other: 1 } }).join(), /set\.other is not a declared key \(allowed: vdd, mode\)/);
    assert.match(errors({ set: [1] }).join(), /set must be an object, got array/);
    assert.match(errors({ config: { grid: { n: 100 } } }).join(), /config\.grid\.n must be between 1 and 64/);
    assert.match(errors({ config: { lambdas_nm: [1000] } }).join(), /config\.lambdas_nm\[0\] must be between 1260 and 1630/);
    assert.match(errors({ config: { lambdas_nm: new Array(9).fill(1310) } }).join(), /config\.lambdas_nm must have 0-8 items/);
    assert.match(errors({ config: { lambdas_nm: 1310 } }).join(), /must be an array/);
    assert.match(errors('x').join(), /params must be a JSON object/);
    assert.match(errors([1]).join(), /params must be a JSON object, got array/);
});

test('值里的引号只会被 quote 包住，不会逃出（pattern 本身放行单引号时）', () => {
    const s = parsed(patch(r => { r.params.target.pattern = "^[a-z']+$"; }));
    const r = renderParams(s, { target: "a'b" }, CTX);
    assert.ok(!('errors' in r));
    assert.deepEqual(r.args, [`--target 'a'\\''b'`]);
});

test('必填与互斥：required 缺失；target 与 spec（顶层参数）互斥，在提案前报', () => {
    const s = parsed(patch(r => { r.required = ['n_ch']; }));
    const miss = renderParams(s, {}, CTX);
    assert.ok('errors' in miss);
    assert.deepEqual(miss.errors, ['n_ch is required']);
    assert.match(errors({ target: 'x/y' }, { ...CTX, spec: 'arch/spec.json' }).join(), /target and spec cannot be given together/);
    assert.deepEqual(ok({ target: 'x/y' }).args, ["--target 'x/y'"]);
    assert.deepEqual(ok({}, { ...CTX, spec: 'arch/spec.json' }).args, []);
    const s2 = parsed(patch(r => { r.exclusive = [['n_ch', 'spacing_ghz']]; }));
    const both = renderParams(s2, { n_ch: 4, spacing_ghz: 100 }, CTX);
    assert.ok('errors' in both);
    assert.deepEqual(both.errors, ['n_ch and spacing_ghz cannot be given together']);
});

test('config 的大小上限：叶子数 ≤ 64、序列化 ≤ 16 KB', () => {
    const s = parsed(patch(r => {
        r.params.config.properties = { a: { type: 'array', items: { type: 'number', minimum: 0, maximum: 1 }, maxItems: 64 }, b: { type: 'array', items: { type: 'number', minimum: 0, maximum: 1 }, maxItems: 64 } };
    }));
    const big = renderParams(s, { config: { a: new Array(64).fill(0.123456789), b: [0.5] } }, CTX);
    assert.ok('errors' in big);
    assert.match(big.errors.join(), /more than 64 values/);
    const fine = renderParams(s, { config: { a: new Array(64).fill(0.5) } }, CTX);
    assert.ok(!('errors' in fine));
});

test('错误信息最多 5 条，用 ; 连接', () => {
    const e = errors({ n_ch: 0, spacing_ghz: 1, variant: 'x', rates: 'x', target: '-', bogus: 1, set: [] });
    assert.ok(e.length >= 6);
    const text = formatParamErrors(e);
    assert.equal(text.split('; ').length, 6);
    assert.match(text, /\(\+\d+ more\)$/);
});

test('paramsSchemaView：JSON Schema 子集，不含 flag / as，带 required 与 exclusive', () => {
    const v = paramsSchemaView(parsed()) as any;
    assert.equal(v.additionalProperties, false);
    assert.deepEqual(v.properties.n_ch, { type: 'integer', minimum: 1, maximum: 64 });
    assert.deepEqual(v.properties.variant, { type: 'string', enum: ['cmos', 'bicmos'] });
    assert.deepEqual(v.properties.rates, { type: 'string', pattern: '^[0-9]+(,[0-9]+)*$', maxLength: 32 });
    assert.equal(v.properties.config.additionalProperties, false);
    assert.equal(v.properties.config.properties.lambdas_nm.maxItems, 8);
    assert.deepEqual(v.exclusive, [['target', 'spec']]);
    assert.doesNotMatch(JSON.stringify(v), /--n-ch|"flag"|"as"|kv|json_file/);
});

// ----：可选 label / unit（纯展示）---------------------------------

const withDisplay = (): any => patch(r => {
    r.params.n_ch.label = 'Channels';
    r.params.spacing_ghz.label = 'Channel spacing';
    r.params.spacing_ghz.unit = 'GHz';
    r.params.set.label = 'Overrides';
    r.params.set.properties.vdd.unit = 'V';
    r.params.config.label = 'PIC config';
    r.params.config.properties.grid.properties.spacing_ghz.unit = 'GHz';
    r.params.config.properties.lambdas_nm.unit = 'nm';
    r.params.config.properties.lambdas_nm.items = { ...r.params.config.properties.lambdas_nm.items, unit: 'nm' };
});

test('label / unit：每一层（标量、kv 对象与其键、json_file 对象及嵌套叶子、数组）都能读出，缺省时不出现键', () => {
    const s = parsed(withDisplay());
    const by = (n: string) => s.params.find(p => p.name === n)!;
    assert.deepEqual(by('n_ch').spec, { type: 'integer', minimum: 1, maximum: 64, label: 'Channels' });
    assert.deepEqual(by('spacing_ghz').spec, { type: 'number', minimum: 10, maximum: 400, label: 'Channel spacing', unit: 'GHz' });
    assert.deepEqual(by('no_ngspice').spec, { type: 'boolean' });
    const set = by('set').spec as any;
    assert.equal(set.label, 'Overrides');
    assert.equal(set.props[0].spec.unit, 'V');
    const cfg = by('config').spec as any;
    assert.equal(cfg.label, 'PIC config');
    assert.equal(cfg.props[0].spec.props[1].spec.unit, 'GHz');
    assert.equal(cfg.props[2].spec.unit, 'nm');
    assert.equal(cfg.props[2].spec.items.unit, 'nm');
});

test('label / unit：不进命令、不进 config、不影响校验；有无 label / unit 的命令与 config 逐字节一致', () => {
    const params = { n_ch: 4, spacing_ghz: 200, no_ngspice: true, variant: 'cmos', set: { vdd: 0.9 }, config: { grid: { n: 4, spacing_ghz: 200 }, lambdas_nm: [1310, 1550] } };
    const plain = renderParams(parsed(), params, CTX);
    const labelled = renderParams(parsed(withDisplay()), params, CTX);
    assert.deepEqual(labelled, plain);
    assert.doesNotMatch(JSON.stringify(labelled), /Channels|GHz|Overrides/);
    const bad = { n_ch: 99, spacing_ghz: 1 };
    assert.deepEqual(renderParams(parsed(withDisplay()), bad, CTX), renderParams(parsed(), bad, CTX));
});

test('label / unit：严格解析——类型错、空串、首尾空格、控制字符、超长都拒绝整份 schema，错误带路径', () => {
    const bad = (f: (r: any) => void): string => schemaError(patch(f));
    assert.match(bad(r => { r.params.n_ch.label = 3; }), /^params\.n_ch: label must be a non-empty string of at most 64 characters/);
    assert.match(bad(r => { r.params.n_ch.label = ''; }), /params\.n_ch: label/);
    assert.match(bad(r => { r.params.n_ch.label = ' Channels'; }), /params\.n_ch: label/);
    assert.match(bad(r => { r.params.n_ch.label = 'a\nb'; }), /params\.n_ch: label/);
    assert.match(bad(r => { r.params.n_ch.label = 'x'.repeat(65); }), /params\.n_ch: label/);
    assert.match(bad(r => { r.params.n_ch.unit = null; }), /params\.n_ch: unit must be a non-empty string of at most 16 characters/);
    assert.match(bad(r => { r.params.n_ch.unit = 'x'.repeat(17); }), /params\.n_ch: unit/);
    assert.match(bad(r => { r.params.set.properties.vdd.unit = ['V']; }), /params\.set\.vdd: unit/);
    assert.match(bad(r => { r.params.config.properties.grid.properties.n.label = {}; }), /params\.config\.grid\.n: label/);
    assert.match(bad(r => { r.params.config.properties.grid.label = 1; }), /params\.config\.grid: label/);
    assert.match(bad(r => { r.params.config.label = 1; }), /params\.config: label/);
    assert.match(bad(r => { r.params.config.properties.lambdas_nm.items.unit = 1; }), /params\.config\.lambdas_nm\.items: unit/);
});

test('label / unit：边界值（64 / 16 字符、中文、符号）合格；仍拒绝其它未知键', () => {
    const s = parsed(patch(r => { r.params.n_ch.label = '通'.repeat(64); r.params.n_ch.unit = 'µm²/ns'.padEnd(16, 'x'); r.params.variant.label = 'Process variant (CMOS / BiCMOS)'; }));
    assert.equal((s.params[0].spec as any).label.length, 64);
    assert.equal((s.params[0].spec as any).unit.length, 16);
    assert.match(schemaError(patch(r => { r.params.n_ch.group = 'grid'; })), /params\.n_ch: unknown key "group"/);
    assert.match(schemaError(patch(r => { r.params.n_ch.title = 'x'; })), /unknown key "title"/);
});

test('paramsSchemaView：agent 视图不变（label / unit 是 UI 展示，不进 capabilities）', () => {
    assert.deepEqual(paramsSchemaView(parsed(withDisplay())), paramsSchemaView(parsed()));
});

// ----：required_when 条件必填（docs/flow-params-schema.md §1.1）----------

const RW = { param: 'variant', equals: 'bicmos', require: ['n_ch'] };
const withRw = (...rules: unknown[]): unknown => patch(r => { r.required_when = rules; });

test('required_when：解析成 requiredWhen；没声明（或为空数组）时 schema 里没有该键', () => {
    assert.deepEqual(parsed(withRw(RW)).requiredWhen, [RW]);
    assert.deepEqual(parsed(withRw(RW, { param: 'variant', equals: 'cmos', require: ['n_ch', 'spacing_ghz'] })).requiredWhen!.map(r => r.require), [['n_ch'], ['n_ch', 'spacing_ghz']]);
    assert.ok(!('requiredWhen' in parsed()));
    assert.ok(!('requiredWhen' in parsed(withRw())));
});

test('required_when 负例：equals 不在 enum、require 未声明、param 非 enum / 未声明、require 为空、未知子键、缺子键、形状错都整份拒绝', () => {
    assert.match(schemaError(withRw({ ...RW, equals: 'sige' })), /required_when\[0\]: equals must be one of the enum values of variant/);
    assert.match(schemaError(withRw({ ...RW, require: ['nope'] })), /required_when\[0\]: require must be a non-empty array of declared param names/);
    assert.match(schemaError(withRw({ ...RW, require: ['n_ch', 7] })), /require must be/);
    assert.match(schemaError(withRw({ ...RW, require: [] })), /require must be a non-empty array/);
    assert.match(schemaError(withRw({ ...RW, require: 'n_ch' })), /require must be a non-empty array/);
    assert.match(schemaError(withRw({ param: 'rates', equals: '50', require: ['n_ch'] })), /param must name a declared string param with an enum/);
    assert.match(schemaError(withRw({ param: 'n_ch', equals: '4', require: ['spacing_ghz'] })), /param must name a declared string param with an enum/);
    assert.match(schemaError(withRw({ param: 'nope', equals: 'x', require: ['n_ch'] })), /param must name a declared string param with an enum/);
    assert.match(schemaError(withRw({ ...RW, extra: 1 })), /required_when\[0\]: unknown key "extra"/);
    assert.match(schemaError(withRw({ param: 'variant', require: ['n_ch'] })), /equals must be/);
    assert.match(schemaError(withRw({ param: 'variant', equals: 'cmos' })), /require must be/);
    assert.match(schemaError(withRw(RW, 'x')), /required_when\[1\]: must be an object/);
    assert.match(schemaError(patch(r => { r.required_when = RW; })), /required_when must be an array/);
    assert.match(schemaError(patch(r => { r.requiredWhen = [RW]; })), /unknown key "requiredWhen"/);
});

test('required_when：param 显式取 equals 时 require 缺失 → 报错；缺省值 / 别的取值 / 没给 param 都不触发', () => {
    const s = parsed(withRw(RW));
    const run = (p: unknown) => renderParams(s, p, CTX);
    assert.deepEqual((run({ variant: 'bicmos' }) as { errors: string[] }).errors, ['n_ch is required when variant is bicmos']);
    assert.deepEqual(run({ variant: 'bicmos', n_ch: 4 }), { args: ["--n-ch '4'", "--variant 'bicmos'"] });
    assert.deepEqual(run({ variant: 'cmos' }), { args: ["--variant 'cmos'"] });
    assert.deepEqual(run({}), { args: [] });
    assert.deepEqual(run({ n_ch: 4 }), { args: ["--n-ch '4'"] });
});

test('required_when：多项 require 逐项报，多条规则各自判断，并入 5 条上限', () => {
    const s = parsed(withRw({ param: 'variant', equals: 'bicmos', require: ['n_ch', 'spacing_ghz'] }, { param: 'variant', equals: 'cmos', require: ['rates'] }));
    const e = (p: unknown) => (renderParams(s, p, CTX) as { errors: string[] }).errors;
    assert.deepEqual(e({ variant: 'bicmos' }), ['n_ch is required when variant is bicmos', 'spacing_ghz is required when variant is bicmos']);
    assert.deepEqual(e({ variant: 'bicmos', n_ch: 1 }), ['spacing_ghz is required when variant is bicmos']);
    assert.deepEqual(e({ variant: 'cmos' }), ['rates is required when variant is cmos']);
    const many = renderParams(parsed(patch(r => { r.required_when = [{ param: 'variant', equals: 'cmos', require: ['n_ch', 'spacing_ghz', 'rates', 'target', 'set'] }]; })), { variant: 'cmos', bogus: 1, no_ngspice: 'x' }, CTX) as { errors: string[] };
    assert.equal(many.errors.length, 7);
    assert.match(formatParamErrors(many.errors), /\(\+2 more\)$/);
});

test('required_when：给了 require 的值（含 false / 空对象这类空值）就算给出，与 required 同口径', () => {
    const s = parsed(patch(r => { r.required_when = [{ param: 'variant', equals: 'bicmos', require: ['no_ngspice', 'set'] }]; }));
    assert.deepEqual(renderParams(s, { variant: 'bicmos', no_ngspice: false, set: {} }, CTX), { args: ["--variant 'bicmos'"] });
});

test('required_when：与 required 叠加时两条都报（不去重）', () => {
    const s = parsed(patch(r => { r.required = ['n_ch']; r.required_when = [RW]; }));
    assert.deepEqual((renderParams(s, { variant: 'bicmos' }, CTX) as { errors: string[] }).errors, ['n_ch is required', 'n_ch is required when variant is bicmos']);
});

test('required_when：paramsSchemaView 输出 allOf + if/then（required:[param] 在 if 里）；没声明时视图逐字节不变', () => {
    const v = paramsSchemaView(parsed(withRw(RW, { param: 'variant', equals: 'cmos', require: ['rates'] }))) as any;
    assert.deepEqual(v.allOf, [
        { if: { properties: { variant: { const: 'bicmos' } }, required: ['variant'] }, then: { required: ['n_ch'] } },
        { if: { properties: { variant: { const: 'cmos' } }, required: ['variant'] }, then: { required: ['rates'] } },
    ]);
    assert.equal(JSON.stringify(paramsSchemaView(parsed(withRw()))), JSON.stringify(paramsSchemaView(parsed())));
    assert.ok(!('allOf' in (paramsSchemaView(parsed()) as object)));
    assert.doesNotMatch(JSON.stringify(v), /--n-ch|"flag"|requiredWhen|required_when/);
});
