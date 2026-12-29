import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { BackendOutputError, credentialStateFromValue, formatBytes, formatGb, orderedLimits, parseBackendList, parseBackendView, parseDiskQuota, parseProblem, parseRemoteOnly, parseResolved, quotaLevel, quotaRatio, unselectableHint } from './exec-backend';

const local = { id: 'local', display_name: '本地', kind: 'local', limits: { cpus: 4, mem: '8G', time: '04:00:00', max_concurrent: 2, min_free_gb: 15 } };
const remote = { id: 'slurm-a', display_name: 'Cluster A', kind: 'remote', limits: { cpus: 64, mem: '256G', max_time: '12:00:00' } };
const list = (over: object = {}) => JSON.stringify({ schema: 1, selected: 'local', backends: [local, remote], ...over });

//：界面只吃平台命令行的用户视图，且只留白名单字段
describe('parseBackendList', () => {
    it('读出选择与目标', () => {
        const r = parseBackendList(list());
        assert.equal(r.selected, 'local');
        assert.deepEqual(r.backends.map(b => [b.id, b.kind, b.displayName]), [['local', 'local', '本地'], ['slurm-a', 'remote', 'Cluster A']]);
        assert.equal(r.backends[0].limits.min_free_gb, 15);
    });

    it('多吐的 host / ssh_user / credential_ref / workdir 不进视图（白名单）', () => {
        const leaky = { ...remote, host: 'h.invalid', ssh_user: 'u', credential_ref: 'cred', workdir: '/w', partition: 'p', limits: { ...remote.limits, host: 'h2', nested: { a: 1 } } };
        const r = parseBackendList(list({ backends: [local, leaky] }));
        const text = JSON.stringify(r);
        for (const s of ['h.invalid', '"u"', 'cred', '/w', '"p"', 'h2', 'nested']) {
            assert.ok(!text.includes(s), `${s} leaked: ${text}`);
        }
        assert.deepEqual(Object.keys(r.backends[1]).sort(), ['displayName', 'id', 'kind', 'limits']);
    });

    for (const [name, text] of [
        ['不是 JSON', 'not json'],
        ['schema 不认识', list({ schema: 2 })],
        ['缺 selected', JSON.stringify({ schema: 1, backends: [local] })],
        ['local 不在最前', list({ backends: [remote, local] })],
        ['id 重复', list({ backends: [local, remote, remote] })],
        ['id 形状不对', list({ backends: [local, { ...remote, id: '-rf' }] })],
        ['kind 与 id 对不上', list({ backends: [local, { ...remote, kind: 'local' }] })],
        ['缺 limits', list({ backends: [local, { ...remote, limits: undefined }] })],
    ] as const) {
        it(`${name}：按错误处理，不猜`, () => {
            assert.throws(() => parseBackendList(text), BackendOutputError);
        });
    }
});

describe('parseResolved', () => {
    it('读一个目标的用户视图', () => {
        assert.equal(parseResolved(JSON.stringify(remote)).id, 'slurm-a');
    });
    it('不是 JSON / 形状不对抛 BackendOutputError', () => {
        assert.throws(() => parseResolved('x'), BackendOutputError);
        assert.throws(() => parseResolved('[]'), BackendOutputError);
    });
    it('parseBackendView 只收已知键的标量限额', () => {
        assert.deepEqual(parseBackendView({ ...remote, limits: { cpus: 1, mem: null, time: [1], max_time: Infinity, host: 'h' } }).limits, { cpus: 1 });
    });
});

describe('parseProblem', () => {
    it('取 stderr 最后一行 JSON 的 code / error，原样', () => {
        const err = 'noise\n' + JSON.stringify({ ok: false, code: 'no-config', error: '选了远程执行后端 \'slurm-a\'，但没有配置' }) + '\n';
        assert.deepEqual(parseProblem(err, 2), { code: 'no-config', message: '选了远程执行后端 \'slurm-a\'，但没有配置' });
    });
    it('不是约定形状：原样截一段；空 stderr 给退出码', () => {
        assert.deepEqual(parseProblem('Traceback boom\n', 1), { code: 'failed', message: 'Traceback boom' });
        assert.deepEqual(parseProblem('', 7), { code: 'failed', message: 'exec_backend.py exited with code 7' });
    });
});

describe('orderedLimits', () => {
    it('已知项按固定顺序、带单位', () => {
        const rows = orderedLimits({ min_free_gb: 15, cpus: 4, mem: '8G', max_concurrent: 2, time: '04:00:00' });
        assert.deepEqual(rows.map(r => r.key), ['cpus', 'mem', 'time', 'max_concurrent', 'min_free_gb']);
        assert.equal(rows.find(r => r.key === 'min_free_gb')!.value, '15 GB');
    });
});

//（Ref）：list --json 的每个目标带 check / selectable，预检没过的不可选
describe('check / selectable（预检结论）', () => {
    const withCheck = (check: string, selectable: boolean) => ({ ...remote, check, selectable });
    const localN = { ...local, check: 'n/a', selectable: true };

    it('读出 check / selectable；旧命令行不带这两项：两项都没有，按可选处理', () => {
        const r = parseBackendList(list({ backends: [localN, withCheck('failed', false)] }));
        assert.deepEqual(r.backends.map(b => [b.id, b.check, b.selectable]), [['local', 'n/a', true], ['slurm-a', 'failed', false]]);
        const old = parseBackendList(list());
        assert.deepEqual(old.backends.map(b => [b.check, b.selectable]), [[undefined, undefined], [undefined, undefined]]);
        assert.equal(unselectableHint(old.backends[1]), undefined);
    });

    for (const [name, backends] of [
        ['只有 check 没有 selectable', [local, { ...remote, check: 'ok' }]],
        ['check 不认识', [local, withCheck('weird', false)]],
        ['selectable 不是布尔', [local, { ...remote, check: 'ok', selectable: 'yes' }]],
        ['ok 却不可选', [local, withCheck('ok', false)]],
        ['failed 却可选', [local, withCheck('failed', true)]],
        ['local 的 check 不是 n/a', [{ ...local, check: 'ok', selectable: true }, remote]],
        ['远程的 check 是 n/a', [local, withCheck('n/a', true)]],
    ] as const) {
        it(`${name}：按错误处理，不猜`, () => {
            assert.throws(() => parseBackendList(list({ backends })), BackendOutputError);
        });
    }

    it('不可选目标给出下一步命令：没查过先 deploy 再 check；失败 / 过期先 check', () => {
        const hint = (check: string) => unselectableHint(parseBackendView(withCheck(check, false)));
        assert.equal(hint('unchecked'), 'epda-remote deploy slurm-a, then epda-remote check slurm-a');
        assert.match(hint('failed')!, /^epda-remote check slurm-a /);
        assert.match(hint('stale')!, /^epda-remote check slurm-a /);
        assert.equal(unselectableHint(parseBackendView(withCheck('ok', true))), undefined);
        assert.equal(unselectableHint(parseBackendView(localN)), undefined);
    });
});

//（Ref）：凭据状态只从用户视图 list --json 的 credential.state 取；引用名不在用户视图里，也不进界面
describe('凭据状态解析', () => {
    const withCred = (credential: unknown) => ({ ...remote, credential });

    it('credential.state 进视图，且只有 state', () => {
        assert.deepEqual(parseBackendView(withCred({ state: 'ok' })).credential, { state: 'ok' });
        assert.deepEqual(parseBackendView(withCred({ state: 'no-credential', ref: 'ref-a', path: '/store' })).credential, { state: 'missing' });
        const text = JSON.stringify(parseBackendView({ ...withCred({ state: 'ok', ref: 'ref-a' }), credential_ref: 'ref-a', host: 'h.invalid' }));
        assert.ok(!text.includes('ref-a') && !text.includes('h.invalid'), text);
    });

    it('远程目标没有 credential（旧命令行）：视图里没有这一项；本地带了也不收', () => {
        assert.equal(parseBackendView(remote).credential, undefined);
        assert.equal('credential' in parseBackendView(remote), false);
        assert.equal(parseBackendView({ ...local, credential: { state: 'ok' } }).credential, undefined);
    });

    it('credential 不是 {state: 字符串}：输出错误', () => {
        for (const bad of [null, 'ok', 7, [], {}, { state: 1 }, { state: null }, { State: 'ok' }]) {
            assert.throws(() => parseBackendView(withCred(bad)), BackendOutputError, JSON.stringify(bad));
        }
    });

    it('credential.state 值域 → 界面状态；没见过的值一律 unknown', () => {
        assert.deepEqual(['ok', 'no-credential', 'insecure', 'no-store', 'store-in-workspace', 'bad-ref', 'unknown', 'exists', 'x', '', undefined].map(credentialStateFromValue),
            ['ok', 'missing', 'insecure', 'no-store', 'in-workspace', 'bad-ref', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown']);
    });
});

//（Ref）：本地磁盘配额只读展示与仅远程环节
describe('磁盘配额解析', () => {
    const doc = (over: Record<string, unknown> = {}) => JSON.stringify({ schema: 1, user: 'alice', session: 'ws1', limits: { session_gb: 20, job_gb: 10, user_gb: null, poll_s: 10 }, usage: { session_bytes: 3e9, user_bytes: null }, ...over });
    const bad = (text: string) => assert.throws(() => parseDiskQuota(text), BackendOutputError, text);

    it('白名单字段；没设用户总量就没有 userGb / userBytes', () => {
        assert.deepEqual(parseDiskQuota(doc({ host: 'h.invalid', extra: 1 })), { user: 'alice', session: 'ws1', limits: { sessionGb: 20, jobGb: 10, pollS: 10 }, usage: { sessionBytes: 3e9 } });
    });

    it('设了用户总量：用户用量必须同在', () => {
        const withUser = doc({ limits: { session_gb: 20, job_gb: 10, user_gb: 50 }, usage: { session_bytes: 0, user_bytes: 7 } });
        assert.deepEqual(parseDiskQuota(withUser).limits, { sessionGb: 20, jobGb: 10, userGb: 50 });
        assert.equal(parseDiskQuota(withUser).usage.userBytes, 7);
        bad(doc({ limits: { session_gb: 20, job_gb: 10, user_gb: 50 }, usage: { session_bytes: 0, user_bytes: null } }));
        bad(doc({ limits: { session_gb: 20, job_gb: 10, user_gb: null }, usage: { session_bytes: 0, user_bytes: 7 } }));
    });

    it('形状不对一律拒绝，不猜', () => {
        for (const t of ['nope', '[]', 'null', doc({ schema: 2 }), doc({ schema: undefined }), doc({ user: '../x' }), doc({ session: '' }), doc({ user: 7 }),
            doc({ limits: { session_gb: 0, job_gb: 1 } }), doc({ limits: { session_gb: 'x', job_gb: 1 } }), doc({ limits: { session_gb: 1, job_gb: 2 } }), doc({ limits: { session_gb: 10, job_gb: 5, user_gb: -1 }, usage: { session_bytes: 0, user_bytes: 0 } }),
            doc({ limits: { session_gb: 10, job_gb: 5, poll_s: 0 } }), doc({ limits: null }), doc({ usage: { session_bytes: -1 } }), doc({ usage: { session_bytes: '3' } }), doc({ usage: null })]) {
            bad(t);
        }
    });
});

describe('磁盘配额等级与格式', () => {
    it('严格大于上限才算超；恰好等于不算超；90% 起提醒', () => {
        assert.equal(quotaLevel(0, 10), 'ok');
        assert.equal(quotaLevel(8.99e9, 10), 'ok');
        assert.equal(quotaLevel(9e9, 10), 'warn');
        assert.equal(quotaLevel(10e9, 10), 'warn');
        assert.equal(quotaLevel(10e9 + 1, 10), 'over');
    });

    it('条的比例 0..1，超限封顶', () => {
        assert.equal(quotaRatio(5e9, 10), 0.5);
        assert.equal(quotaRatio(20e9, 10), 1);
        assert.equal(quotaRatio(0, 10), 0);
    });

    it('十进制单位、三位有效数字', () => {
        assert.deepEqual([0, 999, 1000, 1234, 4e6, 4.2e9, 12.34e9, 1.5e12].map(formatBytes), ['0 B', '999 B', '1 kB', '1.23 kB', '4 MB', '4.2 GB', '12.3 GB', '1.5 TB']);
        assert.deepEqual([20, 0.01, 0.005, 12.5].map(formatGb), ['20 GB', '0.01 GB', '0.005 GB', '12.5 GB']);
    });
});

describe('仅远程环节解析', () => {
    const one = { id: 'pex', reason: '没有本地 PEX 实现', issue: 1976 };

    it('取 id / 原因 / issue，多余字段丢弃；空清单合法', () => {
        assert.deepEqual(parseRemoteOnly(JSON.stringify([{ ...one, backends: ['remote'] }])), [one]);
        assert.deepEqual(parseRemoteOnly('[]'), []);
    });

    it('形状不对一律拒绝', () => {
        const bad = (v: unknown) => assert.throws(() => parseRemoteOnly(typeof v === 'string' ? v : JSON.stringify(v)), BackendOutputError, JSON.stringify(v));
        for (const v of ['nope', '{}', 'null', [1], [null], [{ ...one, id: '../x' }], [{ ...one, id: 7 }], [{ ...one, reason: '' }], [{ ...one, reason: '  ' }], [{ ...one, reason: 'a\nb' }],
            [{ ...one, reason: 'x'.repeat(201) }], [{ ...one, issue: 0 }], [{ ...one, issue: 1.5 }], [{ ...one, issue: '12' }], [{ id: 'pex', reason: 'r' }]]) {
            bad(v);
        }
    });
});
