'use strict';
// 单测看门狗（`node --require ./test-guard.js --test ...`，子进程经 execArgv 继承）。
// --test-timeout 只管单个用例；用例都跑完但进程不退出时它不起作用，这里补上：超时就点名、报残留资源、以失败退出。
// 定时器 unref，正常结束的进程不受影响。主进程的期限更长，用来兜住子进程连事件循环都停了的情况。
const fs = require('fs');
const path = require('path');

// 主进程的 argv[1] 也是 spec 路径，只有 NODE_TEST_CONTEXT 能区分出跑单个文件的子进程
const file = process.env.NODE_TEST_CONTEXT && process.argv[1] ? path.relative(process.cwd(), process.argv[1]) : undefined;
const limit = Number(file ? process.env.LF_TEST_FILE_TIMEOUT_MS || 180_000 : process.env.LF_TEST_RUN_TIMEOUT_MS || 600_000);

/** 本进程的直接子进程（只在 Linux 上能列出） */
function children() {
    try {
        return fs.readFileSync(`/proc/${process.pid}/task/${process.pid}/children`, 'utf8').split(' ').filter(Boolean).map(pid => {
            try {
                return { pid: Number(pid), cmd: fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim() };
            } catch {
                return { pid: Number(pid), cmd: '' };
            }
        });
    } catch {
        return [];
    }
}

setTimeout(() => {
    const left = children();
    const lines = [`[test-guard] ${file || '测试主进程'} 超过 ${limit} ms 没有退出`,
        `[test-guard] 残留资源: ${process.getActiveResourcesInfo().join(', ') || '无'}`,
        ...left.map(c => `[test-guard] 残留子进程 ${c.pid}: ${c.cmd}`)];
    fs.writeSync(2, lines.join('\n') + '\n');
    for (const c of left) {
        try { process.kill(c.pid, 'SIGKILL'); } catch { /* 已经退出 */ }
    }
    process.exit(1);
}, limit).unref();
