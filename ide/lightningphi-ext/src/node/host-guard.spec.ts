import { strict as assert } from 'assert';
import { test } from 'node:test';
import * as http from 'http';
import { AddressInfo } from 'net';
import { allowedHosts, hostnameOf, installHostGuard, isAllowedHostname, rejectReason } from './host-guard';

// 本机模式没有登录：只认回环 / localhost / 明确列出的主机名，修改类请求和 WebSocket 升级再核对 Origin（防 DNS 重绑定与跨站请求）

test('hostnameOf: host:port, IPv6 brackets, garbage', () => {
    assert.equal(hostnameOf('localhost:3000'), 'localhost');
    assert.equal(hostnameOf('127.0.0.1'), '127.0.0.1');
    assert.equal(hostnameOf('[::1]:3000'), '::1');
    assert.equal(hostnameOf('Example.COM:80'), 'example.com');
    for (const bad of [undefined, '', 'a b', 'evil.com/x', 'a:b:c', '[::1']) {
        assert.equal(hostnameOf(bad), undefined, String(bad));
    }
});

test('isAllowedHostname: loopback, localhost and the listed hosts only', () => {
    const extra = allowedHosts({ THEIA_HOSTS: 'ide.example:3000, other.example', LF_ALLOWED_HOSTS: 'third.example' }, 'bound.example');
    for (const h of ['localhost', 'app.localhost', '127.0.0.1', '127.5.5.5', '::1', 'ide.example', 'other.example', 'third.example', 'bound.example']) {
        assert.ok(isAllowedHostname(h, extra), h);
    }
    for (const h of ['evil.com', '203.0.113.5', '0.0.0.0', 'localhost.evil.com', undefined]) {
        assert.ok(!isAllowedHostname(h, extra), String(h));
    }
});

const req = (headers: Record<string, string>, method = 'GET') => ({ headers, method });
const none = new Set<string>();

test('rejectReason: Host always; Origin for unsafe methods and upgrades only', () => {
    assert.equal(rejectReason(req({ host: '127.0.0.1:3000' }), none), undefined);
    assert.match(rejectReason(req({ host: 'rebind.evil.com:3000' }), none)!, /Host/);
    assert.match(rejectReason(req({}), none)!, /Host/);
    // GET 带别的来源不拦（同源导航不带 Origin；跨站读取受同源策略挡着）
    assert.equal(rejectReason(req({ host: 'localhost:3000', origin: 'https://evil.com' }), none), undefined);
    // 修改类请求：来源页必须也是允许的主机
    assert.match(rejectReason(req({ host: 'localhost:3000', origin: 'https://evil.com' }, 'POST'), none)!, /Origin/);
    assert.match(rejectReason(req({ host: 'localhost:3000', origin: 'null' }, 'POST'), none)!, /Origin/);
    assert.equal(rejectReason(req({ host: 'localhost:3000', origin: 'http://localhost:3000' }, 'POST'), none), undefined);
    assert.equal(rejectReason(req({ host: 'localhost:3000' }, 'POST'), none), undefined);
    // WebSocket 升级总是核对 Origin
    assert.match(rejectReason(req({ host: 'localhost:3000', origin: 'https://evil.com' }), none, true)!, /Origin/);
    assert.equal(rejectReason(req({ host: 'localhost:3000', origin: 'http://127.0.0.1:3000' }), none, true), undefined);
});

function call(port: number, headers: Record<string, string>, method = 'GET'): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, method, path: '/', headers }, res => {
            let body = '';
            res.on('data', d => body += d);
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        });
        r.on('error', reject);
        r.end();
    });
}

test('installHostGuard: a real server answers 403 before any listener sees a bad request, and passes good ones through', async () => {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
        seen.push(`${req.method} ${req.headers.host}`);
        res.end('ok');
    });
    const logs: string[] = [];
    server.on('upgrade', (_req, socket) => socket.destroy());      // 和真的服务器一样挂着升级监听者
    installHostGuard(server, none, m => logs.push(m));
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    try {
        const good = await call(port, { Host: `localhost:${port}` });
        assert.deepEqual([good.status, good.body], [200, 'ok']);
        const rebind = await call(port, { Host: 'rebind.evil.com' });
        assert.equal(rebind.status, 403);
        assert.match(rebind.body, /Host/);
        const csrf = await call(port, { Host: `127.0.0.1:${port}`, Origin: 'https://evil.com' }, 'POST');
        assert.equal(csrf.status, 403);
        assert.deepEqual(seen, [`GET localhost:${port}`], 'only the good request reached the app');
        assert.equal(logs.length, 2);
        // 同一原因只记一次
        await call(port, { Host: 'rebind.evil.com' });
        assert.equal(logs.length, 2);
        // WebSocket 升级：坏 Origin 直接断开
        const status = await new Promise<string>((resolve, reject) => {
            const r = http.request({ host: '127.0.0.1', port, headers: { Host: `localhost:${port}`, Origin: 'https://evil.com', Connection: 'Upgrade', Upgrade: 'websocket' } });
            r.on('upgrade', () => resolve('upgraded'));
            r.on('response', res => resolve(`http ${res.statusCode}`));
            r.on('error', reject);
            r.end();
        });
        assert.equal(status, 'http 403');
    } finally {
        server.close();
        server.closeAllConnections();
    }
});
