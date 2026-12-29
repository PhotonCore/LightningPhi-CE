import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Paths and environment of the CE suite. The suite lives in `ide/e2e/ce/` of the public tree and tests that tree's
 * production build: `ide/` (this directory's grand-parent) is the application root, `../core` is the design workspace.
 * Everything can be overridden from the environment so the same suite runs against other layouts.
 */
export const IDE_ROOT = path.resolve(process.env.E2E_IDE_ROOT ?? path.join(__dirname, '..', '..', '..'));
export const CORE_DIR = path.resolve(process.env.E2E_CORE ?? path.join(IDE_ROOT, '..', 'core'));
export const BACKEND_MAIN = path.join(IDE_ROOT, 'browser-app', 'lib', 'backend', 'main.js');
export const PLUGINS_DIR = path.join(IDE_ROOT, 'plugins');
export const SIEPIC_PYTHON = process.env.EPDA_SIEPIC_PYTHON ?? path.join(IDE_ROOT, '..', '.venv', 'bin', 'python');
export const FIXTURES = path.join(__dirname, '..', 'fixtures');
export const SURFACE_FILE = path.join(__dirname, '..', 'surface.json');

/** Per-run scratch root; every worker and test makes its own sub-directories below it. */
export const SCRATCH = process.env.E2E_SCRATCH ?? fs.mkdtempSync(path.join(os.tmpdir(), 'lf-ce-e2e-'));
// Workers are forked from the runner and inherit this, so they all share one scratch root.
process.env.E2E_SCRATCH = SCRATCH;

/** Directory names that are never copied from `core/` into a test workspace (`.ide` is the workspace index the app writes when it has been started on `core/`). */
const SKIP = new Set(['out', '.ide', '.git', '__pycache__', 'node_modules']);

export function copyTree(from: string, to: string): void {
    fs.mkdirSync(to, { recursive: true });
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
        if (SKIP.has(e.name)) {
            continue;
        }
        const src = path.join(from, e.name);
        const dst = path.join(to, e.name);
        if (e.isDirectory()) {
            copyTree(src, dst);
        } else if (e.isFile()) {
            fs.copyFileSync(src, dst);
        }
    }
}

/** A fresh design workspace: a copy of the shipped `core/` (no run output). */
export function makeWorkspace(parent: string, name = 'ws'): string {
    const dir = fs.mkdtempSync(path.join(parent, `${name}-`));
    copyTree(CORE_DIR, dir);
    return dir;
}

export function prerequisites(): string[] {
    const missing: string[] = [];
    const need = (p: string, why: string) => { if (!fs.existsSync(p)) { missing.push(`${why}: ${p}`); } };
    need(BACKEND_MAIN, 'built application (run `npm run build` in ide/)');
    need(CORE_DIR, 'core workspace');
    need(SIEPIC_PYTHON, 'Python of the core venv (EPDA_SIEPIC_PYTHON, see README step 3.1)');
    need(path.join(PLUGINS_DIR, 'surfer-project.surfer', 'package.json'), 'Surfer plugin (run `npm run plugins` in ide/)');
    need(path.join(IDE_ROOT, 'vendor', 'kweb-venv', 'bin', 'python'), 'kweb venv (run `npm run plugins` in ide/)');
    need(path.join(IDE_ROOT, 'vendor', 'gdsfactory-venv', 'bin', 'python'), 'gdsfactory venv (run `npm run plugins` in ide/)');
    return missing;
}
