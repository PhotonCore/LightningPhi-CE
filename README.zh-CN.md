[![English](https://img.shields.io/badge/lang-English-lightgrey)](README.md) [![简体中文](https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-blue)](README.zh-CN.md)

# LightningPhi™ CE（社区版）

LightningPhi™ CE 是 LightningPhi™ Pro 的开源内核，后者是 AI 原生的光电融合芯片设计工具链。它把设计流程拆成可以独立运行、可以检查的环节，每个环节都通过命令行调用，并把状态和产物写到磁盘上。CE 面向想在命令行下复现、学习或扩展光电设计流程的工程师、学生和研究者。

![LightningPhi™ 设计流程](docs/img/fig1-workflow.png)

*图 1　LightningPhi™ 设计流程* 

了解更多产品信息和联系方式，请访问公司网站：<https://photoncore.cn>。

## 1 特性亮点

LightningPhi™ 围绕三点构建：AI 原生、端到端，以及覆盖光电芯片涉及的全部设计领域。

### 1.1 AI 原生

**Agent 驱动。** LightningAgent™ 把设计意图转成对流程环节的工具调用。缺少取值时，它向用户追问，不自行编造；回答只引用工具返回的数据。

**知识库飞轮。** Agent 可以检索设计知识，如 PDK 登记、器件库和项目文档。每次运行的产物和已验证的结果安全地留存在文件系统中，沉淀为知识，用于下一次设计。

**工作流编排。** 工序链引擎负责环节的注册、调度和记录。环节之间以文件传递数据，每一步都可检查、可重跑。环节同时以 MCP 工具的形式暴露，任何 Agent 或 MCP 客户端都可以编排它们。

### 1.2 端到端：从设计意图到 GDS

一条流程把设计从需求出发，经器件与结构设计、版图与验证，做到 GDS 版图。上一个环节的输出就是下一个环节的输入，每次交接都是磁盘上的一个文件。

### 1.3 全领域

一颗光电芯片包含四类设计工作，LightningPhi™ 在同一环境里处理它们：

- **光子设计**：波导、微环、耦合器、调制器和滤波器，从参数化结构设计和版图，到设计规则检查，以及光学响应的电路级仿真。
- **数字电路**：控制和计算逻辑，从约束做到 RTL，与参考模型对拍，再综合成门级网表。
- **模拟电路**：位于数字逻辑与光器件之间的驱动、接收与偏置电路，在开源或客户的 PDK 上做电路级设计与仿真。CE 中的模拟电路是最小示例（单级放大器，用 ngspice 内置模型仿真）；光电设计中的驱动与接收级由 Pro 版提供。
- **ML 编译器**：编译器把神经网络模型降低（lowering）到加速器架构（CNN、TPU、OPU）上，包括图降低、算子映射与调度、量化。设计空间探索（DSE）在多个抽象层级上用代价与功能估算，搜索加速器的配置。流程导出加速器的 RTL，运行时（runtime）执行已编译的网络。

这些领域通常分属不同的工具和团队，决策却相互影响：模拟级的驱动摆幅决定光调制器的消光比，数字逻辑的时序决定模拟级怎样上电。LightningPhi™ 在各领域使用同一套环节模型和同一种验证约定，一个 Agent 和一份落在磁盘上的设计记录，就能判断跨领域的决策。

## 2 LightningPhi™ CE 与 LightningPhi™ Pro 对比

本节用两张表对比 CE 与 Pro 版各自提供的内容：先按模块列出功能，再列出设计示例。

✓ 表示提供，`-` 表示不提供，Coming soon 表示已规划、尚未完成。Pro 版比 CE 更深入的能力，在表中分行列出，标为“基础”和“高级”。

### 2.1 功能对比

下表按模块列出 CE 与 Pro 版的功能。

| 功能 | CE 社区版 | Pro 版 |
| --- | --- | --- |
| **通用** |  |  |
| 图形界面，本地单用户 | ✓ | ✓ |
| 执行后端：本地容器 | ✓ | ✓ |
| 执行后端：远程集群 | ✓（可选，需自备集群） | ✓ |
| 多用户与沙箱 | - | ✓ |
| 技术支持与定制 | - | ✓ |
| 许可证 | 开源（多种许可证） | 商业许可 |
| **模型工坊（Model Workshop）** |  |  |
| 模型设计 | - | ✓ |
| 模型配置（工作负载描述） | - | ✓ |
| 数据集工坊 | - | ✓ |
| 训练与微调 | - | ✓ |
| 推理（GPU / FPGA） | - | ✓ |
| **AI Agent（LightningAgent™）** |  |  |
| 基础：命令行对话，自带模型密钥 | ✓ | ✓ |
| 基础：对流程环节的工具调用（函数调用） | ✓ | ✓ |
| 高级：调优过的提示词、需求澄清与可行性检查 | - | ✓ |
| 高级：对文档与 MCP 源的知识库检索 | - | ✓ |
| 图形界面里的对话面板 | ✓ | ✓ |
| **设计空间探索（LightningDSE™）** |  |  |
| 多层级仿真（代价、功能、握手、周期精确） | - | ✓ |
| 加速器模型：CNN、TPU | - | ✓ |
| 加速器模型：OPU | - | Coming soon |
| RTL 导出 | - | ✓ |
| 光速级的 DSE 与优化 | - | ✓ |
| **光子设计系统（LightningPDS™）** |  |  |
| 基础：基于开源 gdsfactory 模板的参数化版图 | ✓ | ✓ |
| 高级：伴随法逆向设计（2D FDFD） | - | ✓ |
| 高级：FNO 代理模型（LightningFNO） | - | Coming soon |
| 图形界面里的 PDS 视图 | ✓ | ✓ |
| **原理图** |  |  |
| 由 RTL 生成原理图：Verilog / SystemVerilog 的层次框图 | ✓ | ✓ |
| 由 SPICE 网表生成原理图：电路符号，识别差分对与电流镜 | ✓ | ✓ |
| 查看已有的 xschem 原理图 | ✓ | ✓ |
| **仿真** |  |  |
| 数字：RTL 仿真与周期精确模型对拍 | ✓ | ✓ |
| 光子：网表提取与光谱仿真 | ✓ | ✓ |
| 模拟：用 ngspice 做 SPICE 仿真 | ✓ | ✓ |
| 波形查看器 | ✓ | ✓ |
| **PDK** |  |  |
| 开源电子 PDK：sky130A、gf180mcuD、ihp-sg13g2、ICsprout55（按上游声明用于研究与仿真），由用户从上游获取 | ✓ | ✓ |
| 开源光子 PDK：SiEPIC EBeam、gdsfactory 通用 PDK | ✓ | ✓ |
| 商业 PDK 与客户 PDK 集成 | - | ✓ |
| **EIC Implementation** |  |  |
| 基础：通用门级综合 | ✓ | ✓ |
| 基础：用开源 PDK 从 RTL 到 GDS（OpenROAD-flow-scripts；需要 Docker、Podman 或 P&R 服务），含布局规划预览与时序结果 | ✓ | ✓ |
| 高级：带工艺映射的综合、布局与功耗分析 | - | ✓ |
| **版图** |  |  |
| 版图生成（单环示例） | ✓ | ✓ |
| 图形界面里的版图查看器 | ✓ | ✓ |
| **版图验证** |  |  |
| DRC：用 PDK 规则集做 KLayout 检查，按规则统计违例，在版图查看器里标出（SiEPIC EBeam 用规则子集，不是代工厂签核） | ✓ | ✓ |
| LVS：用 KLayout 比对版图与网表（SPICE、CDL 或 xschem），不匹配的网络、器件、引脚和子电路实例在版图查看器里标出 | ✓ | ✓ |
| 光子验证与提取：缺失的连接、波导不匹配、弯曲点数、器件识别，以及光学网表 | ✓ | ✓ |
| **光电协同验证** |  |  |
| 按封装（单片、2.5D、3D）列出检查计划与输入就绪情况 | - | ✓ |
| 驱动器与加热器驱动级仿真：AC 与瞬态眼图 | - | ✓ |
| 接收端 TIA + VGA 仿真：AC、噪声、眼图 | - | ✓ |
| 光链路的光电协同仿真 | - | ✓ |
| 检查：端到端功能协同仿真、E/O 接口合规、功耗预算 | - | Coming soon |
| 检查：链路信号完整性、时序与延迟 | - | Coming soon |
| 检查：跨芯片连接性、热光耦合 | - | Coming soon |

### 2.2 设计示例

下表列出 CE 自带的示例设计，以及 Pro 版提供的完整设计。

| 示例 | CE 社区版 | Pro 版 |
| --- | --- | --- |
| **最小示例** |  |  |
| 数字流程最小示例：序列发生器 | ✓ | ✓ |
| 光学流程最小示例：单个微环谐振器 | ✓ | ✓ |
| 模拟流程最小示例：放大器 | ✓ | ✓ |
| **完整设计** |  |  |
| 光互连全链路：多通道、多波长 | - | ✓ |
| 计算核：CNN 与 TPU 加速器，ResNet-8 | - | ✓ |
| 计算核：OPU + CNN 加速器（ResNet-8）；ResNet-18 | - | Coming soon |
| 神经网络全链路：MLP / CNN 训练与推理（离线） | - | ✓ |
| 神经网络全链路：MLP / CNN 训练与推理（在线微调） | - | Coming soon |

## 3 快速开始

本节从一份全新的检出开始，安装依赖、启动图形界面并运行三个示例。命令行部分的验证环境为 Ubuntu 24.04（x86_64）与 Python 3.12，其他系统未验证。[用户手册](manual/user-manual.zh-CN.md)逐个介绍各个视图，并带着做完这三个示例。

```bash
git clone <REPO_URL>
cd LightningPhi-CE
```

`<REPO_URL>` 是占位，请换成你所在的发布页上给出的本仓库克隆地址。

### 3.1 安装依赖

这一步安装系统库和 Python 依赖，图形界面与命令行都要用到它们。脚本使用 apt，因此需要 Debian 或 Ubuntu 系统。先安装 Python 虚拟环境支持，再运行脚本；脚本会安装系统库（`iverilog`、`klayout`、`ngspice` 等），并按带哈希校验的锁文件安装 Python 依赖：

```bash
sudo apt-get update && sudo apt-get install -y python3 python3-venv   # 以 root 运行时去掉 sudo
bash ci/install-core-deps.sh .venv
```

依赖清单见 `ci/requirements/core.in`，锁文件为 `ci/requirements/core.lock`。ngspice（BSD-3-Clause）经 apt 安装，以独立进程运行，同样不随本仓库分发。KLayout（GPL-3.0-or-later）不随本仓库分发：系统包经 apt 安装，Python 绑定经 PyPI 装入虚拟环境，版图与 DRC 以独立进程或绑定方式调用。

SiEPIC 的 ANT、Dream 等库也不随本仓库分发，请按各自许可证用 `pip install` 自行安装；未安装时，依赖它们的光子环节不可用。

后续命令均使用 `.venv/bin/python`。

### 3.2 图形界面：构建与运行

图形界面是基于 Eclipse Theia 的浏览器应用，需要 Node.js 22 或更高版本、npm 10 或更高版本，以及编译原生模块和解压下载内容用的 gcc、make、python3、unzip 和 curl。Ubuntu 24.04 软件源里的 Node.js 是 18 版，太旧，请改用 https://nodejs.org 提供的 Linux 压缩包：从 `latest-v22.x` 目录下载 `node-v22.*-linux-x64.tar.xz`，用 `tar -xJf <文件> -C /usr/local --strip-components=1` 解压。`npm ci` 需要能访问 registry.npmjs.org 和 github.com，还会下载一份 Chrome，耗时几分钟，流量几百兆。在 Debian 和 Ubuntu 上，其余工具用 `sudo apt-get install -y build-essential unzip curl` 安装。在仓库根目录执行：

```bash
cd ide
npm ci                  # 安装依赖包
npm run plugins         # 下载 Surfer 波形查看器，并在 ide/vendor 下准备版图查看器和 gdsfactory
npm run build           # 编译扩展并打包前端
EPDA_SIEPIC_PYTHON=$PWD/../.venv/bin/python LF_WORKSPACE=$PWD/../core npm start
```

用浏览器打开 http://127.0.0.1:3000。`LF_WORKSPACE` 是界面打开的工作区，必须是 `core` 目录，因为各环节从它的根目录运行。`EPDA_SIEPIC_PYTHON` 让各环节使用 3.1 建好的虚拟环境。要改端口，设置 `PORT`。

界面只监听回环地址，没有登录。要从另一台机器访问，请用 `ssh -L 3000:127.0.0.1:3000 <主机>` 转发端口。环节和 Agent 发出的命令都直接以你的权限在本机运行，因此请在容器或虚拟机里运行，不要放在存有重要数据的主机上。要使用 Agent，请在设置里填入兼容 OpenAI 接口的端点、密钥和模型。

三个示例都从首页的 Examples 卡片生成，不需要命令行。每张卡片有一个 Generate 按钮，运行生成环节，并在对应的视图里打开结果：

- **数字，序列发生器**：Generate 运行 `sequencer`，在 Schematic 视图打开 RTL 层次框图，卡片显示时序约束是否满足。
- **光学，微环谐振器**：Generate 运行 `example_ring`，在 Layout 视图打开 `ring.gds`。再点 Verify and simulate，依次运行 `siepic_drc`、`siepic_verify`、`siepic_netlist` 和 `siepic_sim`，每个环节自动取上一个环节的输出作输入，最后在 Simulation 视图打开光谱。
- **模拟，放大器**：Generate 运行 `amplifier`，在 Schematic 视图打开 SPICE 原理图，卡片显示实测增益和带宽与目标的对比。

生成的文件写在工作区的 `out/runs/<run>/` 下。其他环节可以在 Simulation 视图里运行。

要把序列发生器做成版图，在运行页点 `pnr` 一行的 **Run**。该环节需要 x86_64 机器上的 Docker 或 Podman；第一次运行会下载 OpenROAD-flow-scripts 镜像（约 1.6 GB）。[用户手册](manual/user-manual.zh-CN.md)的 3.5.4、3.6.3 与 4.5 节有说明。

### 3.3 命令行示例一：数字流程最小示例 - 序列发生器

示例一是一个小型数字设计，从时序约束做到 RTL：N 路通道的使能依次错开置位，通道数是参数（1 至 16，缺省 4）。在仓库根目录运行：

```bash
.venv/bin/python core/examples/sequencer/run.py --channels 4 --out /tmp/seq-run
.venv/bin/python core/examples/sequencer/test_sequencer.py
```

`run.py` 依次运行六个环节。全部通过时退出码为 0，输出“约束判定：True”，并且 `/tmp/seq-run/report/report.json` 中的 `constraints_met` 为 `true`。`test_sequencer.py` 运行示例自带的测试。各环节与文件的说明见 `core/examples/sequencer/README.md`。

### 3.4 命令行示例二：光学流程最小示例 - 单个微环谐振器

示例二是一个小型光子设计，从器件参数做到光谱仿真。

```bash
.venv/bin/python core/test/common/ce_ring_smoke.py
```

脚本先生成版图，再依次运行 DRC、连接性验证、网表提取和光谱仿真。每一步输出一行 `PASS`，全部完成后输出“全部通过”，退出码为 0。缺少依赖时退出码为 2，并说明缺了什么，不会跳过该步骤。

### 3.5 命令行示例三：模拟流程最小示例 - 放大器

示例三是一个小型模拟设计，从电路参数做到实测增益和带宽。单级共源极放大器（NMOS、电阻负载、电阻分压偏置和负载电容）用 ngspice 内置模型仿真，不需要 PDK。示例测出直流增益、-3 dB 带宽、单位增益频率和静态功耗，并与你给定的目标对照：

```bash
.venv/bin/python core/examples/amplifier/run.py --out /tmp/amp-run --target-gain-db 14 --target-bw-mhz 10
.venv/bin/python core/examples/amplifier/test_amplifier.py
```

`run.py` 把网表 `amp.cir`、ngspice 原始输出 `sim.log` 和 `report.json` 写到 `/tmp/amp-run`，输出各项指标和 `verdict: pass`，退出码为 0。目标达不到时（例如 `--target-bw-mhz 20`），判定为 `fail` 并给出每项的裕量；因为仿真本身已经跑完，退出码仍为 0。宽度、长度、负载电阻和负载电容都是参数（见 `core/examples/amplifier/README.md`）。缺少 ngspice 时 `run.py` 以退出码 2 结束，指明缺了它，不写任何结果。`test_amplifier.py` 运行示例自带的测试。

## 4 贡献与许可

本节指向贡献指南和许可证。阅读代码与参与贡献见 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)，行为准则见 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。许可证见 `LICENSE`，第三方组件见 `NOTICE`。

LightningPhi™ 与 LightningAgent™ 是项目名称，™ 只用于标明名称。
