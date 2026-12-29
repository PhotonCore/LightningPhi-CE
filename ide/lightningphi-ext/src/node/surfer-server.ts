import * as fs from 'fs';
import * as path from 'path';
import { injectable } from '@theia/core/shared/inversify';
import * as express from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { SURFER_BASE_PATH, SURFER_READY_COMMAND, WAVEFORM_FILE_ROUTE, isWaveformPath } from '../common/waveform-protocol';

/**
 * 托管 Surfer 插件自带的 web 版（plugins/surfer-project.surfer/surfer），并提供波形文件读取。
 * 目录可以用 LF_SURFER_DIR 覆盖；默认相对 browser-app（`npm start` 的工作目录）。
 */
@injectable()
export class SurferServer implements BackendApplicationContribution {

    protected readonly surferDir = process.env.LF_SURFER_DIR
        ?? path.resolve(process.cwd(), '..', 'plugins', 'surfer-project.surfer', 'surfer');

    configure(app: express.Application): void {
        // 界面据此决定 Open waveform 可不可点，不必去请求会 404 的页面
        app.get(`${SURFER_BASE_PATH}status`, (_req, res) => {
            res.set('Cache-Control', 'no-store').json({ available: fs.existsSync(path.join(this.surferDir, 'index.html')) });
        });
        app.get(SURFER_BASE_PATH, (_req, res) => this.sendIndex(res));
        app.get(`${SURFER_BASE_PATH}index.html`, (_req, res) => this.sendIndex(res));
        app.use(SURFER_BASE_PATH, express.static(this.surferDir, { index: false }));

        app.get(WAVEFORM_FILE_ROUTE, (req, res) => {
            const file = typeof req.query.path === 'string' ? req.query.path : '';
            if (!path.isAbsolute(file) || !isWaveformPath(file)) {
                res.status(400).send('expected an absolute path to a .vcd / .fst / .ghw file');
                return;
            }
            res.sendFile(file, { dotfiles: 'allow' }, err => {
                if (err && !res.headersSent) {
                    res.status(404).send(String(err));
                }
            });
        });
    }

    protected sendIndex(res: express.Response): void {
        const indexPath = path.join(this.surferDir, 'index.html');
        if (!fs.existsSync(indexPath)) {
            res.status(404).type('text/plain').send(`Surfer web build not found at ${this.surferDir}. Run \`npm run plugins\` in the interface directory.`);
            return;
        }
        let html = fs.readFileSync(indexPath, 'utf8');
        // 原版假设部署在站点根目录，改成相对路径才能挂在子路径下
        html = html.replace(/<base href="\/"\s*\/?>/, '');
        html = html.replace(/(["'])\/(surfer\.js|surfer_bg\.wasm|manifest\.json)\1/g, '$1./$2$1');
        // service worker 会缓存旧版 wasm，IDE 里不需要离线能力
        html = html.replace(/navigator\.serviceWorker\.register\([^)]*\);/, '');
        // wasm 初始化完成、inject_message 可用之后通知宿主
        html = html.replace('/*SURFER_SETUP_HOOKS*/',
            `window.parent.postMessage({ command: '${SURFER_READY_COMMAND}' }, window.location.origin);`);
        // 空闲 / 隐藏时降低重绘频率（见 FRAME_THROTTLE），必须在 Surfer 自己的脚本之前
        html = html.replace('<head>', `<head><script>${FRAME_THROTTLE}</script>`);
        res.type('html').send(html);
    }
}

/**
 * Surfer（egui，wasm + WebGL）空闲时也每帧重绘：打开过 Simulation 的波形标签页后，iframe 一直以 60 fps 重绘，
 * 切到别的视图（标签页只是隐藏）也不停，客户端 CPU / GPU 一直很高。这里包一层 requestAnimationFrame：
 *   - 有输入（鼠标、键盘、滚轮、拖放）或宿主发来消息后的 1.5 秒内全速，交互不受影响；
 *   - 之后每 250 ms 一帧（4 fps），画面照常更新；
 *   - iframe 不可见（标签页隐藏：visibility / display / content-visibility）时不重绘，每 500 ms 看一次是否又显示了。
 * 推迟的帧用负数 id，cancelAnimationFrame 对应取消。
 */
const FRAME_THROTTLE = `(function () {
  var raf = window.requestAnimationFrame.bind(window), caf = window.cancelAnimationFrame.bind(window);
  var ACTIVE_MS = 1500, IDLE_FRAME_MS = 250, HIDDEN_POLL_MS = 500;
  var lastInput = Date.now(), pending = new Map(), seq = 0;
  var poke = function () { lastInput = Date.now(); };
  ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'keydown', 'keyup', 'touchstart', 'touchmove',
   'dragover', 'drop', 'focus', 'resize', 'message'].forEach(function (e) { window.addEventListener(e, poke, { capture: true, passive: true }); });
  var hidden = function () {
    if (document.hidden) { return true; }
    try {
      var f = window.frameElement;
      if (!f) { return false; }
      // 波形标签页隐藏时是 visibility: hidden（保留 iframe），元素尺寸还在，要让 checkVisibility 也看 visibility
      return f.checkVisibility ? !f.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true })
        : getComputedStyle(f).visibility === 'hidden' || f.getClientRects().length === 0;
    } catch (e) { return false; }
  };
  window.requestAnimationFrame = function (cb) {
    if (!hidden() && Date.now() - lastInput < ACTIVE_MS) { return raf(cb); }
    var id = --seq;
    var later = function (ms) {
      pending.set(id, { timer: setTimeout(function () {
        if (hidden()) { later(HIDDEN_POLL_MS); return; }
        pending.set(id, { frame: raf(function (t) { pending.delete(id); cb(t); }) });
      }, ms) });
    };
    later(hidden() ? HIDDEN_POLL_MS : IDLE_FRAME_MS);
    return id;
  };
  window.cancelAnimationFrame = function (id) {
    if (id >= 0) { caf(id); return; }
    var p = pending.get(id);
    if (p) { pending.delete(id); if (p.timer !== undefined) { clearTimeout(p.timer); } if (p.frame !== undefined) { caf(p.frame); } }
  };
})();`;
