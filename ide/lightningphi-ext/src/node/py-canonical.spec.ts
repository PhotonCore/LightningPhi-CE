import { strict as assert } from 'assert';
import { test } from 'node:test';
import { entrySha, pyCanonical, pyFloatRepr, stringifyKeepingFloats } from './py-canonical';

//：bench_lib.canonical / entry_sha（accel-dse pic/baseline/bench_lib.py）的 TS 复刻。
// 期望值全部来自 Python：repr(float) 与 json.dumps(sort_keys=True, ensure_ascii=False, separators=(",", ":"))。

const FLOAT_REPRS = [
    '0.0', '-0.0', '1.0', '50.0', '1e-05', '0.0001',
    '0.0001234', '1e+16', '1000000000000000.0', '1.2345678901234568e+17', '1.5e+300', '5e-324',
    '2.2250738585072014e-308', '0.1', '0.30000000000000004', '-4.049581', '25.0', '1e+22',
    '1.7976931348623157e+308', '123456.789', '1e-07', '9999999999999998.0', '1.2345678901234568e+16', '4.835739785214588e+16',
    '683021928964.5338', '-941989.5434327705', '-5.018946878764845e-08', '-7735880.706937113', '-2.3848416591046976e-06', '-0.009737716208221956',
    '1.006192481223706e+257', '-2211253768264620.5', '-72246516320.21936', '1.4551188323793845e-307', '-9893737255117838.0', '2.085626939201823e-206',
    '-0.00421389664506147', '0.0035566095450118465', '7.235866610706162e+117', '1.1803638770666195e+243', '5.52392373799006e-86', '7.9178617901535e-219',
    '7.160875077104173e-123',
];

test('pyFloatRepr：与 Python repr(float) 逐个一致（科学计数的分界、.0、-0.0、极值）', () => {
    for (const s of FLOAT_REPRS) {
        assert.equal(pyFloatRepr(Number(s)), s);
    }
});

const CASES: Array<[string, string]> = [
    ['{"b":1,"a":[1.0,2,-0,1e5,"é"]}', '{"a":[1.0,2,0,100000.0,"é"],"b":1}'],
    ['{"z":{"y":null,"x":true},"a":false,"\ud83d\ude00":1,"\uffff":2}', '{"a":false,"z":{"x":true,"y":null},"\uffff":2,"\ud83d\ude00":1}'],
    ['[1e-5,12345678901234567890,-0.0,0.1,1E+2,"a\\u0001\\n\\"\\\\/"]', '[1e-05,12345678901234567890,-0.0,0.1,100.0,"a\\u0001\\n\\"\\\\/"]'],
    ['{"k":{"b":2,"a":1},"A":1.5e300}', '{"A":1.5e+300,"k":{"a":1,"b":2}}'],
    ['{"s":"\\ud83d\\ude00 \\u00e9"}', '{"s":"\ud83d\ude00 \u00e9"}'],
];

test('pyCanonical：键按码点排序、整数保持整数、浮点按 Python repr、不转义非 ASCII', () => {
    for (const [input, expected] of CASES) {
        assert.equal(pyCanonical(input), expected);
    }
});

test('pyCanonical：JS 的 JSON.parse 会吞掉的 1.0 / 大整数在这里原样保留词形', () => {
    assert.equal(pyCanonical('{"a":1.0,"b":1,"c":12345678901234567890}'), '{"a":1.0,"b":1,"c":12345678901234567890}');
});

test('pyCanonical：非法或 Python 不接受的输入直接抛错', () => {
    for (const bad of ['', '{', '{"a":1,}', '[1,]', '{"a":NaN}', '{"a":Infinity}', '{"a":1e999}', '{"a":01}', '{a:1}', "{'a':1}", '{"a":1} x', '{"a":"x\ny"}']) {
        assert.throws(() => pyCanonical(bad), Error, bad);
    }
});

test('entrySha：status 不参与哈希（晋级 / 标 stale 不改 parent.sha256），其它字段都参与', () => {
    const base = '{"id":"x","level":"L0","status":"promoted","metrics":{"q":{"value":1.5}}}';
    const stale = base.replace('promoted', 'stale');
    assert.equal(entrySha(base), entrySha(stale));
    assert.notEqual(entrySha(base), entrySha(base.replace('1.5', '1.6')));
    assert.match(entrySha(base), /^[0-9a-f]{64}$/);
    assert.throws(() => entrySha('[1]'), /JSON object/);
});

test('entrySha：含浮点 / 嵌套 / 中文 / 大整数的小样本，期望值由 bench_lib.entry_sha 算出', () => {
    const e = '{"status":"candidate","id":"S","design":{"b":[0.30000000000000004,1e-05,-0.0,25.0],"a":{"k":"中文"}},"n":12345678901234567890}';
    assert.equal(entrySha(e), '5a8d03a6010642480566ad08cdca267e5cfced6cb4e4e1da31e2088dddf18d71');
});

test('stringifyKeepingFloats：没有旧文本时与 JSON.stringify(…, undefined, 2) 逐字节相同（含空容器、undefined 字段、嵌套、非 ASCII）', () => {
    const v = { a: 1, b: [], c: {}, d: [1, { e: null, f: undefined, g: 'é"\n' }, [2, 3]], h: true, i: 0.5 };
    assert.equal(stringifyKeepingFloats(v), JSON.stringify(v, undefined, 2));
    assert.equal(stringifyKeepingFloats(v, 'not json'), JSON.stringify(v, undefined, 2));
});

test('stringifyKeepingFloats：旧文本里同一路径上数值没变的浮点词写回仍是浮点（50.0 / 1e20），整数词不加小数点；值变了或类型不同就按新值', () => {
    const old = '{"a":50.0,"b":50,"c":1e20,"d":[1.0,2,{"x":3.0}],"e":4.0,"f":5.5}';
    const v = { a: 50, b: 50, c: 1e20, d: [1, 2, { x: 3 }], e: 5, f: 5.5, g: 7 };
    assert.equal(stringifyKeepingFloats(v, old), JSON.stringify(v, undefined, 2)
        .replace('"a": 50', '"a": 50.0').replace('"c": 100000000000000000000', '"c": 100000000000000000000.0')
        .replace(/("d": \[\n\s+)1,/, '$11.0,').replace('"x": 3', '"x": 3.0'));
    assert.equal(pyCanonical(stringifyKeepingFloats(v, old)), pyCanonical('{"a":50.0,"b":50,"c":1e20,"d":[1.0,2,{"x":3.0}],"e":5,"f":5.5,"g":7}'));
});
