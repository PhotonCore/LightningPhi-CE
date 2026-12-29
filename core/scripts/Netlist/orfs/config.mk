# cnn_net_core 的 ORFS 设计配置：纯逻辑，不做综合——吃 synth.py 的映射网表（经 prep.tcl 整理后的
# /work/prepped.v），IFB / WB / OFB 存储器端口都按普通 I/O 处理，不放宏。
# 路径是容器内的：算力机作业目录挂在 /work（见 slurm/accel-orfs-run.sh）。
# 可由环境变量覆盖（?=）：DESIGN_NAME（冒烟测试用小设计）、CORE_UTILIZATION、PLACE_DENSITY_LB_ADDON、NUM_CORES，
# 以及 PLATFORM（缺省 sky130hd；ICS55 由 accel-orfs-run.sh 传 ics55-rvt 等并把 PLATFORM_HOME 指到作业目录
# 里 pdk.py orfs-platform 生成的平台，）。
export DESIGN_NAME ?= cnn_net_core
export PLATFORM    ?= sky130hd

export SYNTH_NETLIST_FILES = /work/prepped.v
export SDC_FILE            = /work/constraints.sdc

# 65%：#130 里 50% 在整网核布局后 WNS 多掉 0.6 ns，布局后那一档（place 环节）也用 65。
export CORE_UTILIZATION ?= 65
# 全局布局密度 = 利用率 + 这一项。0.10 与布局后那一档（place 环节的 -density = util/100 + 0.1）对齐，
# 方便并列比较；ORFS 的默认附加量是 0.20，更挤、修复加缓冲后更容易超 100% 利用率。
export PLACE_DENSITY_LB_ADDON ?= 0.10
