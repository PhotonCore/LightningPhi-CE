import { test } from 'node:test';
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorkspaceIndexServiceImpl } from './workspace-index-service';

test('#1214 concurrent first queries of a workspace all see its layouts', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-index-race-'));
    try {
        fs.writeFileSync(path.join(ws, 'a.gds'), 'x');
        const index = new WorkspaceIndexServiceImpl();
        const lists = await Promise.all([index.query([ws], ['layout']), index.query([ws], ['layout'])]);
        assert.deepEqual(lists.map(l => l.length), [1, 1]);
    } finally {
        fs.rmSync(ws, { recursive: true, force: true });
    }
});
