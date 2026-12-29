[![English](https://img.shields.io/badge/lang-English-lightgrey)](user-manual.md) [![简体中文](https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-blue)](user-manual.zh-CN.md)

# LightningPhi™ 社区版用户手册

本手册按使用顺序介绍 LightningPhi™ 社区版（Community Edition，CE），从第一次启动到得到一份检查过的版图，同时讲图形界面与命令行两种用法。阅读前请先按 [README.zh-CN.md](../README.zh-CN.md) 第 3 节装好依赖。

## 1 概述

LightningPhi™ 社区版是面向光电融合芯片的设计环境。流程引擎把设计拆成若干环节，逐个运行，并把每个环节的状态与文件写进磁盘上的运行目录。同一批环节可以从三处启动：图形界面、命令行，以及任何支持模型上下文协议（Model Context Protocol，MCP）的客户端。图形界面运行在浏览器中，服务端就是启动它的那台机器。设计流程如图 1-1 所示。

![主页上的设计流程](../docs/img/manual/flow.png)

*图 1-1　主页上的设计流程：先是 LightningAgent™，随后分成光子分支（LightningPDS™、PIC Downstream）与电子分支（EIC Simulation、EIC Implementation）*

PIC 指光子集成电路（Photonic Integrated Circuit），EIC 指电子集成电路（Electronic Integrated Circuit）。图中的方块可以打开界面里对应的视图，第 2 章介绍这些视图。第 3 章依次做三个小设计：错开上电序列发生器（数字）、微环谐振器（光子）和单级放大器（模拟），并借它们走遍各个视图。第 4 章在命令行重做这三个示例，并接入 MCP 客户端。第 5 章列出常见问题，附录 A 说明各环节写出的文件。

界面只监听本机回环地址，没有登录。环节以及智能体发出的命令都以你的身份在本机运行，标题栏上的 **Local mode · NOT isolated** 标记就是这个提示。请在容器或虚拟机里运行，不要放在存有重要数据的主机上。

### 1.1 可用的工艺设计套件（PDK）

工艺设计套件（Process Design Kit，PDK）提供某一工艺的器件库、设计规则与仿真模型。社区版可使用表 1-1 中的 6 个 PDK。

*表 1-1　社区版可用的 PDK*

| 分组 | PDK | 工艺 | 社区版中的用途 | 获取方式 |
| --- | --- | --- | --- | --- |
| 光子 | SiEPIC EBeam | 220 nm 绝缘体上硅（Silicon on Insulator，SOI），电子束曝光 | 单环示例：版图、规则检查、连通性验证、网表提取、光谱仿真 | 随 `ci/install-core-deps.sh` 安装的 Python 包提供 |
| 光子 | gdsfactory 通用 PDK | 通用 220 nm SOI，理论模型，没有代工厂数据 | LightningPDS™ 的参数化模板与版图视图的器件库 | 随 Python 包与 `npm run plugins` 安装 |
| 电子 | sky130A | 130 nm CMOS | 物理实现（`pnr`）、版图视图的图层配色与规则检查 | `pdk_open.py fetch sky130A` |
| 电子 | gf180mcuD | 180 nm CMOS | 物理实现（`pnr`）、版图视图的图层配色与规则检查 | `pdk_open.py fetch gf180mcuD` |
| 电子 | ihp-sg13g2 | 130 nm SiGe BiCMOS | 物理实现（`pnr`）、版图视图的图层配色、规则检查与版图与原理图一致性检查 | `pdk_open.py fetch ihp-sg13g2` |
| 电子 | ICS55（ICsprout55） | 55 nm CMOS | 仅物理实现（`pnr`）；没有规则文件 | `pdk_open.py fetch ics55` |

**SiEPIC EBeam。**该 PDK 的规则检查只覆盖一部分设计规则，结果不能替代代工厂的签核。

**gdsfactory 通用 PDK。**该 PDK 没有规则文件，用它生成的版图不显示检查按钮。

**sky130A、gf180mcuD、ihp-sg13g2。**社区版不分发这三个开源 PDK 的数据。`pdk_open.py` 从上游下载固定版本到你指定的目录，并按记录的摘要校验（见 4.4）。每个 PDK 约 1 GB。启动界面时把环境变量 `PDK_ROOT` 设为该目录，这些 PDK 就会出现在版图视图和“芯片与 PDK”对话框中。

**ICS55。**上游声明该 PDK 仅限教育、研究与试流片，使用前请阅读其说明。用 ICS55 跑 `pnr` 需要 `PDK_ROOT` 下有已下载的数据，且本机有容器运行时。它没有寄生提取规则，线延迟按布线结果估算；也没有签核用的规则文件。

**选择 PDK。**工作区里的 `chips.json` 为每颗芯片的文件指定 PDK。LightningAgent™ 视图的 **Choose PDKs…** 按钮打开“Chips and PDK”对话框，只列出已安装的 PDK。也可以手写 `chips.json`，3.6 节给出一个例子。放大器示例使用 ngspice 内置的晶体管模型，不需要 PDK。

## 2 认识界面

本章说明窗口的组成、工作区目录，以及界面提供的版本管理。

### 2.1 窗口组成

窗口分为五个区域，如图 2-1 所示，示例为 LightningPDS™ 视图。

![窗口的五个区域](../docs/img/manual/interface.png)

*图 2-1　窗口的五个区域，圆点数字与下列编号对应（LightningPDS™ 视图）*

1. **标题栏。**从左到右依次是菜单按钮、产品名称与版本、工作区名称、**Local mode · NOT isolated** 标记；右侧是语言按钮（地球图标，**EN** 或 **中**）、主题按钮（浅色或深色）、用户手册按钮（**?**）和 **AI Chat** 按钮。鼠标指向标记可读到完整的警告。Home 与 LightningAgent™ 视图自带聊天，因此这两个视图里不显示 AI Chat 按钮。
2. **导航栏。**每个视图一个图标，从上到下依次是 Home、LightningAgent™、LightningPDS™、Schematic、Simulation、Layout、Explorer 和 Source Control。再次点击当前视图的图标可收起侧边面板。底部的齿轮图标打开菜单，含 **Command Palette…**、**Settings**、**AI Configuration**、**Extensions**、**Keyboard Shortcuts**、**Tasks** 和 **Themes**。
3. **侧边面板。**当前视图的列表与参数，分为若干可折叠的小节。拖动侧边面板与工作区之间的边界可调整宽度。
4. **中间工作区。**以标签页显示图表、表格、版图、原理图和文件。每个视图只显示自己的标签页，其他标签页是隐藏而不是关闭。
5. **状态栏。**显示分支、问题计数和通知。

菜单按钮打开主菜单，含 **File**、**Edit**、**Selection**、**View**、**Go**、**Terminal** 和 **Help**。**Help → Open User Manual** 与 **?** 按钮在新的浏览器标签页中打开界面自带的手册。语言按钮在英文与简体中文之间切换。本手册按英文界面编写，按钮与小节名称以粗体给出，与英文界面中的文字一致。

首次打开某个工作区时，界面会询问是否信任此文件夹中文件的作者。请选择 **Yes, I trust the authors**。选择 **No, I don't trust the authors** 则以受限模式打开，任务、AI 等功能不可用。

表 2-1 列出各视图及其对应的章节。

*表 2-1　视图*

| 视图 | 作用 | 章节 |
| --- | --- | --- |
| Home | 新建设计、生成三个示例、重新打开最近的工作区、查看设计流程 | 3.1 |
| LightningAgent™ | 与能运行环节的语言模型聊天，并记录设计需求 | 3.2 |
| Schematic | 只读查看 RTL 框图、SPICE 网表原理图与 Xschem 原理图 | 3.3 |
| LightningPDS™ | 用 gdsfactory 模板生成光子器件的参数化版图 | 3.4 |
| Simulation | 运行页中的环节表、SPICE 测试平台、波形 | 3.5 |
| Layout | 查看版图，运行规则检查与版图与原理图一致性检查，生成器件库中的器件 | 3.6 |
| Explorer | 浏览与编辑工作区文件 | 2.2 |
| Source Control | 工作区的 Git 历史 | 2.3 |

### 2.2 工作区与资源管理器

工作区是界面打开的文件夹，设计文件与全部运行产物都在其中。点击导航栏的 **Explorer**，以目录树显示工作区，如图 2-2 所示。

![资源管理器与运行目录中的文件](../docs/img/manual/explorer.png)

*图 2-2　资源管理器：展开了微环示例的运行目录，`netlist.spi` 在中间工作区打开*

单击文本文件，在中间工作区打开。`.gds` 文件在 Layout 视图中打开，`.vcd`、`.fst`、`.ghw` 文件在 Simulation 视图的 Surfer 中打开，Xschem 的 `.sch` 文件在 Schematic 视图中打开。对 `.sv`、`.v`、`.f` 文件，右键选择 **Open Schematic** 可画出模块层次，双击则打开文本。搜索整个工作区使用 Ctrl+Shift+F。

工作区必须是仓库的 `core` 目录或它的副本，因为各环节从该目录的根运行。README 3.2 节的启动命令直接打开 `core`。要保持仓库干净，可先把 `core` 复制到别处，再把该目录作为 `LF_WORKSPACE`。表 2-2 列出工作区里的内容。

*表 2-2　工作区中的目录与文件*

| 路径 | 内容 | 写入方 |
| --- | --- | --- |
| `examples/`、`pic/`、`scripts/`、`test/`、`docs/` | 随 `core` 提供的示例、环节驱动、测试与说明 | 用户，仅在修改环节时 |
| `chips.json` | 芯片及各自的 PDK，见 1.1 | 用户，或 **Choose PDKs…** 对话框 |
| `requirements/` | 每个 LightningAgent™ 会话一份 `<会话名>.req.json` 和一份可读的 `<会话名>.md` | LightningAgent™ 视图 |
| `pic/devices/<器件名>/` | `task.json`（LightningPDS™ 器件的模板与参数）与 `result/`（版图） | LightningPDS™ 视图 |
| `out/runs/<运行号>/` | 每次运行一个目录，见附录 A | 各环节 |
| `out/layout/gdsfactory/` | 版图视图的器件库生成的版图 | Layout 视图 |
| `out/xschem/` | 渲染出的 Xschem 原理图与导出的网表 | Schematic 视图 |
| `.ide/` | 工作区设置与界面的文件索引 | 界面 |

**运行号。**在界面里新建的运行，运行号为 `<UTC 时间 YYYYmmdd-HHMMSS>-<名称>`，例如 `20261226-101320-example-ring`。名称由小写字母、数字和连字符组成。智能体或命令行启动的运行使用给定的名称。

**运行目录由各环节写入，请勿手工修改。**运行目录可以删除以释放空间。每个环节的文件清单记录在它的 `stage.json` 中。

### 2.3 源代码管理

Source Control 视图用 Git 记录工作区的历史。点击导航栏的 **Source Control**。文件夹还没有仓库时，在 **Changes** 小节点击 **Initialize Repository**，之后该小节列出改动的文件。

- **暂存。**点击文件旁的 **+**，把该文件列入下一次提交。
- **比较。**单击改动的文件，并排显示修改前后的内容。
- **提交。**在消息框中输入说明，点击 **Commit** 或按 Ctrl+Enter。没有已暂存的文件时，界面会询问是否先暂存全部改动。
- **历史。**展开 **Graph** 小节查看提交记录，如图 2-3 所示。

![源代码管理历史](../docs/img/manual/scm-history.png)

*图 2-3　Source Control：**Graph** 小节中的提交记录*

缺省不排除任何文件，`out/` 下的运行产物与其他文件一样出现在改动列表中。要把它们排除在历史之外，在工作区的 `.gitignore` 中加一行 `out/` 之类的规则。

提交缺省署名为 **LightningPhi User**。要改成自己的署名，点击齿轮图标，选择 **Settings**，搜索 `lightningflow.git`，填写 **Name** 与 **Email**，如图 2-4 所示。**Save** 把署名写入工作区仓库的本地 Git 配置；仓库尚未初始化时，署名在初始化时写入。**Restore default** 恢复缺省署名。

![Git 署名设置](../docs/img/manual/settings-git.png)

*图 2-4　Git 署名设置*

## 3 一个完整例子

本章按流程顺序做出社区版的三个设计，并借它们走遍每个视图。设计都刻意做得很小：Verilog 写的错开上电序列发生器（数字）、单个 add-drop 微环谐振器（光子）和共源极放大器（模拟）。

本章假定界面已按 README 3.2 节启动，浏览器里显示着 Home 页面。“环节”是流程中登记的一个步骤，例如 `sequencer` 或 `siepic_drc`，全部环节见表 A-2。

### 3.1 Home 与 Examples 卡片

Home 是第一个视图，也是同时得到三类设计最快的方式。页面如图 3-1 所示。

![Home 页面](../docs/img/manual/home.png)

*图 3-1　Home：左侧为 **Create new design** 和三张示例卡片，右侧为设计流程图*

- **Create new design。**在输入框中描述设计，点击 **Create** 或按 Ctrl+Enter。界面切换到 LightningAgent™，新建一个以描述开头几个词命名的需求会话，并把描述作为第一条聊天消息发出。聊天需要语言模型，见 3.2 节。
- **示例卡片。**每个设计一张卡片，带 **Generate** 按钮。按钮运行生成该设计的环节，并在对应的视图中打开结果。图 3-2 是卡片运行之后的样子。
- **Recent workspaces。**最近打开的工作区，当前工作区标有 **current**。单击条目打开对应工作区。
- **流程图。**右半部分以动画依次高亮流程的五个步骤。图下方的按钮是 **Previous**、**Play** 或 **Pause**、**Next** 和 **Replay**，圆点用于跳到指定步骤，下方文字说明当前高亮的步骤。单击方块打开视图：LightningAgent™ 打开 LightningAgent™，LightningPDS™ 打开 LightningPDS™，PIC Downstream 与 EIC Implementation 打开 Layout，EIC Simulation 打开 Simulation。流程图只用于说明流程，不会启动任何环节。

![生成之后的示例卡片](../docs/img/manual/home-examples.png)

*图 3-2　三张示例卡片点击 **Generate** 之后的样子（光子卡片另点了 **Verify and simulate**）*

三张卡片的行为如下。

- **Digital · stagger sequencer。****Generate** 以 4 通道、4 个 tick 的错开间隔运行环节 `sequencer`。卡片显示 `constraints_met`，RTL 以框图形式在 Schematic 视图中打开。**Open core.sv** 与 **Open waveform** 重新打开 RTL 与波形。
- **Optical · microring resonator。****Generate** 以环半径 10 µm、耦合间隙 0.2 µm 运行 `example_ring`，并在 Layout 视图中打开 `ring.gds`。**Verify and simulate** 随后依次运行 `siepic_drc`、`siepic_verify`、`siepic_netlist` 和 `siepic_sim`，把每个环节的输出交给下一个环节，在卡片上逐项打勾，并在 Simulation 视图中打开光谱。
- **Analog · amplifier。****Generate** 运行 `amplifier`，写出网表并用 ngspice 仿真。卡片显示判定结果、增益和带宽，对照的目标为 14 dB 与 10 MHz，**Open amp.cir** 把网表显示为原理图。

每张卡片都写入工作区的 `out/runs/<运行号>/`，并以 **Done · run &lt;运行号&gt;** 显示运行号。缺少某个工具时，卡片会说明缺的是什么，例如 `Cannot run stage amplifier on this machine: missing ngspice (executable not found on PATH)`，并保留 **Generate** 按钮，装好后可重试。

现在先把三个示例都生成一遍，后面各节会打开它们的结果。

### 3.2 LightningAgent™

LightningAgent™ 视图记录设计需求，并提供一个能替你运行环节的语言模型聊天。社区版不带模型，需要你自己提供一个遵循 OpenAI 聊天补全协议的服务地址、密钥和模型名。

#### 3.2.1 接入模型

在齿轮菜单中打开 **Settings**，搜索 `lightningflow.ai`，使用 **Lightningflow › Ai** 下的 **Endpoints** 编辑器，如图 3-3 所示。

![AI 服务设置](../docs/img/manual/settings-ai.png)

*图 3-3　设置中的 **Endpoints** 与 **Default Model**（图中的取值为占位内容）*

1. 点击 **Add endpoint**。
2. 填写 **Name**（简短标签，作为模型 id 的前缀）、**Base URL**（提供 `<地址>/chat/completions` 的地址）、**API key** 和 **Models**（模型名，用逗号分隔）。
3. 在 **Default Model** 中选择模型，条目格式为 `<服务名>/<模型名>`。

密钥只保存在用户设置里，不会写进工作区。修改之后，界面可能提示重启应用，点击 **Cancel** 可继续当前会话。没有模型时，聊天输入框显示 **AI features are disabled**，从 Home 发出的消息会得到 `Couldn't find a ready language model`。需求仍然可以手工编辑。聊天请求只发往你配置的服务地址。标题栏的 **AI Chat** 按钮打开另一个通用聊天面板，使用同一个模型。

#### 3.2.2 需求与聊天

点击导航栏的 **LightningAgent™**，视图如图 3-4 所示。侧边面板有 **Sessions**、**Requirements** 和 **Connected** 三个小节，中间工作区左侧是聊天，右侧是需求表。

![LightningAgent 视图](../docs/img/manual/agent-empty.png)

*图 3-4　LightningAgent™ 视图：一个会话、一条需求*

- **Sessions。**一个会话保存一个设计的需求和聊天。鼠标指向小节标题，点击 **+** 新建，也可以在 Home 的 **Create new design** 里直接开始。会话的需求保存为 `requirements/<名称>.req.json`，并附有可读副本 `requirements/<名称>.md`。会话名称可在需求表顶部修改。
- **需求表。**共七个分组：**Workload**、**Performance**、**Area & Power**、**Platform**、**Interfaces**、**Photonic** 和 **Other**，其后是 **Process selection**、**Open questions** 和 **Flow plan**。点击分组旁的 **+**，在可搜索的列表中选择 key，再填写比较符、取值与单位。没有任何环节读取的 key 标注 **Not used by any stage**。点击行首的状态圆圈，在 open、proposed、confirmed 之间切换。**Show** 筛选按钮按状态过滤各行。
- **Process selection。****Choose PDKs…** 打开 1.1 节所说的“Chips and PDK”对话框。**In use (chips.json)** 一行列出芯片及其 PDK。
- **Connected。**智能体当前使用的模型、技能、MCP 服务器和知识来源，各带状态指示。

在聊天框输入请求并按 Enter，例如 `Generate a microring layout with radius 10 um and gap 0.2 um.`。模型回答，并可以调用已登记的环节。社区版里它使用五个作用于环节注册表的工具：列出环节及本机能运行什么、运行环节、读取环节状态、取消环节、读取产物。每次调用工具之前，聊天中会出现 **Confirm Tool Execution** 卡片，如图 3-5 所示。

![工具调用确认](../docs/img/manual/agent-allow.png)

*图 3-5　等待确认的工具调用：**Deny** 或 **Allow***

点击 **Allow** 放行本次调用，点击 **Deny** 拒绝。按钮旁的箭头给出更多选项。对已完成的环节用 force 选项重新运行时，还会弹出审批对话框，显示环节名与将执行的命令；点击 **Approve** 运行，点击 **Reject** 则不启动任何东西。智能体只转述工具返回的内容，缺少取值时会向你提问，不会自行编造。图 3-6 是一次完成的对话。

![环节运行之后的聊天](../docs/img/manual/agent-chat.png)

*图 3-6　模型通过工具调用运行 `example_ring` 之后的聊天。图中的模型是脚本化的替身，真实模型的措辞会不同*

刷新页面后聊天记录不保留，需求与运行文件保留。环节写出的文件照常出现在运行目录中，**Simulation** 会列出这次运行，见 3.5 节。同一个智能体也可以在命令行使用，见 4.2 节。

### 3.3 Schematic

Schematic 视图绘制你已有的文件，只读。侧边面板按分组列出工作区的设计文件：**Sources**（`.v`、`.sv`）、**File lists**（`.f`）、**Xschem Schematics**（`.sch`）和 **SPICE Netlists**（`.cir`、`.sp`、`.spice`、`.cdl`）。在 **Filter files** 中输入文字可缩小列表，单击文件在独立标签页中打开。工具栏有 **Fit**、**Expand one level**、**Collapse everything** 和重新读取按钮，状态行给出块与连线的数量及耗时。

**RTL 框图。**点击序列发生器运行产生的 `core.sv`，或任意 Verilog 文件。界面用 slang 前端展开源码，把每个模块实例画成一个块，实例之间的连线画成连接（图 3-7）。单击块选中，双击在独立视图中打开该模块，图上方的面包屑可返回上一级。块标题上的三角形把它就地展开。**Hide clock / reset** 隐藏时钟与复位连接。被使用但在工作区里没有定义的模块，会按名称报出。

![RTL 框图](../docs/img/manual/schematic-rtl.png)

*图 3-7　`core.sv` 的 RTL 框图：顶层模块 `stagger_seq_cfg`，内部是 `stagger_seq` 的实例 `u`*

**SPICE 网表。**网表以子电路层次的形式打开。不含其他子电路的叶子子电路画成原理图，使用晶体管、电阻、电容和电源符号。差分对与电流镜会被识别，并在虚线框内对称绘制。要试一下，把下面的五管运算跨导放大器存为工作区中的 `src/spice/ota5t.cir`，再点击侧边面板的刷新按钮。

```spice
* 5T OTA: current-mirror load, differential pair with a tail transistor
.subckt ota5t inp inn out vb vdd vss
XM1 x inp tail vss sg13_lv_nmos w=4u l=0.5u
XM2 out inn tail vss sg13_lv_nmos w=4u l=0.5u
XMt tail vb vss vss sg13_lv_nmos w=8u l=1u
XM3 x x vdd vdd sg13_lv_pmos w=8u l=0.5u
XM4 out x vdd vdd sg13_lv_pmos w=8u l=0.5u
RL out vss 10k
CL out vss 1p
.ends ota5t
```

![SPICE 原理图](../docs/img/manual/schematic-spice.png)

*图 3-8　`ota5t.cir` 的原理图，差分对与电流镜用虚线框标出*

放大器示例的网表 `amp.cir` 可通过它在 Home 卡片上的 **Open amp.cir** 按钮以同样方式打开。**Hide supplies** 隐藏块与块之间的电源与地连接。

**Xschem 原理图。**`.sch` 文件由 Xschem 渲染，按设计者绘制的样子显示（图 3-9）。滚轮缩放，拖动平移，**Fit** 显示整张图。**Netlist** 打开 Xschem 导出的网表。查看器只读，请在 Xschem 桌面程序中编辑原理图，保存后点击重新渲染按钮。Xschem 是可选依赖，安装脚本不会装它；在 Ubuntu 上可用 `sudo apt-get install xschem` 安装。没有安装时，视图会提示缺少 `xschem`。符号库通过 `chips.json` 中该文件所属芯片的 PDK 查找，原理图所在文件夹里的符号也会读取。图中的原理图用到六个符号，已从 Xschem 库复制到它自己的文件夹中。

![Xschem 原理图](../docs/img/manual/schematic-xschem.png)

*图 3-9　RC 低通滤波器的 Xschem 原理图*

### 3.4 LightningPDS™：参数化版图

LightningPDS™ 用参数化的 gdsfactory 模板生成光子器件的版图。社区版只有一个求解器 **gdsfactory parametric**，使用通用 PDK，设计分两步：设置参数，生成版图。

1. 点击导航栏的 **LightningPDS™**。在 **PIC Spec** 小节中，鼠标指向标题并点击 **+**，从列表中选一个模板，例如 `ring_double`，再给器件取名，例如 `my_ring`。名称以字母开头，由字母、数字和 `_ . -` 组成。
2. 选中器件。**Design Region** 标签页显示模板与参数（图 3-10）。参数离开输入框时保存，参数旁的 **reset** 恢复缺省值。把 `gap` 设为 0.25，`length_x` 设为 5。模板画出的环由两个半圆和两段长度为 `length_x` 的直线耦合段组成：`length_x` 为 0 时是圆环，大于 0 时是跑道形。
3. 点击 **Generate layout**。视图切换到 **Structure** 标签页（图 3-11），用与 Layout 视图相同的查看器显示版图，并给出外形尺寸、端口和生成时间。
4. **Open in Layout** 在 Layout 视图中打开同一个文件，旁边的 `my_ring.json` 是结果摘要。

![Design Region 标签页](../docs/img/manual/pds-design.png)

*图 3-10　**Design Region** 标签页：模板 `ring_double` 与它的参数*

![Structure 标签页](../docs/img/manual/pds-structure.png)

*图 3-11　点击 **Generate layout** 之后的 **Structure** 标签页：跑道形环与两根总线波导*

器件的任务保存在 `pic/devices/<器件名>/task.json`，版图保存在 `pic/devices/<器件名>/result/<器件名>.gds`。列表中器件旁的状态为 `parametric`（尚无版图）、`building`、`done`、`stale`（上次生成之后参数改过）和 `failed` 之一。行上的播放按钮按当前参数生成。

缺省栏为空的参数，例如 `radius`，请保持模板的取值；显示了缺省值的参数是数值。社区版在该视图中没有优化功能，版图就是模板按你设置的参数画出的样子。

**芯片框。**LightningPDS™ 的 **Chip frame** 标签页把 SiEPIC EBeam 库器件和光栅耦合器阵列摆进 EBeam 工艺的芯片框（605 × 410 µm，耦合器间距 127 µm，二者只读显示）。点 **Add device** 填名称、库单元、位置与旋转，按需填耦合器阵列，再点 **Build and check**。它检查器件不越框、不重叠，且耦合器间距正确；有违例时只列出违例，点 **Build anyway** 才写出。结果是 `floorplan/<chip>.json` 与 `.gds`，可用 **Open in Layout** 查看。本功能不做波导布线。器件库取随 Python 依赖安装的 `siepic_ebeam_pdk` 包；要用另一份时设置 `EPDA_SIEPIC_PDK_DIR`。

### 3.5 Simulation

Simulation 视图显示 `out/runs/` 中的运行、波形文件和 SPICE 测试平台。数字部分（序列发生器）与模拟部分（放大器）在这里查看，微环示例的各个环节也在这里列出。

#### 3.5.1 运行页与环节

点击导航栏的 **Simulation**。**Runs** 小节按时间倒序列出各次运行及其运行过的环节。点击一次运行，打开它的运行页（图 3-12）。在界面里新建的运行命名为 `<UTC 时间>-<名称>`，小节标题上的 **+** 可手工新建运行。

![运行页](../docs/img/manual/sim-run.png)

*图 3-12　微环示例的运行页：环节表（每个环节带一行结果）和下方的透射谱图*

环节表列出全部已登记的环节，以及它们的状态和产生的文件类型。

- 已运行的环节显示 **ready**；单环的几个环节还附一行结果，例如 `EBeam rule check: no violations` 或 `Layout verification: 0 errors, 10 components, connected`。点击蓝色的环节名打开它的 `stage.json`。
- 尚未运行的环节显示 **planned** 和 **Run** 按钮。点击后先弹出该环节的参数对话框，点击 **Cancel** 不写入任何内容。
- 缺少输入时，该行显示 **Missing input** 并指出产生它的环节，例如 `siepic_drc` 需要 `example_ring` 的版图。
- 失败的环节标为失败，进程输出在 `out/runs/<运行号>/<环节>/stage.log`。排除原因后在同一次运行中再点击 **Run**。

微环示例是一条链：`example_ring` → `siepic_drc`、`siepic_verify`、`siepic_netlist` → `siepic_sim`，每个环节读取前一环节写在同一次运行中的文件。Home 上的 **Verify and simulate** 按钮运行整条链，这里可以一个一个环节地运行。`siepic_sim` 运行之后，表格下方出现图表（图 3-13）。曲线是四个端口之间的 S 参数（分贝）随波长的变化，谐振表现为直通端的凹陷和下载端的峰。

![透射谱](../docs/img/manual/sim-spectrum.png)

*图 3-13　`siepic_sim` 的透射谱图（已滚动到可见位置）*

#### 3.5.2 数字部分：错开上电序列发生器

序列发生器让 N 个通道的使能按固定的时钟拍数依次打开，避免同一时刻全部切换，并带一路共用的放电控制。通道数是参数（1 到 16，缺省 4）。环节 `sequencer` 一次调用跑完内部的六个步骤，见表 3-1。

*表 3-1　序列发生器环节内部的步骤*

| 步骤 | 内容 | `sequencer/` 下的输出 |
| --- | --- | --- |
| dse | 在候选错开间隔中选出满足约束且上电最短的一个 | `dse/selected.json` |
| config | 确定通道数与间隔，给出上电时序 | `config/config.json` |
| sim | 运行周期精确的 Python 模型，检查协议规则 | `sim/sim.json` |
| rtl | 用 iverilog 运行 Verilog，并与模型逐周期比对 | `rtl/rtl.json`、`rtl/stagger_seq.vcd` |
| export | 写出参数固定的单文件顶层 | `export/core.sv` |
| report | 汇总判定 | `report/report.json` |

Home 上序列发生器的卡片会生成以上全部内容。随后 Simulation 视图的 **Waveforms** 小节列出 `stagger_seq.vcd` 及其运行路径，点击即在 Surfer 中打开。在 Surfer 标签页中按空格键打开命令提示符，输入例如 `variable_add tb_top.en` 后按 Enter 把信号加入显示，输入 `zoom_fit` 使时间轴适应窗口。图 3-14 中可以看到四个通道的使能依次打开，再按相反的顺序关闭。RTL 的框图可通过运行页的 **RTL schematic** 链接，或 Schematic 视图中的 `core.sv` 查看（图 3-7）。

![Surfer 中的波形](../docs/img/manual/sim-waveform.png)

*图 3-14　Surfer 中的 `stagger_seq.vcd`：时钟、运行输入、四位使能 `en`、放电控制 `bleed_rel`、`up_ok` 与 `idle`*

环节以状态 `ok` 结束，且 `report/report.json` 中的 `constraints_met` 为 `true`，即为通过。一个输出目录对应一个通道数。

#### 3.5.3 模拟部分：放大器

环节 `amplifier` 生成单级共源极放大器：一个 NMOS、电阻负载、电阻分压偏置和负载电容。它用 ngspice 内置的 level-1 模型仿真电路，提取直流增益、−3 dB 带宽、单位增益频率和静态功耗，并把增益与带宽同目标对照。检查不达标时判定为 `fail` 并给出各项余量，环节本身仍正常结束，因为仿真已经完成。

在 Home 的 analog 卡片上生成它。结果在 `out/runs/<运行号>/amplifier/` 中：`amp.cir`（网表）、`sim.log`、`ac.dat` 和 `report.json`。

要运行自己的 SPICE 测试平台，把带分析语句的网表放进工作区。下面这份是把放大器网表的控制块换成 `.meas` 语句的版本，存为 `tb/amp_tb.cir`。

```spice
* common-source amplifier testbench
.model nch nmos (level=1 vto=0.5 kp=0.0002 lambda=0.05 gamma=0)
vdd vdd 0 dc 1.8
r1 vdd g 555555.556
r2 g 0 444444.444
vin in 0 dc 0 ac 1
cin in g 1e-05
rd vdd out 10000
m1 out g 0 0 nch w=10u l=1u
cl out 0 1p
.ac dec 50 10 1e12
.meas ac gain_db max vdb(out)
.meas ac f3db when vdb(out)=12.5 fall=1
.end
```

打开 **Testbenches** 小节。每个含分析语句或控制块的 `.cir`、`.sp`、`.spice` 文件都会列出，并显示它所属的芯片和 PDK；不在 `chips.json` 任何芯片之下时显示 `no PDK`（图 3-15）。点击行末的播放按钮，用 ngspice 运行。也可以点击 **Runs** 标题上的 **+**，选择类型 **SPICE testbench** 新建。

![Testbenches 小节](../docs/img/manual/sim-testbenches.png)

*图 3-15　**Testbenches** 小节中的 `amp_tb.cir`*

运行结果在独立标签页中打开（图 3-16）。**Summary** 页列出每条 `.meas` 的结果值与原始值，**Log** 显示 ngspice 日志，**Artifacts** 列出文件。**Open waveform** 在 Surfer 中显示节点电压与支路电流；对 `.ac` 等扫描，横轴是点序号。自带 `.control` 块的测试平台按原样运行。**Model draft** 在测试平台旁的 `models/` 目录写出被测电路的行为模型草稿（Verilog-A 与实数 SystemVerilog），作为需要你复核的起点。

![测试平台的结果](../docs/img/manual/sim-testbench-result.png)

*图 3-16　`amp_tb.cir` 的运行页，含两条测量结果*

#### 3.5.4 数字部分：从 RTL 到 GDS（`pnr`）

`pnr` 环节用开源流程 OpenROAD-flow-scripts（ORFS）把序列发生器的 RTL 做成版图：综合、布局规划（floorplan）、布局、时钟树、布线与收尾，写出 `pnr/6_final.gds` 和同名的 `.lyp` 图层文件。

**运行条件。**x86_64 机器上有 Docker 或 Podman，且启动界面的用户可以使用。社区版不分发 OpenROAD：第一次运行时从上游下载固定版本的 ORFS 镜像（下载约 1.6 GB，占盘约 6.5 GB）。既没有容器运行时、也没有 P&R 服务（见 4.5）时，该环节失败并提示 `P&R is not available in this deployment. Run CE locally with Docker or Podman, or ask the operator to enable the P&R service.`，社区版的其它功能不受影响。

**选择工艺。**`pnr` 取 `chips.json` 里数字芯片的 PDK（由 **Choose Chips and PDK…** 命令写入）：sky130A（标准单元 `sky130_fd_sc_hd`）、gf180mcuD、ihp-sg13g2 或 ICS55。没有 `chips.json`、或其中没有数字芯片时使用 sky130A。前三种的标准单元文件随 ORFS 镜像提供，运行 `pnr` 不需要另行下载；对话框只列出 `PDK_ROOT` 下已有的 PDK。所选工艺 `pnr` 用不了、或多颗数字芯片工艺不一致时，环节报出原因后结束，不会换一种工艺运行。

**运行步骤。**

1. 在某个运行里先跑 `sequencer`（Home 卡片或运行页）。
2. 在运行页点 `pnr` 一行的 **Run**。对话框里是布局规划参数（核心利用率、长宽比、核心边距，或直接给出芯片与核心区域，IO 摆放方式）和时序参数（时钟周期与不确定度、工艺角、关键路径条数、I/O 延迟、时钟端口）。
3. 环节变为 **ready** 后点该行的 **Open in Layout**。版图大于设置项 `lightningflow.layout.largeFileMb`（缺省 200 MB）时会先询问。

`pnr/pnr.json` 记录 PDK、布线器的 DRC 违例数、最差建立时间裕量、面积与功耗，报告在 `pnr/reports/`。这些结果仅供参考：不是代工厂签核（没有签核级 DRC、LVS 与寄生提取），也不改变序列发生器的判定结论。

**时序。**运行页环节表下方的 **Timing** 区显示 `pnr` 的建立与保持结果（WNS、TNS、最差裕量、**met** 或 **not met**）、最高频率、所用参数与工艺角，以及关键路径。点一条路径可逐级查看引脚。**Show in Layout** 打开版图并把该路径作为报告载入：在查看器里打开 **RDB** 页，选类别（例如 `setup_1`），再选中条目，标记才会画出来。标记是单元中心点的小框与连线，不是单元外形。已经 ready 的环节没有 **Run** 按钮：要换参数跑 `pnr`，另开一个运行（回 Home 再点一次 **Generate**）。用设计达不到的时钟周期（例如 0.2 ns）会显示 **not met**。没有做时序分析时，该区写 `No timing result` 和原因。`sequencer` 环节给出的门数与逻辑级数不是时序结果。

### 3.6 Layout

Layout 视图显示版图文件，并运行与之配套的检查。

#### 3.6.1 生成与查看

点击导航栏的 **Layout**。**GDS** 小节列出工作区里的 `.gds`、`.gds.gz` 与 `.oas` 文件，以及各自的文件夹、芯片和 PDK。**Filter layouts** 缩小列表，刷新按钮重新扫描文件夹。单击文件，在 KLayout 网页查看器中打开，每个文件一个标签页。前面各节产生的版图是微环运行中的 `ring.gds` 和 LightningPDS™ 器件的 `my_ring.gds`。图 3-17 是 `ring.gds`。

![版图查看器](../docs/img/manual/layout.png)

*图 3-17　Layout 视图中的 `ring.gds`：圆环、两根总线波导、端口标签，右侧为图层列表*

查看器只读。滚轮缩放，拖动平移，用标尺工具测量距离。**Zoom Fit** 显示整个版图，**Reload** 重新读取文件，**Clear Rulers** 清除标尺。右侧面板有 **Layers**（图层列表，带 **Hide Empty Layers** 开关）和 **Cells**（单元层次）两个标签页。文件在磁盘上改变后，已打开的标签页会重新加载。打开检查报告时，还会出现 **RDB** 标签页，列出检查标记。

图层配色先取版图旁同名的 `.lyp` 文件，再取该文件所属芯片的 PDK。两者都没有时，图层以数字显示，如图中所示。**Library** 小节生成 gdsfactory 通用 PDK 的器件：搜索器件，修改缺省值为普通数值的参数，点击 **Generate**。版图及其 `.lyp` 文件写入 `out/layout/gdsfactory/`，并在查看器中打开。

要以别的数值重新生成这个环，在运行页上用新的环半径 `r_um` 和耦合间隙 `g_um` 再次运行 `example_ring`。EBeam 器件库的紧凑模型只覆盖少数几个（半径，间隙）数据点。换成别的组合时版图仍会生成，但缺省的仿真是在该表中查找这一组合，所得光谱不能当作这个环的响应；环节 `siepic_sim` 的参数 `lut_exact` 会让它拒绝这样的组合。

#### 3.6.2 DRC 与 LVS

设计规则检查（Design Rule Check，DRC）把版图同工艺的规则对照；版图与原理图一致性检查（Layout Versus Schematic，LVS）把版图中提取出的器件与连接同网表对照。两者都需要带规则文件的 PDK，所以只适用于 `chips.json` 中归入 sky130A、gf180mcuD 或 ihp-sg13g2 的版图，且 PDK 已按 4.4 节取回。版图属于这样的芯片时，**GDS** 列表里该行显示这两个按钮。光子示例中的环有自己的规则检查环节 `siepic_drc`，结果显示在运行页上（图 3-12）。

下面的例子各用一个 PDK 的标准单元。它需要 `PDK_ROOT` 指向已取回 sky130A 和 ihp-sg13g2 的目录（界面启动时就要带上这个变量），并在该目录里放一个 `versions.txt`，内容为一行 `klayout <版本>`，写你接受的最低 KLayout 版本，例如 `klayout 0.28.16`，因为 LVS 的 PDK 脚本从这里读取所需版本。把下面的内容存为工作区里的 `chips.json`。

```json
{
  "schema": 1,
  "chips": [
    {"name": "afe", "kind": "analog", "pdk": "ihp-sg13g2", "paths": ["analog/afe/**"]},
    {"name": "eic", "kind": "digital", "pdk": "sky130A", "paths": ["eic/**"]}
  ]
}
```

规则检查要求版图只有一个顶层单元，而单元库里有很多个，所以先用虚拟环境的 Python 切出一个单元。命令在工作区中执行，`PY` 为虚拟环境的 Python，`PDK_ROOT` 为 PDK 目录：

```bash
PY=/abs/path/to/repo/.venv/bin/python
mkdir -p eic analog/afe
cat > cut.py <<'EOF'
import sys, klayout.db as db
src, top, out = sys.argv[1:4]
ly = db.Layout(); ly.read(src)
for c in list(ly.top_cells()):
    if c.name != top:
        c.prune_cell()
ly.write(out)
EOF
$PY cut.py $PDK_ROOT/sky130A/libs.ref/sky130_fd_sc_hd/gds/sky130_fd_sc_hd.gds sky130_fd_sc_hd__inv_1 eic/inv.gds
T=$PDK_ROOT/ihp-sg13g2/libs.tech/klayout/tech/lvs/testing/testcases/sg13g2_cells/sg13g2_inv_1
$PY cut.py $T/layout/sg13g2_inv_1.gds sg13g2_inv_1 analog/afe/inv.gds
cp $T/netlist/sg13g2_inv_1.cdl analog/afe/
```

点击 **GDS** 小节的刷新按钮，两个版图连同它们的芯片与 PDK 一起列出。鼠标指向某一行，行末出现两个图标按钮（图 3-18）：**Run DRC (&lt;pdk&gt;)** 和 **Run LVS against a schematic (&lt;pdk&gt;)**。

![DRC 与 LVS 按钮](../docs/img/manual/layout-drc-buttons.png)

*图 3-18　**GDS** 列表中一行末尾的两个检查按钮*

**DRC。**对 sky130A 的版图点击 **Run DRC**。通知会报告版图无违规，或违规数与规则数（图 3-19）。版图随报告一起打开，在 **RDB** 标签页点击某条规则可列出它的违规并显示标记。该行随后显示 ✓ DRC 或违规数，鼠标指向它可看到每条规则的计数。报告与日志保存在版图旁，文件名为 `<名称>.drc.lyrdb` 和 `<名称>.drc.log`。

![DRC 结果](../docs/img/manual/layout-drc.png)

*图 3-19　sky130A 反相器的 DRC：通知 **DRC of inv.gds: clean.**、带 ✓ DRC 的行和 PDK 的图层列表*

**LVS。**对 ihp-sg13g2 的版图点击 **Run LVS**。对话框（图 3-20）要求选择 **Schematic**，即 SPICE 或 CDL 网表（`.spice`、`.sp`、`.cir`、`.cdl`），缺省取上次使用的，或同目录同名的文件；还要选择 **Top cell**。网表中必须有与顶层单元同名的子电路。选择 `analog/afe/sg13g2_inv_1.cdl` 与顶层单元 `sg13g2_inv_1`，点击 **Run LVS**。

![LVS 对话框](../docs/img/manual/layout-lvs-dialog.png)

*图 3-20　**Run LVS** 对话框*

通知报告匹配或不匹配项的数量（图 3-21），版图带 LVS 标记打开，该行显示 ✓ LVS 或不匹配数。点击数字展开列表：每一项给出网络、器件、引脚或子电路的名称及原因，例如 *only in the schematic*、*only in the layout*、*connected differently*，或带两个取值的参数差异；点击某项，版图在查看器中定位到它的标记处。提取出的网表、日志与标记文件保存在版图旁的 `<名称>.lvs/` 中。

![LVS 结果](../docs/img/manual/layout-lvs.png)

*图 3-21　ihp-sg13g2 反相器的 LVS：**layout matches the schematic***

ihp-sg13g2 的 DRC 与 LVS 调用的是 PDK 自带的脚本，界面所用的 KLayout 版本要被这些脚本接受，见第 5 章。

#### 3.6.3 布局规划预览

版图视图的 **Floorplan** 区可以在完整运行前预览芯片尺寸。选一个已有序列发生器 RTL 的运行，点 **Run floorplan**：弹出 `pnr` 的参数表单，只跑到布局规划一步。该区显示芯片与核心尺寸、行数、IO 引脚、ORFS 报告的利用率（整数百分比，目标 40 可能显示 42）和示意图。**Continue to place → GDS** 从这个布局规划接着跑完整的 `pnr`。重新做布局规划之后（例如利用率由 40 改为 30，芯片变大），之前的布局布线结果会标为 **out of date**。预览需要本机的容器运行时，经 4.5 节的 P&R 服务无法使用。

### 3.7 微环示例的完整链路

微环示例把设计从参数一直做到光谱仿真，本节顺着它的路径走一遍界面与命令行，每一步都用到上一步写出的文件。

1. **生成版图。**Home，**Optical · microring resonator**，**Generate**。环节 `example_ring` 写出 `example_ring/ring.gds`，Layout 打开它（图 3-17）。
2. **规则检查。**`siepic_drc` 用 EBeam 规则子集的 KLayout 规则文件检查 `ring.gds`，写出 `siepic_drc/drc.json`，含每条规则的违规数。
3. **验证。**`siepic_verify` 检查版图的连通性（缺失的连接、波导不匹配）并识别器件，写出 `siepic_verify/verify.json`。
4. **网表。**`siepic_netlist` 提取光学网表 `siepic_netlist/netlist.spi` 与摘要 `netlist.json`，摘要统计器件、网络和波导长度，并标出工艺库之外的器件。在 Explorer 中打开 `netlist.spi`（图 2-2）。
5. **光谱。**`siepic_sim` 在 1499 nm 到 1601 nm 之间仿真该网表，写出 `siepic_sim/sparams.json`，运行页把它画出来（图 3-13）。

Home 的 **Verify and simulate** 一次运行第 2 到第 5 步。在命令行，同一条链是一个脚本，见 4.1 节。通过的标准是：规则检查无违规，验证无错误且电路连通，网表中没有工艺库之外的器件，仿真给出四个端口，直通端有凹陷、下载端在同一波长处有峰。该示例改编自开源的 SiEPIC 示例，使用其开放的工艺库。

## 4 命令行与 MCP

界面做的一切都经过“环节”，环节就是文件加命令，所以示例不用浏览器也能运行。本章的命令在仓库根目录执行，使用 README 3.1 节的虚拟环境，脚本的进度信息以中文打印。

### 4.1 三个示例

下面三条命令分别运行三个示例。第一条把序列发生器的六个步骤写入给定目录，第二条跑完整的单环链（版图、DRC、验证、网表、仿真），第三条运行放大器仿真。

```bash
.venv/bin/python core/examples/sequencer/run.py --channels 4 --out /tmp/seq-run
.venv/bin/python core/test/common/ce_ring_smoke.py
.venv/bin/python core/examples/amplifier/run.py --out /tmp/amp-run --target-gain-db 14 --target-bw-mhz 10
```

成功时退出码均为 0。序列发生器打印约束判定 `约束判定：True`，并把 `/tmp/seq-run/report/report.json` 中的 `constraints_met` 置为 `true`。单环脚本每项检查打印一行 `PASS`，最后打印全部通过的一行；缺少依赖时以退出码 2 退出并指出缺什么。放大器打印各项指标和 `verdict: pass`，把 `amp.cir`、`sim.log`、`ac.dat` 和 `report.json` 写入输出目录；目标不达标时退出码仍为 0，因为仿真已经完成，请查看判定。两个示例自带的单元测试这样运行：

```bash
.venv/bin/python core/examples/sequencer/test_sequencer.py
.venv/bin/python core/examples/amplifier/test_amplifier.py
```

每个示例的环节与文件见 `core/examples/` 下该示例目录的 `README.md`。

### 4.2 命令行智能体

`core/scripts/agent/lightning_agent.py` 是聊天功能的命令行版本，只用 Python 标准库。你需要自备兼容 OpenAI 的服务地址、密钥和模型名，通过三个环境变量传入：

```bash
export LIGHTNINGPHI_API_BASE=https://<host>/v1      # 提供 POST <base>/chat/completions 的地址
export LIGHTNINGPHI_API_KEY=<your key>              # 本地不校验密钥的服务也要给一个非空值
export LIGHTNINGPHI_MODEL=<model name>
.venv/bin/python core/scripts/agent/lightning_agent.py                           # 交互模式，空行或 /exit 退出
.venv/bin/python core/scripts/agent/lightning_agent.py --once "<task>" --yes     # 单次任务，最终回答输出到 stdout
```

没有这三个变量时，命令打印 `Not configured` 并以退出码 2 退出，不会自行作答。选项见表 4-1。

*表 4-1　`lightning_agent.py` 的选项*

| 选项 | 含义 |
| --- | --- |
| `--once TASK` | 非交互。回答输出到 stdout，进度与日志路径输出到 stderr |
| `--yes` | 批准每一次环节运行与文件写入。不加时智能体在终端询问；`--once` 且没有终端时，所有运行都被拒绝 |
| `--workspace DIR` | 工作区绝对路径，缺省依次取 `$LIGHTNINGPHI_WORKSPACE`、`./lightningphi-workspace`。运行写入 `<workspace>/runs/<run_id>/` |
| `--max-turns N` | 每条用户消息的模型调用次数上限，缺省 30 |
| `--request-timeout S`、`--timeout S` | 单次模型调用的秒数（缺省 180）与每条用户消息的总秒数（缺省 1800） |
| `--log FILE` | 会话日志，缺省 `<workspace>/agent/<session>.jsonl` |

退出码：0 为得到最终回答，2 为未配置，3 为超时，4 为轮数超限，5 为服务地址或网络错误，130 为被中断。模型把已登记的环节当作工具使用，没有 shell 工具：只会启动注册表里的环节命令。文件只在工作区内读写。会话日志是逐行 JSON，不含密钥。请选用上下文不少于 16k 词元、函数调用可靠的模型。

序列发生器的一个任务示例：

```bash
.venv/bin/python core/scripts/agent/lightning_agent.py --yes --once \
  "I need a 4-channel stagger sequencer. The enables of adjacent channels must be at least 3 ticks apart. Generate the RTL and verify it."
```

判断结果时不要看最终文字，要看报告：`<workspace>/runs/<run_id>/sequencer/report/report.json` 中的 `constraints_met` 必须为 `true`。其他任务的检查方法见 `core/scripts/agent/README.md`。

### 4.3 MCP 服务器

`core/scripts/common/stage_mcp_server.py` 是走标准输入输出的 MCP 服务器，把已登记的环节暴露为工具，任何 MCP 客户端都能列出并运行它们。它没有界面，也不打开网络端口。只有一项依赖，即官方 `mcp` SDK（README 3.1 节的虚拟环境里已包含）：

```bash
.venv/bin/python -m pip install -r core/scripts/common/stage-mcp-requirements.txt
.venv/bin/python core/scripts/common/stage_mcp_server.py --help
```

工具见表 4-2。运行类工具按注册表生成，社区版里是 `run_example_ring`、`run_siepic_drc`、`run_siepic_verify`、`run_siepic_netlist`、`run_siepic_sim`、`run_pds_build`、`run_sequencer` 和 `run_amplifier`。

*表 4-2　MCP 服务器的工具*

| 工具 | 作用 |
| --- | --- |
| `list_stages` | 列出环节及其输入输出，并说明本机能否运行 |
| `describe_stage` | 某个环节的输入、输出、参数的 JSON Schema 和依赖检查 |
| `run_<环节>` | 运行环节。参数遵循该环节的 schema，另有可选的 `run_id` 与 `background` |
| `write_run_input` | 把输入文件（如版图）写入某次运行目录 |
| `list_runs`、`get_run_status` | 列出运行，以及某次运行中各环节的状态 |
| `list_run_artifacts`、`read_run_artifact` | 列出、读取一次运行的文件 |

**接入客户端。**Claude Desktop 一类的客户端使用 `mcpServers` 条目，其他客户端写法相同。请写本机的绝对路径，并用虚拟环境里的 Python，那里有 `mcp` 和光学环节所需的包：

```json
{"mcpServers": {"lightningphi-stages": {
  "command": "/abs/path/to/repo/.venv/bin/python",
  "args": ["/abs/path/to/repo/core/scripts/common/stage_mcp_server.py", "--workspace", "/abs/path/to/workspace"],
  "env": {"PATH": "/abs/path/to/repo/.venv/bin:/usr/bin:/bin"}}}}
```

Claude Code 命令行的等价写法是 `claude mcp add lightningphi-stages -- /abs/path/to/repo/.venv/bin/python /abs/path/to/repo/core/scripts/common/stage_mcp_server.py --workspace /abs/path/to/workspace`。

光学环节要求 `PATH` 中有 `klayout`，放大器要求 `ngspice`，序列发生器要求 `iverilog`。各环节写入 `<workspace>/runs/<run_id>/<环节>/`。

**不用客户端。**用 SDK 写一小段脚本就能做同样的调用。下面这段运行序列发生器并读取报告，再生成微环版图并运行它的规则检查：

```python
import anyio, json, sys
from mcp import Client
from mcp.client.stdio import StdioServerParameters

async def main():
    server = StdioServerParameters(command=sys.executable, args=["scripts/common/stage_mcp_server.py", "--workspace", "/tmp/lphi-ws"], cwd="core")
    async with Client(server) as c:
        print([t.name for t in (await c.list_tools()).tools])
        r = await c.call_tool("run_sequencer", {"run_id": "demo", "channels": 4, "stagger_ticks": 4})
        print(r.structured_content["ok"])
        r = await c.call_tool("read_run_artifact", {"run_id": "demo", "path": "sequencer/report/report.json"})
        print(json.dumps(r.structured_content)[:200])
        await c.call_tool("run_example_ring", {"run_id": "demo", "r_um": 10, "g_um": 0.2})
        r = await c.call_tool("run_siepic_drc", {"run_id": "demo", "gds": "example_ring/ring.gds"})
        print(r.structured_content["ok"])

anyio.run(main)
```

调用失败时返回带稳定错误码的错误，例如 `missing_dependency`（会指出缺的工具）、`missing_input`、`invalid_params` 和 `stage_failed`。服务器只在运行目录内读写文件，拒绝含 `..` 的路径、绝对路径和符号链接，读取上限 1 MiB、写入上限 5 MiB，也不提供执行任意命令的工具。细节见 `core/docs/mcp-server.md`。

### 4.4 取回开源 PDK

`core/scripts/common/pdk_open.py` 从上游取回表 1-1 中的开源 PDK 并校验。它只用 Python 标准库；取 sky130A 与 gf180mcuD 还需要 `ciel` 包（在虚拟环境里 `pip install ciel==3.3.0`，并让该环境在 `PATH` 上），取 ihp-sg13g2 需要 `git`，并且都要能访问 GitHub。

```bash
export PDK_ROOT=$HOME/pdks
PATH=$PWD/.venv/bin:$PATH python3 core/scripts/common/pdk_open.py list   --root $PDK_ROOT
PATH=$PWD/.venv/bin:$PATH python3 core/scripts/common/pdk_open.py fetch  sky130A ihp-sg13g2 --root $PDK_ROOT
PATH=$PWD/.venv/bin:$PATH python3 core/scripts/common/pdk_open.py verify --root $PDK_ROOT
```

每个 PDK 落在 `<root>/<id>`。`fetch` 不覆盖已有目录（要重新取回加 `--force`），取回后立即校验。`verify` 把目录与记录的摘要比对，`list` 显示已安装的 PDK。提示信息以中文打印；退出码 0 为成功，1 为摘要不一致，2 为用法错误或目录缺失，3 为数据没取到。失败一律明确报告，不会输出“假通过”。许可证由上游项目各自规定，`core/docs/pdk/open-pdk.md` 列出了来源、固定版本和许可证。

### 4.5 没有容器运行时的部署：P&R 服务

社区版自身运行在受限容器里时，不要把 Docker 套接字交给它。用 ORFS 镜像另起一个容器，与社区版只共享一个卷：

```yaml
services:
  pnr:
    image: openroad/orfs@sha256:5de937a24d8d27915aaa50286716fd249ef0b867c69ccac1966fd698b2e4ced6
    entrypoint: ["python3", "/opt/epda/scripts/Netlist/pnr_runner.py", "--jobs", "/jobs"]
    user: "10002:10002"
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    network_mode: none
    read_only: true
    tmpfs: ["/tmp:rw,size=1g"]
    cpus: 4
    mem_limit: 8g
    environment:
      PYTHONDONTWRITEBYTECODE: "1"
    volumes:
      - pnr-jobs:/jobs
      - ./core/scripts/Netlist:/opt/epda/scripts/Netlist:ro
volumes:
  pnr-jobs: {}
```

社区版容器也挂载卷 `pnr-jobs`，并把环境变量 `PNR_JOBS_DIR` 设为其挂载点。社区版容器不需要任何额外权限。两个容器都要能读 `core/scripts/Netlist`。在 `core` 目录执行 `python3 scripts/Netlist/pnr.py backend`，找到服务时打印 `sidecar`。作业一次跑一个；共用同一个社区版容器的人都能读到卷上的作业文件。布局规划预览与 ICS55 需要本机容器运行时，经服务会被拒绝。

有容器运行时的机器上也可以在命令行运行：在 `core` 目录执行 `python3 scripts/Netlist/pnr.py --run <运行目录>`，加 `--pdk` 可覆盖 `chips.json`。

### 4.6 执行后端：远程集群或远程主机

`pnr` 这类耗时的环节可以放到另一台机器上跑，不必占用运行社区版的这台。执行后端只做一件事：在钉了 digest 的容器镜像里起一条命令，把输入传上去、把结果取回来。它是可选的：没有配置时一切照旧，环节在本机跑（见 3.5.4 和 4.5）。它与多用户网关、沙箱不是一回事，社区版不含后两者。

**配置目标。** 管理员在 `execution-backends.json` 里描述目标。社区版依次读 `$EPDA_EXEC_BACKENDS`、`/etc/epda/execution-backends.json`、`~/.config/epda/execution-backends.json`。可以从 `core/scripts/common/slurm/execution-backends.example.json` 改起。用户只按 `id` 选目标，不输入主机名或路径。缺字段、未知字段、不存在的 id 一律拒绝（退出码 2）。

<!-- technical:begin -->
| 字段 | 含义 |
| --- | --- |
| `id`、`display_name` | 目标的名字；界面显示的是显示名 |
| `host`、`ssh_user`、`credential_ref`、`port` | 登录方式；`credential_ref` 是用 `python3 scripts/common/credentials.py put` 存入的密钥名 |
| `partition`、`workdir` | Slurm 分区，以及节点上的工作目录（绝对路径，`ssh_user` 可写） |
| `limits` | `cpus`、`mem`（如 `16G`）、`max_time`（如 `04:00:00`），可选 `min_free_gb`；申请量超过上限会被拒绝，不会被悄悄截断 |
| `scheduler` | `slurm`（缺省）：在登录节点用 `sbatch` 提交。`ssh`：没有调度器的机器，直接起容器并阻塞到结束 |
| `runtime` | 节点上的容器运行时：`docker`（缺省）或 `podman`；不支持 apptainer |
| `shared_fs` | `workdir` 在本机也是同一个目录（如 NFS）时设为 `true`：输入和结果直接复制，不用 `rsync` |
| `local_login` | 本机就是 Slurm 登录节点时设为 `true`，或把 `host` 写成 `localhost`：命令在本机执行，不经 `ssh`，并默认 `shared_fs`。`ssh_user` 与 `credential_ref` 格式上必填，但不会用到 |
<!-- technical:end -->

**安装与预检。** 在 `core` 目录，用目标要用的镜像引用：

```bash
python3 scripts/common/slurm/epda-remote deploy cluster --image pnr=<名字>@sha256:<digest>
python3 scripts/common/slurm/epda-remote check cluster --image pnr=<名字>@sha256:<digest>
python3 scripts/common/exec_backend.py select cluster
```

`deploy` 在节点上建目录、装几个服务端脚本并拉取镜像（`epda-remote list` 列出目标，不含主机和路径）。`check` 检查：节点可达；分区允许 `max_time`；容器运行时可用；镜像在位；磁盘有空闲；有 `rsync`（`shared_fs` 除外）；已装的服务端脚本就是本目录这一版；并真的起一个容器，确认它以非 root 运行、根文件系统只读。只有预检通过的目标才能被选择；配置改过或预检超过 7 天要重做。镜像里要有 `/bin/sh`。

**运行。** 选定目标后，本机没有容器运行时的话 `pnr` 会走它；本机有 `docker` 或 `podman` 时，设置 `PNR_BACKEND=cluster` 才会把环节送到所选目标（`python3 scripts/Netlist/pnr.py backend` 会显示它选的后端）。手动跑任意命令：`epda-remote run cluster --image <名字>@sha256:<digest> --cpus 4 --mem 8G --time 01:00:00 [--in 目录] [--out 目录] -- <命令>`。容器没有网络、根文件系统只读、没有额外权限，以普通用户运行。输入只读挂在 `/work/in`；工作目录和结果在 `/work/out`。

**取消。** 客户端被停止（`SIGTERM`、`SIGHUP` 或会话结束）时，节点上排队或运行中的作业会被取消；`scheduler: ssh` 则删除容器。

**`epda-remote` 的退出码。** 0 成功；1 预检、部署或作业编排失败；2 用法或配置错误，含申请量超过上限；99 目标不可达（不会改在本机跑）；124 作业超过时限；125 节点上没有镜像且拉取失败；126 容器加固参数生成失败。其余情况原样返回命令自己的退出码。

**限制。** 节点要能访问镜像仓库，或已经有这个镜像。`scheduler: ssh` 没有排队。用 `shared_fs` 时 `workdir` 在两边必须是同一个目录。不含：apptainer、混用不同 CPU 架构、计费、作业队列页面、在多个目标间自动选择，以及商业版的各工具专用桥。

## 5 故障排查

**`pnr` 提示 P&R 不可用。**用能执行 `docker` 或 `podman` 的用户启动界面，按 4.5 节部署服务，或按 4.6 节选一个执行后端。

**`pnr` 提示某颗芯片的工艺没有可用流程。**`chips.json` 里数字芯片的 PDK 是 `pnr` 用不了的，用 **Choose Chips and PDK…** 改选。

本章列出最可能遇到的提示，以及对应的处理办法。

**缺少工具。**Home 的卡片、运行页上的环节或命令行示例提示 `Cannot run stage <环节> on this machine: missing <工具> (executable not found on PATH)`，或者命令打印出缺失项并以非零退出码结束。光学环节需要 `klayout` 和 `ci/requirements/core.lock` 中的 Python 包，序列发生器需要 `iverilog`，放大器需要 `ngspice`。重新运行 `bash ci/install-core-deps.sh .venv`，或安装提示中的软件包，再点击 **Generate**。已安装但不在界面进程 `PATH` 上的工具同样算缺失，请在该工具可用的 shell 里启动界面。

**界面启动失败或端口被占用。**启动命令报 `listen EADDRINUSE: address already in use 127.0.0.1:3000`，说明端口已被别的进程占用。用 `PORT=3001` 换一个端口。界面只监听 `127.0.0.1`，从别的机器访问请用隧道，例如 `ssh -L 3000:127.0.0.1:3000 <host>`。

**没有安装 Surfer。**波形标签页提示 `Surfer is not installed. Run npm run plugins.`。在 `ide/` 下运行 `npm run plugins`，然后重启界面。

**版图查看器（kweb）打不开。**Layout 与 LightningPDS™ 视图内嵌 KLayout 网页查看器，它运行在 `ide/vendor` 下的 Python 环境里。出现 `kweb exited with code …` 或 `gdsfactory venv not found`，说明 `npm run plugins` 没有完成，或环境被删除。重新运行 `npm run plugins`。一次会话中的第一个版图要几秒钟才打开。

**Schematic 视图提示缺少 xschem。**Xschem 是可选依赖。安装它（`sudo apt-get install xschem`），或者改看网表。找不到的符号显示为 `---MISSING SYMBOL---` 方框；把 `.sym` 文件放在原理图旁边，或把文件归入 PDK 自带 Xschem 符号的芯片。

**没有模型。**聊天输入框显示 **AI features are disabled**，或回复为 `Couldn't find a ready language model`。添加服务地址并选择默认模型，见 3.2.1。回复报 `fetch failed` 表示模型服务没有及时应答，再发一次消息即可。

**看不到 Run DRC 或 Run LVS 按钮。**版图必须属于 `chips.json` 中的某颗芯片，且该芯片的 PDK 带规则文件（sky130A、gf180mcuD、ihp-sg13g2），PDK 还要装在 `PDK_ROOT` 之下。PDK 没有安装时，按钮会提示 `No KLayout DRC deck for PDK <pdk> under the PDK root`。

**库文件上的 DRC 失败。**规则检查要求版图只有一个顶层单元，否则报 `The layout has multiple top cells`。按 3.6.2 节的做法切出一个单元。

**ihp-sg13g2 的 DRC 报 `undefined local variable or method absolute`。**规则文件需要比 Ubuntu 24.04 软件包中的 0.28 更新的 KLayout。请从 klayout.de 安装较新的版本，并把它放在界面进程 `PATH` 的最前面。同一 PDK 的 LVS 可以使用 0.28 的软件包。

**LVS 报 `Could not read klayout version … versions.txt`。**ihp-sg13g2 的 LVS 脚本读取 `<PDK_ROOT>/versions.txt`。创建该文件，写一行如 `klayout 0.28.16`。

**sky130A 的 LVS 报 `No module named 'docopt'`。**在虚拟环境中安装：`.venv/bin/python -m pip install docopt`。

**`pdk_open.py` 提示 `缺少 ciel`。**命令在 `PATH` 中查找 `ciel`。用 `pip install ciel==3.3.0` 安装，并像 4.4 节那样让虚拟环境的 `bin` 目录在 `PATH` 上再运行。

**内存与磁盘。**界面、各环节进程、版图查看器和 Surfer 都运行在同一台机器上。环节被杀死或机器开始换页时，请关掉其他程序，并在运行页上一次只运行一个环节。每个开放 PDK 约占 1 GB；`pdk_open.py` 把 sky130A 与 gf180mcuD 的下载缓存放在 `<root>/ciel` 下，取回之后可以删除。运行目录随每次运行增长，不需要的可从 `out/runs/` 删除。

## 附录 A 目录与产物

本附录说明每次运行写出的目录，以及社区版登记的环节。

### A.1 运行目录

每次环节运行都属于某次运行，运行就是界面中的 `out/runs/<运行号>/` 目录（命令行智能体与 MCP 服务器中是 `<workspace>/runs/<运行号>/`）。目录里每个环节一个文件夹，外加两份运行记录：

```text
out/runs/20261226-101320-example-ring/
  run.json             运行记录
  events.jsonl         每个事件一行 JSON
  example_ring/        ring.gds、stage.json、stage.log
  siepic_drc/          drc.json、stage.json、stage.log
  siepic_verify/       verify.json、stage.json、stage.log
  siepic_netlist/      netlist.spi、netlist.json、stage.json、stage.log
  siepic_sim/          sparams.json、stage.json、stage.log
```

`stage.json` 记录环节的状态、起止时间、参数和文件清单，下一个环节从这里读取输入，所以可以单独重跑某个环节。`stage.log` 是进程的输出。SPICE 测试平台的运行会多出一个形如 `out/runs/<UTC 时间>-spice-amp-tb/` 的目录，含 ngspice 日志、转换后的波形和测量结果。

*表 A-1　各环节的文件*

| 环节目录 | 文件 |
| --- | --- |
| `sequencer/` | `dse/`、`config/`、`sim/`、`rtl/`（`rtl.json`、`stagger_seq.vcd`）、`export/`（`core.sv`、`cfg.json`）、`report/report.json`，各目录含自己的 `stage.json` |
| `amplifier/` | `amp.cir`、`sim.log`、`ac.dat`、`report.json` |
| `example_ring/` | `ring.gds` |
| `siepic_drc/` | `drc.json`，含每条规则的违规数 |
| `siepic_verify/` | `verify.json`，含错误数、器件数与连通性 |
| `siepic_netlist/` | `netlist.spi`、`netlist.json` |
| `siepic_sim/` | `sparams.json`，即 S 参数随波长的变化 |
| `pds_build/` | 参数化版图及其描述，取决于交给环节的任务 |

环节状态为 `ok` 即通过。环节失败时，`stage.json` 里写明文件与原因。界面不会手工改写这些文件，你也不要改。

### A.2 已登记的环节

*表 A-2　社区版登记的环节*

| 环节 | 内容 | 依赖 |
| --- | --- | --- |
| `example_ring` | 按环半径与耦合间隙生成单个 add-drop 微环谐振器的版图 `ring.gds` | `klayout`、锁文件中的 Python 包 |
| `siepic_drc` | 用 EBeam 规则子集检查版图 | `example_ring` 或你提供的版图 |
| `siepic_verify` | 连通性验证与器件识别 | 同一份版图 |
| `siepic_netlist` | 提取光学网表 | 同一份版图 |
| `siepic_sim` | 对网表做光谱仿真 | `siepic_netlist` |
| `pds_build` | 由 gdsfactory 模板生成参数化版图 | `gdsfactory` |
| `sequencer` | 错开序列发生器：约束、周期模型、RTL、比对、导出、报告 | `iverilog` |
| `amplifier` | 单级放大器的网表、ngspice 运行、指标与判定 | `ngspice` |

环节清单读自 `core/scripts/common/flow-stages.json`。不在该文件中的环节不会出现在界面、命令行智能体和 MCP 服务器里。

### A.3 环境变量

*表 A-3　本手册用到的环境变量*

| 变量 | 使用方 | 含义 |
| --- | --- | --- |
| `LF_WORKSPACE` | 界面启动命令 | 界面打开的工作区文件夹 |
| `EPDA_SIEPIC_PYTHON` | 界面、MCP 服务器 | 运行光学环节的 Python（虚拟环境） |
| `PORT`、`HOST` | 界面启动命令 | 端口（缺省 3000）与地址（缺省 127.0.0.1） |
| `PDK_ROOT` | 界面、`pdk_open.py` | 存放 PDK 的目录 |
| `PNR_JOBS_DIR` | `pnr` | 与 P&R 服务共享的卷（4.5 节） |
| `PNR_BACKEND` | `pnr` | 指定 `cluster`（远程集群；`slurm` 作为兼容别名仍可用）、`local-container`、`sidecar` 或 `none`；缺省自动探测 |
| `LIGHTNINGPHI_API_BASE`、`LIGHTNINGPHI_API_KEY`、`LIGHTNINGPHI_MODEL` | 命令行智能体 | 服务地址、密钥、模型名 |
| `LIGHTNINGPHI_WORKSPACE` | 命令行智能体 | 缺省工作区 |
| `ACCEL_WORKSPACE` | MCP 服务器 | 未给 `--workspace` 时的缺省工作区 |

报告安全漏洞见 [SECURITY.zh-CN.md](../SECURITY.zh-CN.md)。代码结构与贡献方式见 [CONTRIBUTING.zh-CN.md](../CONTRIBUTING.zh-CN.md)。
