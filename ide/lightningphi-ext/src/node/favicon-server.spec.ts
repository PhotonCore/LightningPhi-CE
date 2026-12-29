import { strict as assert } from 'assert';
import * as http from 'http';
import { AddressInfo } from 'net';
import { test } from 'node:test';
import * as express from '@theia/core/shared/express';
import { FAVICON_SVG } from '../common/favicon';
import { FaviconServer } from './favicon-server';

function get(port: number, path: string): Promise<{ status: number; type: string; body: string }> {
    return new Promise((resolve, reject) => {
        http.get({ port, path, host: '127.0.0.1' }, res => {
            let body = '';
            res.on('data', d => body += d);
            res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type']), body }));
        }).on('error', reject);
    });
}

test('FaviconServer：/favicon.ico 与 /favicon.svg 返回 200 和同一个 SVG；其它路径不受影响', async () => {
    const app = express();
    new FaviconServer().configure(app);
    app.get('/other', (_req, res) => { res.send('ok'); });
    const server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const port = (server.address() as AddressInfo).port;
        for (const p of ['/favicon.ico', '/favicon.svg']) {
            const r = await get(port, p);
            assert.equal(r.status, 200, p);
            assert.match(r.type, /image\/svg\+xml/);
            assert.equal(r.body, FAVICON_SVG);
        }
        assert.equal((await get(port, '/other')).body, 'ok');
        assert.equal((await get(port, '/nope')).status, 404);
    } finally {
        server.close();
    }
});

test('favicon 是纯几何 SVG：没有文字、外部引用与脚本', () => {
    assert.doesNotMatch(FAVICON_SVG, /<text|href=|<script|<image|<!ENTITY/i);
});
