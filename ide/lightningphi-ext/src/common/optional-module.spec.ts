import assert = require('assert');
import { test } from 'node:test';
import { isMissingModule, optionalModule } from './optional-module';

test('optionalModule：要找的模块不存在 → undefined', () => {
    assert.equal(optionalModule('x-pro', () => require('./x-pro-not-here')), undefined);
});

test('optionalModule：模块在、内部依赖缺失 → 照常抛出（Require stack 含模块名也不吞）', () => {
    const e = Object.assign(new Error("Cannot find module './dep'\nRequire stack:\n- /a/x-pro.js"), { code: 'MODULE_NOT_FOUND' });
    assert.throws(() => optionalModule('x-pro', () => { throw e; }), /dep/);
});

test('optionalModule：其他错误照常抛出；成功时返回模块', () => {
    assert.throws(() => optionalModule('x-pro', () => { throw new Error('boom'); }), /boom/);
    assert.deepEqual(optionalModule('x-pro', () => ({ a: 1 })), { a: 1 });
});

test('isMissingModule：Node / esbuild 垫片的缺失提示按首行里的模块名判断', () => {
    assert.equal(isMissingModule(Object.assign(new Error("Cannot find module './x-pro'\nRequire stack:\n- /a/y.js"), { code: 'MODULE_NOT_FOUND' }), 'x-pro'), true);
    assert.equal(isMissingModule(new Error('Dynamic require of "./x-pro" is not supported'), 'x-pro'), true);
    // Require stack 里出现模块名不算
    assert.equal(isMissingModule(Object.assign(new Error("Cannot find module './dep'\nRequire stack:\n- /a/x-pro.js"), { code: 'MODULE_NOT_FOUND' }), 'x-pro'), false);
    assert.equal(isMissingModule(new Error('boom x-pro'), 'x-pro'), false);
});
