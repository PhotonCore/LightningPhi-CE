import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { freePort } from '../support/app';
import { IDE_ROOT, SCRATCH } from '../support/env';
import { covers, expect, test } from '../support/fixtures';

/** Local mode is bound to loopback and checks the Host header; these are the guards of the CE build. */
test.describe('Security and robustness', () => {
    test('requests with a foreign Host header are refused with 403, loopback names are served',
        { annotation: covers('view:home') }, async ({ app, playwright }) => {
            const api = await playwright.request.newContext();
            const port = String(app.port);
            for (const host of ['evil.example.com', `evil.example.com:${port}`, `203.0.113.7:${port}`, '198.51.100.20', 'attacker.localhost.evil.test']) {
                const r = await api.get(app.url + '/', { headers: { Host: host }, failOnStatusCode: false });
                expect(r.status(), `Host: ${host}`).toBe(403);
            }
            for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
                const r = await api.get(app.url + '/', { headers: { Host: host }, failOnStatusCode: false });
                expect(r.status(), `Host: ${host}`).toBe(200);
            }
            // The refusal covers the API routes as well, not only the page
            const r = await api.get(app.url + '/lightningflow/isolation', { headers: { Host: 'evil.example.com' }, failOnStatusCode: false });
            expect(r.status()).toBe(403);
            await api.dispose();
        });

    test('HOST=0.0.0.0 is refused at start-up: exit code 78, an explanation, and nothing listens on the port',
        { annotation: covers('view:home') }, async () => {
            const port = await freePort();
            const log = path.join(SCRATCH, 'host-0000.log');
            const out = fs.openSync(log, 'w');
            const child = spawn('npm', ['start'], {
                cwd: path.join(IDE_ROOT, 'browser-app'), stdio: ['ignore', out, out],
                env: { ...process.env, HOST: '0.0.0.0', PORT: String(port), LF_WORKSPACE: path.join(SCRATCH, 'host-0000-ws'), THEIA_CONFIG_DIR: path.join(SCRATCH, 'host-0000-cfg') },
            });
            const code = await new Promise<number | null>(resolve => {
                const t = setTimeout(() => { child.kill('SIGKILL'); resolve(null); }, 60_000);
                child.once('exit', c => { clearTimeout(t); resolve(c); });
            });
            const text = fs.readFileSync(log, 'utf8');
            expect(code, text).toBe(78);
            expect(text).toMatch(/0\.0\.0\.0/);
            expect(text).toMatch(/127\.0\.0\.1/);
            const listening = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false);
            expect(listening).toBe(false);
        });

    test('file routes refuse paths that escape their directory or have the wrong type',
        { annotation: covers('view:layout', 'view:simulation') }, async ({ app, playwright, workspace }) => {
            const api = await playwright.request.newContext({ baseURL: app.url });
            const get = async (u: string) => (await api.get(u, { failOnStatusCode: false, maxRedirects: 0 })).status();
            // The manual and the Surfer assets are static roots: traversal out of them is refused
            expect(await get('/lightningflow/manual/..%2f..%2f..%2f..%2fetc/passwd')).toBeGreaterThanOrEqual(400);
            expect(await get('/lightningflow/manual/%2e%2e/%2e%2e/%2e%2e/etc/passwd')).toBeGreaterThanOrEqual(400);
            expect(await get('/lightningflow/surfer/..%2f..%2fpackage.json')).toBeGreaterThanOrEqual(400);
            // Waveform and layout routes only serve absolute paths of their own file types
            for (const bad of ['/etc/passwd', 'relative.vcd', '../../etc/passwd', `${workspace}/../../etc/passwd`, `${workspace}/nothing.txt`, '']) {
                const s = await get(`/lightningflow/waveform?path=${encodeURIComponent(bad)}`);
                expect(s, `waveform path=${bad}`).toBeGreaterThanOrEqual(400);
                expect(s, `waveform path=${bad}`).toBeLessThan(500);
            }
            for (const bad of ['/etc/passwd', 'relative.gds', '../../etc/passwd', '']) {
                const s = await get(`/lightningflow/layout/view?file=${encodeURIComponent(bad)}`);
                expect(s, `layout file=${bad}`).toBeGreaterThanOrEqual(400);
            }
            // A normalised path that does not exist is a plain 404, and no content of /etc leaks into the answer
            const res = await api.get(`/lightningflow/waveform?path=${encodeURIComponent(`${workspace}/../../../etc/passwd`)}`, { failOnStatusCode: false });
            expect(await res.text()).not.toContain('root:');
            await api.dispose();
        });

    test('the isolation badge reports local mode and the page never talks to a non-loopback host',
        { annotation: covers('view:home') }, async ({ ide, page }) => {
            const external: string[] = [];
            page.on('request', r => {
                const u = new URL(r.url());
                if (['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol) && !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) {
                    external.push(r.url());
                }
            });
            await expect(page.locator('.lf-isolation-badge')).toContainText('Local mode');
            await ide.openView('simulation');
            await ide.openView('layout');
            await ide.openView('pds');
            await ide.openView('agent');
            await page.waitForTimeout(1500);
            expect(external, 'requests to non-loopback hosts').toEqual([]);
        });
});
