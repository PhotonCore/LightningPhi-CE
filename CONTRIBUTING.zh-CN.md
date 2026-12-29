[![English](https://img.shields.io/badge/lang-English-lightgrey)](CONTRIBUTING.md) [![简体中文](https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-blue)](CONTRIBUTING.zh-CN.md)

# 参与贡献

欢迎提交问题与改动。本页说明如何报告问题、如何熟悉源码、如何测试改动，以及 PR 的处理方式。提交前请先阅读。

## 1 提问题

提 issue 时写清：做了什么、预期结果、实际结果、系统与版本、最小复现步骤。安全问题不要公开提，见 [SECURITY.zh-CN.md](SECURITY.zh-CN.md)。

## 2 源码走读

本节是代码地图。命令都在仓库根目录执行，Python 用 [README](README.zh-CN.md) 里装好的 `.venv/bin/python`。

### 2.1 目录地图

| 路径 | 内容 |
| --- | --- |
| `core/scripts/common/` | `flow-stages.json` 环节注册表，`flow_stages.py` 校验与读取，`runlog.py` 运行目录与环节记录，`roots.py` 路径根，`safe_fs.py` 不跟随符号链接的读文件，`stage_tools.py` 与 `stage_mcp_server.py` 环节工具与 MCP 服务，`pdk_open.py` 开源 PDK 登记，`chips.py`、`process_check.py` 工艺检查 |
| `core/scripts/agent/` | 命令行 Agent：`lightning_agent.py` 对话循环，`agent_tools.py` 可调用的工具，`prompts/base.md` 基础提示词 |
| `core/scripts/flow.py` | 完整流程引擎的入口；本版本没有带它的一个依赖（`drv_seq_flow.py`），**不能直接运行**，请用下面各示例的入口 |
| `core/examples/sequencer/` | 数字示例：`run.py` 命令行，`seqflow.py` 六个环节，`seq_model.py` 周期模型，`seq_check.py` 逐拍对拍，`stagger_*.v` 与 `tb_*.v` RTL 和测试台，`test_sequencer.py`、`test_synth.py` |
| `core/examples/amplifier/` | 模拟示例：`run.py` 命令行，`amp_lib.py` 网表生成、仿真与测量，`test_amplifier.py` |
| `core/pic/common/siepic/` | 光学示例：`example_ring.py` 出版图；`driver.py` 环节驱动；`run_example_ring.py`、`run_drc.py`、`run_verify.py`、`run_netlist.py`、`run_sim.py` 各个 runner；`rt.py` runner 公共函数 |
| `core/pic/common/siepic_*.py` | 光学各环节的命令行入口（`siepic_drc.py`、`siepic_example_ring.py` 等），各自只调 `driver.main` |
| `core/pic/common/pds/`、`pds_build.py` | 基于 gdsfactory 模板的参数化版图：`pds_cli.py` 命令行，`gf_lib.py` 调用 gdsfactory，`pds_build.py` 环节入口 |
| `core/test/common/` | core 单测与单环冒烟 `ce_ring_smoke.py` |
| `ide/` | 图形界面，一个 Theia 应用：`browser-app/` 应用本体，`lightningphi-ext/src/{browser,common,node}` 视图、前后端共用的协议和后端，`scripts/` 插件下载 |
| `ci/` | 依赖锁文件、安装脚本、单测清单 `core-tests.txt`、冒烟、公开门禁与许可证扫描 |
| `.github/workflows/ci.yml` | 持续集成：`gate` 与 `core` 两个任务 |
| `manual/` | 用户手册（英文与中文），配图在 `docs/img/manual/` |

### 2.2 一条主线

所有示例走同一个模式：**入口脚本 → 按固定顺序调环节 → 每个环节把结果写进运行目录**。

数字示例（入口到产物，缩进表示调用）：

```text
core/examples/sequencer/run.py          main()：解析参数，检查通道数
  seqflow.run_flow(a, want, Run(out))   按 STAGES = dse, config, sim, rtl, export, report 顺序
    run.status(s) == "ok" 则跳过（--force 重跑）
    stage_dse / stage_config / stage_sim / stage_rtl / stage_export / stage_report
      with run.stage(名, params): …     进入写 <out>/<环节>/stage.json（running），退出写 ok 或 failed
      st.save_json(...)                 产物落盘，如 dse/selected.json
      stage_rtl                         用 iverilog / vvp 仿真 stagger_*.v，与 seq_model.py 逐拍对拍
    stage_report                        汇总成 report/report.json 的 constraints_met
```

光学示例（环节由注册表登记，驱动统一）：

```text
core/pic/common/siepic_drc.py           命令行入口（verify / netlist / sim 同理）
  siepic/driver.py  main(stage)         parser(stage) 解析参数 → run_stage(stage, a)
    runlog.Run.open(--run)              运行目录；run.stage(...) 写 <运行目录>/<环节>/stage.json
    STAGES[stage]                       stage_drc / stage_verify / stage_netlist / stage_sim
      run_runner("run_drc.py", …)       起子进程跑 runner（klayout / SiEPIC 只在 runner 里导入）
      产物：siepic_drc/drc.json 等；结论写进 stage.json 的 metrics
```

环节的名字、输入输出和参数在 `core/scripts/common/flow-stages.json` 里登记一次，`flow_stages.py` 的 `validate` 负责校验，`runlog.require` 在环节开始前检查上游产物在不在。图形界面、MCP 服务和 Agent 读的是同一份注册表，所以登记过的环节在三者里都可用。

### 2.3 三个示例怎么读

1. **数字，序列发生器。**入口 `core/examples/sequencer/run.py`；环节在 `seqflow.py`（函数 `stage_*`），约束与时序在 `timing`、`seq_model.py`。产物在 `<out>/<环节>/`，最终判定是 `<out>/report/report.json`。运行：`python3 core/examples/sequencer/run.py --channels 4 --out /tmp/seq-run`。同一个 `--out` 里已完成的环节会跳过，所以改参数要加 `--force` 或换一个目录；`--stagger-ticks` 只能取 1、2、4，一个输出目录只对应一个通道数。
2. **光学，单个微环谐振器。**整条链路最短的读法是 `core/test/common/ce_ring_smoke.py`（`run_chain`）：先 `example_ring.py` 出版图，再依次调 `siepic_drc.py`、`siepic_verify.py`、`siepic_netlist.py`、`siepic_sim.py`。版图参数（半径、间隙）在 `example_ring.py` 的 `build` 里。运行：`.venv/bin/python core/test/common/ce_ring_smoke.py`。
3. **模拟，放大器。**入口 `core/examples/amplifier/run.py`；`amp_lib.py` 写网表、调 ngspice，并测量增益、带宽、单位增益频率和功耗；判定在 `report.json`。运行：`python3 core/examples/amplifier/run.py --out /tmp/amp-run --target-gain-db 14 --target-bw-mhz 10`。

### 2.4 图形界面

界面是一个 Theia 应用，只有一个扩展 `ide/lightningphi-ext`。每个视图通过 `src/browser/view-registration.ts` 里的 `ViewRegistration` 自己登记，导航、首页和工具栏都按已登记的视图生成。环节在本机从工作区根目录运行，用的注册表与命令行相同。首页的 Examples 卡片定义在 `src/common/examples.ts`，由 `src/browser/home/examples-model.ts` 运行。

### 2.5 怎么新增一个环节

1. **脚本。**数字示例里加 `stage_<名>(run, a)` 并写进 `run_flow` 的 `fns` 与 `STAGES`；光学一类的环节在 `core/pic/common/siepic/driver.py` 加 `stage_<名>` 并登记到 `STAGES`，新建同名 runner 与 `siepic_<名>.py` 入口。
2. **注册。**在 `core/scripts/common/flow-stages.json` 的 `stages` 加一项（`id`、`domain`、`command`、`inputs`、`outputs`、`params_schema` 等），新的产物类型先加到 `artifacts`；用 `flow_stages.validate` 校验。
3. **测试。**放 `core/test/common/`，只用标准库或锁文件里的依赖，缺依赖要失败而不是跳过；在 `ci/core-tests.txt` 加一行。
4. **文档。**`manual/user-manual.md` 与 `manual/user-manual.zh-CN.md` 的环节表（表 A-2）各补一行；示例目录有 README 的同步改。

## 3 测试

```bash
bash ci/install-core-deps.sh .venv        # 装依赖（Debian / Ubuntu，需要 sudo 与联网）
bash ci/run-core-tests.sh .venv           # 跑 ci/core-tests.txt 里登记的单测，任一失败即失败
.venv/bin/python ci/core_smoke_ring.py --core core   # 单环冒烟（CI 跑的）
python3 ci/public_gate.py .               # 本地公开门禁：密钥形态、文件类型、大小、符号链接
.venv/bin/python ci/license_scan.py --python   # Python 依赖许可证清单
(cd ide && npm test)                      # 图形界面的单测（先 npm ci）
(cd ide && npm run test:e2e)              # 图形界面的端到端套件，见 ide/e2e/ce/README.md（先 npm ci、npm run plugins、npm run build、npx playwright install chromium；加 -- --shard=1/2 可分片）
```

序列发生器的测试不在清单里，单独跑 `core/examples/sequencer/test_sequencer.py`；更长的全量对拍用 `core/examples/sequencer/seq_check.py`（约 30 秒）。

## 4 约定

- **风格。**Python 3.12，标准库优先；界面用 TypeScript。文件头或函数的文档字符串写清做什么、输入输出、退出码；错误要说明缺什么，不用假结果掩盖失败。文档以英文为主，主要文档附简体中文版；代码、命令、标识符保持原样。
- **提交。**一个提交做一件事。提交信息用英文：标题一句话说清改了什么，正文写原因与验证方式。
- **PR。**从默认分支切出你的分支，改动小而集中。修缺陷请附能复现该缺陷的测试，新功能请附测试。在本地跑过受影响的测试，并在描述里写：改了什么、怎么验证的、没验证什么。

## 5 DCO

本项目用 [Developer Certificate of Origin](https://developercertificate.org/)：提交即声明你有权以项目许可证贡献这些代码。每个提交加一行：

```
Signed-off-by: 你的名字 <你的邮箱>
```

用 `git commit -s` 自动添加。没有签名的提交不会被接受。本项目目前不要求签署 CLA。

## 6 PR 的处理方式

公开仓是从维护者的私有开发仓单向导出的，因此 PR 不会直接合并，而是这样处理：

1. 维护者评审你的 PR；
2. 通过后，维护者用 `git format-patch` 取出补丁，按路径映射（`core/` 对应私有仓里后端子项目的根目录，`ide/` 对应界面项目）用 `git am` 应用到私有仓，保留你的作者信息与 `Signed-off-by`，再走私有仓的正常评审；
3. 下一次导出时，你的改动随新版本出现在公开仓，维护者随后关闭原 PR 并留言说明。

因此你的 PR 可能不会显示为“已合并”，但作者署名会保留。导出时有少量文本清理，个别行可能与你提交的不完全一致。

## 7 行为准则

参与即表示同意遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
