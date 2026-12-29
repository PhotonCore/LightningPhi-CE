# CE end-to-end suite

Playwright Test suite for the graphical interface of the Community Edition build (`ide/`). It drives the production
bundle in headless Chromium against real tools (ngspice, iverilog, KLayout, gdsfactory, SiEPIC, Surfer); the only fake is the
language-model server of the Agent tests (`support/fake-openai.ts`, loopback only, scripted replies, no real key).

```bash
npm run build && npm run plugins          # once: bundle, Surfer plugin, kweb / gdsfactory virtual environments
EPDA_SIEPIC_PYTHON=$PWD/../.venv/bin/python npm run test:e2e
npm run test:e2e -- --shard=1/3           # split across machines
npm run test:e2e -- specs/schematic.spec.ts --workers=1
```

- Every worker starts its own backend on a loopback port with a private config directory; the workspace of a test is a fresh copy of `core/`.
  Variables: `E2E_WORKERS` (default: half of the CPUs, at most 4), `E2E_CORE`, `EPDA_SIEPIC_PYTHON`, `E2E_KEEP=1` (keep the scratch directory).
- Traces, screenshots and videos are kept for failed tests only. Reports: `playwright-report/ce/` (HTML), `test-results/ce/junit.xml`.
- Each test names the UI items it covers: `test('...', { annotation: covers('view:simulation', 'stage:sequencer') }, ...)`.
  `surface.json` lists every item of the CE interface (views, commands, menu entries, toolbar buttons, settings, registry stages, Home examples, header buttons).
  `specs/coverage-guard.spec.ts` fails when an item has no test or a `covers()` id does not exist; `specs/surface.spec.ts` fails when the running UI no longer matches
  `surface.json`. After adding a view, command or stage: `npm run test:e2e:surface`, review the diff, write the specs.
- Every test fails on a console error or uncaught page error unless it is allow-listed with a reason (`support/console-allow.ts`, `allowConsole()`).
- Screenshot baselines (`screenshots/`) cover static screens only and are generated on Linux x86_64: `npm run test:e2e -- --update-snapshots visual`.
