import { strict as assert } from 'assert';
import { test } from 'node:test';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as express from '@theia/core/shared/express';
import { ManualServer } from './manual-server';

/** 手册页按装配取舍：公开版没有 pro/ 目录，保留基础页面里的公开版文字；商业版在 pro/ 里放自己的文字 */

function serve(dir: string): Promise<{ get(url: string): Promise<{ status: number; body: string }>; close(): void }> {
    process.env.LF_MANUAL_DIR = dir;
    const app = express();
    new ManualServer().configure(app);
    delete process.env.LF_MANUAL_DIR;
    const server = http.createServer(app);
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
        const port = (server.address() as { port: number }).port;
        resolve({
            get: url => new Promise((res, rej) => http.get(`http://127.0.0.1:${port}${url}`, r => {
                let body = '';
                r.on('data', d => body += d);
                r.on('end', () => res({ status: r.statusCode ?? 0, body }));
            }).on('error', rej)),
            close: () => server.close(),
        });
    }));
}

const PAGE = '<html><body><!--lf-or:model--><p>CE: enter a key.</p><!--/lf-or:model--></body></html>';

test('手册页：没有 pro/（公开版）显示公开版文字，不留占位', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-manual-'));
    fs.writeFileSync(path.join(dir, 'home.html'), PAGE);
    fs.writeFileSync(path.join(dir, 'index.html'), '<html><!--lf-or:model-->IDX<!--/lf-or:model--></html>');
    const s = await serve(dir);
    try {
        const home = await s.get('/lightningflow/manual/home.html');
        assert.equal(home.status, 200);
        assert.match(home.body, /CE: enter a key\./);
        assert.ok(!home.body.includes('lf-or'));
        assert.match((await s.get('/lightningflow/manual/index.html')).body, /IDX/);
        assert.equal((await s.get('/lightningflow/manual/nope.html')).status, 404);
    } finally {
        s.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('手册页：有 pro/<名字>.html（商业版）就取代公开版文字', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-manual-'));
    fs.mkdirSync(path.join(dir, 'pro'));
    fs.writeFileSync(path.join(dir, 'home.html'), PAGE);
    fs.writeFileSync(path.join(dir, 'pro', 'model.html'), '<p>The administrator configures the model.</p>');
    const s = await serve(dir);
    try {
        const home = await s.get('/lightningflow/manual/home.html');
        assert.match(home.body, /The administrator configures the model\./);
        assert.ok(!/CE: enter a key/.test(home.body));
    } finally {
        s.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
