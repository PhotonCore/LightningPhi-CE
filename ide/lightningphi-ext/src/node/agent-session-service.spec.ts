import { strict as assert } from 'assert';
import { test } from 'node:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentSessionCore, ExecFn, ExecResult, SESSION_SCRIPT, cliError } from './agent-session-service';

//：IDE 只调 accel-dse 的 scripts/common/session.py的 create / list，这里用假执行器验证调用与错误转述

const tmp = (): string => fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'agent-session-'));
const withScript = (root: string): string => {
    fs.mkdirSync(path.join(root, 'scripts', 'common'), { recursive: true });
    fs.writeFileSync(path.join(root, SESSION_SCRIPT), '# stub\n');
    return root;
};
const done = (dirs: string[]): void => dirs.forEach(d => fs.rmSync(d, { recursive: true, force: true }));

interface Call { file: string; args: string[]; cwd: string }
const recorder = (r: Partial<ExecResult>): { calls: Call[]; exec: ExecFn } => {
    const calls: Call[] = [];
    return { calls, exec: async (file, args, cwd) => { calls.push({ file, args, cwd }); return { code: 0, stdout: '', stderr: '', ...r }; } };
};

test('status：共享工作区 = 有 session.py 且没有 .session.json', async () => {
    const root = withScript(tmp());
    try {
        assert.deepEqual(await new AgentSessionCore(undefined, {}).status(root), { repo: root, session: undefined });
    } finally { done([root]); }
});

test('status：不是 accel-dse 仓库（没有 session.py）→ repo 缺省', async () => {
    const root = tmp();
    try {
        assert.deepEqual(await new AgentSessionCore(undefined, {}).status(root), { repo: undefined, session: undefined });
    } finally { done([root]); }
});

test('status：会话工作区读 .session.json，主仓库取登记的 repo，而不是会话目录自己', async () => {
    const repo = withScript(tmp());
    const sess = withScript(tmp());
    fs.writeFileSync(path.join(sess, '.session.json'), JSON.stringify({ name: '20261208-1409-abcd1234-pic', repo }));
    try {
        assert.deepEqual(await new AgentSessionCore(undefined, {}).status(sess), { repo, session: '20261208-1409-abcd1234-pic' });
    } finally { done([repo, sess]); }
});

test('status：.session.json 读不出来 / 登记的主仓库没了 → 仍是会话工作区，repo 缺省（不回退成共享工作区）', async () => {
    const broken = tmp();
    const gone = tmp();
    fs.writeFileSync(path.join(broken, '.session.json'), '{not json');
    fs.writeFileSync(path.join(gone, '.session.json'), JSON.stringify({ repo: '/nonexistent/repo' }));
    try {
        assert.deepEqual(await new AgentSessionCore(undefined, {}).status(broken), { repo: undefined, session: path.basename(broken) });
        assert.deepEqual(await new AgentSessionCore(undefined, {}).status(gone), { repo: undefined, session: path.basename(gone) });
    } finally { done([broken, gone]); }
});

test('create：python3 scripts/common/session.py create --target T --repo <仓库>，取 stdout 最后一行为会话路径', async () => {
    const root = withScript(tmp());
    const { calls, exec } = recorder({ stdout: 'warning: noise\n/srv/sessions/20261208-1409-abcd1234-pic\n' });
    try {
        const r = await new AgentSessionCore(exec, {}).create(root, 'pic');
        assert.deepEqual(r, { ok: true, path: '/srv/sessions/20261208-1409-abcd1234-pic' });
        assert.deepEqual(calls, [{ file: 'python3', args: [path.join(root, SESSION_SCRIPT), 'create', '--kind', 'plain', '--target', 'pic', '--repo', root], cwd: root }]);
    } finally { done([root]); }
});

test('status：plain 会话的 .session.json 没有 repo→ 主仓库取 ACCEL_PLATFORM_ROOT；没配或没有 session.py 时 repo 缺省、仍是会话工作区', async () => {
    const platform = withScript(tmp());
    const sess = tmp();
    fs.writeFileSync(path.join(sess, '.session.json'), JSON.stringify({ name: 'p1', kind: 'plain', target: 'pic' }));
    const bare = tmp();
    try {
        assert.deepEqual(await new AgentSessionCore(undefined, { ACCEL_PLATFORM_ROOT: platform }).status(sess), { repo: platform, session: 'p1' });
        assert.deepEqual(await new AgentSessionCore(undefined, {}).status(sess), { repo: undefined, session: 'p1' });
        assert.deepEqual(await new AgentSessionCore(undefined, { ACCEL_PLATFORM_ROOT: bare }).status(sess), { repo: undefined, session: 'p1' });
        const { calls, exec } = recorder({});
        assert.deepEqual(await new AgentSessionCore(exec, { ACCEL_PLATFORM_ROOT: platform }).touch(sess, 'p1'), { ok: true });
        assert.deepEqual(calls[0].args, [path.join(platform, SESSION_SCRIPT), 'touch', 'p1'], '在 plain 会话窗口里 touch / finish / list 经平台根的 session.py');
    } finally { done([platform, sess, bare]); }
});

test('status：共享工作区（没有 .session.json）不受 ACCEL_PLATFORM_ROOT 影响，仓库仍是打开的工作区', async () => {
    const root = withScript(tmp());
    const other = withScript(tmp());
    try {
        assert.deepEqual(await new AgentSessionCore(undefined, { ACCEL_PLATFORM_ROOT: other }).status(root), { repo: root, session: undefined });
    } finally { done([root, other]); }
});

test('create：从会话工作区发起时，--repo 是主仓库而不是会话目录', async () => {
    const repo = withScript(tmp());
    const sess = withScript(tmp());
    fs.writeFileSync(path.join(sess, '.session.json'), JSON.stringify({ name: 's', repo }));
    const { calls, exec } = recorder({ stdout: '/x/y\n' });
    try {
        await new AgentSessionCore(exec, {}).create(sess, 'epda');
        assert.equal(calls[0].args[calls[0].args.indexOf('--repo') + 1], repo);
        assert.equal(calls[0].cwd, repo);
    } finally { done([repo, sess]); }
});

test('create：后端拒绝（/data 可用 < 15 GB、活跃上限）→ 原因原样返回，去掉 "session: " 前缀', async () => {
    const root = withScript(tmp());
    const { exec } = recorder({ code: 1, stderr: 'session: /data 可用 9.0 GB < 15 GB，拒绝新建会话。可回收会话：无（先跑 session.py gc）\n' });
    try {
        assert.deepEqual(await new AgentSessionCore(exec, {}).create(root, 'pic'), { ok: false, error: '/data 可用 9.0 GB < 15 GB，拒绝新建会话。可回收会话：无（先跑 session.py gc）' });
    } finally { done([root]); }
});

test('create：退出码 0 但没输出路径 → 失败而不是返回空路径；python3 起不来 → 说明起不来', async () => {
    const root = withScript(tmp());
    try {
        const empty = await new AgentSessionCore(recorder({ stdout: '\n' }).exec).create(root, 'pic');
        assert.equal(empty.ok, false);
        const nope = await new AgentSessionCore(recorder({ code: null, spawnError: 'spawn python3 ENOENT' }).exec).create(root, 'pic');
        assert.deepEqual(nope, { ok: false, error: `cannot run ${SESSION_SCRIPT}: spawn python3 ENOENT` });
    } finally { done([root]); }
});

test('create / list：非 accel-dse 仓库不调后端；RPC 入参里的非法目标域被拒', async () => {
    const root = tmp();
    const { calls, exec } = recorder({});
    try {
        const core = new AgentSessionCore(exec, {});
        assert.equal((await core.create(root, 'pic')).ok, false);
        assert.equal((await core.list(root)).ok, false);
        withScript(root);
        const bad = await core.create(root, 'rm -rf' as never);
        assert.deepEqual(bad, { ok: false, error: 'unknown target rm -rf' });
        assert.deepEqual(calls, []);
    } finally { done([root]); }
});

test('list：session.py list --json → 名称 / 状态 / 大小 / 分支 / 最后活动，新的在前', async () => {
    const root = withScript(tmp());
    const rows = [
        { name: 'a', path: '/s/a', status: 'done', branch: 'session/a', last_active: '2026-12-01T00:00:00Z', size_mb: 3.2, target: 'pic' },
        { name: 'b', path: '/s/b', status: 'active', branch: 'session/b', last_active: '2026-12-08T00:00:00Z', size_mb: 1, target: 'epda' },
    ];
    const { calls, exec } = recorder({ stdout: JSON.stringify(rows) });
    try {
        const r = await new AgentSessionCore(exec, {}).list(root);
        assert.ok(r.ok);
        assert.deepEqual(r.sessions.map(s => [s.name, s.status, s.sizeMb, s.branch, s.lastActive]), [
            ['b', 'active', 1, 'session/b', '2026-12-08T00:00:00Z'], ['a', 'done', 3.2, 'session/a', '2026-12-01T00:00:00Z'],
        ]);
        assert.deepEqual(calls[0].args, [path.join(root, SESSION_SCRIPT), 'list', '--json']);
    } finally { done([root]); }
});

test('list：输出不是 JSON / 不是数组 / 后端失败 → 各自报错', async () => {
    const root = withScript(tmp());
    try {
        assert.deepEqual(await new AgentSessionCore(recorder({ stdout: 'oops' }).exec).list(root), { ok: false, error: 'session.py list --json did not return valid JSON' });
        assert.deepEqual(await new AgentSessionCore(recorder({ stdout: '{}' }).exec).list(root), { ok: false, error: 'session.py list --json did not return a list' });
        assert.deepEqual(await new AgentSessionCore(recorder({ code: 2, stderr: 'boom' }).exec).list(root), { ok: false, error: 'boom' });
        assert.deepEqual(await new AgentSessionCore(recorder({ stdout: '[]' }).exec).list(root), { ok: true, sessions: [] });
    } finally { done([root]); }
});

test('cliError：stderr 优先，其次 stdout，最后退出码', () => {
    assert.equal(cliError({ code: 1, stdout: 'o', stderr: 'session: e' }), 'e');
    assert.equal(cliError({ code: 1, stdout: 'o', stderr: '' }), 'o');
    assert.equal(cliError({ code: 7, stdout: '', stderr: '' }), 'exit 7');
});

//：touch / finish 的调用方是 IDE

test('create：活跃会话数到上限 → 失败带 limit 标记（IDE 据此给出「结束 / 丢弃」入口），其它拒绝没有', async () => {
    const root = withScript(tmp());
    try {
        const limit = await new AgentSessionCore(recorder({ code: 1, stderr: 'session: 活跃会话已达上限 6：a、b、c、d、e、f\n' }).exec).create(root, 'pic');
        assert.deepEqual(limit, { ok: false, error: '活跃会话已达上限 6：a、b、c、d、e、f', limit: true });
        const disk = await new AgentSessionCore(recorder({ code: 1, stderr: 'session: /data 可用 9.0 GB < 15 GB，拒绝新建会话。\n' }).exec).create(root, 'pic');
        assert.equal(disk.ok === false && disk.limit, undefined);
    } finally { done([root]); }
});

test('touch / finish：python3 session.py touch NAME / finish NAME done|failed，cwd 是主仓库（会话里发起也一样）', async () => {
    const repo = withScript(tmp());
    const sess = withScript(tmp());
    fs.writeFileSync(path.join(sess, '.session.json'), JSON.stringify({ name: 's', repo }));
    const { calls, exec } = recorder({});
    try {
        const core = new AgentSessionCore(exec, {});
        assert.deepEqual(await core.touch(sess, '20261208-1409-abcd1234-pic'), { ok: true });
        assert.deepEqual(await core.finish(repo, '20261208-1409-abcd1234-pic', 'done'), { ok: true });
        assert.deepEqual(await core.finish(repo, 'n', 'failed'), { ok: true });
        const script = path.join(repo, SESSION_SCRIPT);
        assert.deepEqual(calls, [
            { file: 'python3', args: [script, 'touch', '20261208-1409-abcd1234-pic'], cwd: repo },
            { file: 'python3', args: [script, 'finish', '20261208-1409-abcd1234-pic', 'done'], cwd: repo },
            { file: 'python3', args: [script, 'finish', 'n', 'failed'], cwd: repo },
        ]);
    } finally { done([repo, sess]); }
});

test('touch / finish：RPC 入参里的非法会话名（路径穿越、选项样式）/ 非法状态（含 bench-kept）不调后端', async () => {
    const root = withScript(tmp());
    const { calls, exec } = recorder({});
    try {
        const core = new AgentSessionCore(exec, {});
        for (const name of ['../x', 'a/b', '', '-rf', '.hidden', 'a b']) {
            assert.equal((await core.touch(root, name)).ok, false, name);
            assert.equal((await core.finish(root, name, 'done')).ok, false, name);
        }
        assert.deepEqual(await core.finish(root, 'n', 'bench-kept' as never), { ok: false, error: 'unknown status bench-kept' });
        assert.deepEqual(await core.finish(root, 'n', 'active' as never), { ok: false, error: 'unknown status active' });
        assert.deepEqual(calls, []);
    } finally { done([root]); }
});

test('touch / finish：非 accel-dse 仓库不调后端；后端报错（没有该会话）原样转述', async () => {
    const bare = tmp();
    const root = withScript(tmp());
    const { calls, exec } = recorder({});
    try {
        assert.equal((await new AgentSessionCore(exec, {}).touch(bare, 'n')).ok, false);
        assert.equal((await new AgentSessionCore(exec, {}).finish(bare, 'n', 'done')).ok, false);
        assert.deepEqual(calls, []);
        const missing = recorder({ code: 1, stderr: "session: 没有会话 'ghost'\n" }).exec;
        assert.deepEqual(await new AgentSessionCore(missing).finish(root, 'ghost', 'failed'), { ok: false, error: "没有会话 'ghost'" });
    } finally { done([bare, root]); }
});
