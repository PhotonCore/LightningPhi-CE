# ci/：持续集成脚本

`.github/workflows/ci.yml` 在标准 GitHub Actions runner（ubuntu-24.04）上跑五个任务，不需要任何自建机器：

| 任务 | 做什么 |
|---|---|
| `gate` | `ci/public_gate.py`：扫整个仓库的密钥 / 凭据形态、禁止的文件类型（版图、模型、压缩包等）、二进制、超大文件、符号链接 |
| `core` | 装锁定依赖 → 单环示例冒烟（版图、DRC、verify、网表、仿真，要求 0 违规 / 0 错误且谱里有谐振）→ 单测 → Python 依赖许可证清单 |
| `ide` | `ide/` 里 `npm ci` → `npm run plugins`（从 Open VSX / PyPI 取插件，要联网）→ `npm run build`（tsc 与 theia build）→ `npm test`。Node 22，npm 缓存用 setup-node 的 `cache` 选项（以 `ide/package-lock.json` 为键）。约 5 分钟（npm ci 约 2.5 分钟、plugins 约 1 分钟、build 约 10 秒、npm test 约 10 秒，不含 runner 排队与装系统包） |
| `pnr` | `ci/pnr_smoke.py`：拉 ORFS 镜像（digest 钉在 `core/scripts/Netlist/orfs-image.sh`，`docker pull` 最多试 3 次）→ 序列发生器 N=4 经 `pnr` 的 `local-container` 后端（`--cap-drop ALL`、非 root、无网络）出 `6_final.gds`，要求作业 done、GDS > 100 KB、详细布线违例序列以 0 结束、有 setup 余量。**非必过**（`continue-on-error: true`），先观察稳定性。约 1 分钟（不含拉镜像，镜像压缩约 1.6 GB） |
| `e2e` | 图形界面端到端套件 `ide/e2e/ce/`（Playwright Test）：只在 push 到 main 与手动触发（`workflow_dispatch`）时跑，不拦 PR；`needs: ide`。分 2 路分片（`--shard=1/2`、`2/2`，`fail-fast: false`），每路各自装 core 依赖、系统包（`build-essential unzip curl xschem xvfb`；示意图用例要求真实的 xschem，缺了会直接报错）、`npm ci`、`npm run plugins`、`npm run build`、`npx playwright install --with-deps chromium`，设 `EPDA_SIEPIC_PYTHON` 后跑 `npm run test:e2e -- --shard=N/2`；失败时把 `ide/playwright-report/` 与 `ide/test-results/` 作为 artifact `e2e-report-N` 上传（保留 7 天） |

## 本地复现（Debian / Ubuntu，Python 3.12）

```bash
bash ci/install-core-deps.sh .venv        # 系统包 + 带哈希校验的 pip 依赖
.venv/bin/python ci/core_smoke_ring.py --core core
bash ci/run-core-tests.sh .venv
python3 ci/public_gate.py .
.venv/bin/python ci/license_scan.py --python
```

P&R 冒烟（要 docker；首次会拉 ORFS 镜像）：

```bash
. core/scripts/Netlist/orfs-image.sh && docker pull "$ORFS_IMAGE"
python3 ci/pnr_smoke.py --core core --channels 4      # 只用标准库，成功退出 0；失败时打印 run.log 与 make_*.out 的尾部
```

`pnr` 的 sidecar 后端（旁路服务容器，CE 不开放 docker 套接字时用）不在公开 CI 里跑：它要两个容器和一个共享卷，由私有仓的 `test/Netlist/pnr.py` 在算力机上覆盖。

界面与端到端（Node 22；先装 `build-essential unzip curl`，`npm ci` 会下载 Chrome）：

```bash
cd ide && npm ci && npm run plugins && npm run build && npm test
npx playwright install --with-deps chromium
EPDA_SIEPIC_PYTHON=$PWD/../.venv/bin/python npm run test:e2e -- --shard=1/2
EPDA_SIEPIC_PYTHON=$PWD/../.venv/bin/python npm run test:e2e -- --shard=2/2   # 不分片就去掉 --shard
```

## 依赖锁
- `ci/requirements/core.in` 是直接依赖，`core.lock` 是 `pip-compile --generate-hashes` 的结果（含传递依赖与 sha256）；安装一律 `--require-hashes`。
- 升级：改 `core.in` → 重新生成 `core.lock` → 跑一遍上面的命令 → 一起提交。
- workflow 里的第三方 action 固定到 commit sha（注释里是对应版本）。

## 许可证清单
`ci/license-policy.json`：`allowed` 是直接通过的许可证；`reviewed` 逐个包写明许可证与理由（许可证文字变了就要重审）；其余一律失败。清单（包名、版本、许可证）作为构建产物上传。
说明：`siepic_ebeam_pdk` 的 PyPI 包自带若干额外的工艺库，本仓不分发它们，只是安装时一并取到；扫描只看许可证字段，不判断这些库的使用条件。

## 单测清单
`ci/core-tests.txt` 每行一个脚本（相对仓库根），`run-core-tests.sh` 逐个用 venv 的 python 跑，任一失败即失败；登记 0 个也算失败。登记条件：只用标准库或锁文件里的依赖（含 `install-core-deps.sh` 装的 iverilog / klayout / ngspice）、不依赖内部环境、缺依赖失败而不是跳过。新增单测改好后加一行。
`run-core-tests.sh` 在跑任何单测之前先查依赖（iverilog、klayout、ngspice、yowasp-yosys 与锁文件里的 Python 包），缺任一项退出 2；并把 venv 的 `bin` 放进 `PATH`（部分单测按 PATH 找 yowasp-yosys）。个别单测自己带 SKIP 分支（缺 iverilog / mcp 时退出 0），靠这道前置检查保证走不到。
**不登记**：`core/test/common/photonics_siepic.py`——需要挂载 SiEPIC EBeam PDK 与 photonic-analog 镜像，干净环境里 7 项失败（缺 PDK 挂载）。

## 端到端套件 `ide/e2e/ce/`
套件本身在 `ide/e2e/ce/`，用法、环境变量和覆盖守卫见 `ide/e2e/ce/README.md`。每个 worker 自起一个后端（回环端口、独立配置目录），工作区是 `core/` 的一份新拷贝，所以 workflow 里不需要另起后端。
- 分片：Playwright 按用例分片，两路合起来是全部用例；`coverage-guard.spec.ts`（检查界面清单 `surface.json` 里每一项都有用例）在其中一路。
- 本地并发：`E2E_WORKERS`（默认 CPU 数的一半，最多 4）。
- 截图基线（`ide/e2e/ce/screenshots/`）只覆盖静态界面，在 Linux x86_64 上生成；门禁（`public_gate.py`）只对这个目录下、文件头校验通过的 PNG 放行二进制。
- `npm ci` 里 keytar 的预编译包从 github.com 取，偶发连不上，所以 `ide` 与 `e2e` 两个任务的 `npm ci` 都最多重试 3 次。
