# 把 synth.py 的映射网表整理成 ORFS 能直接当 SYNTH_NETLIST_FILES 吃的样子。
# 与 ORFS synth 收尾同一套（hilomap / splitnets / insbuf），外加 lpflow 单元替换。
# 环境变量：ACCEL_LIB（liberty）、ACCEL_NETLIST_IN、ACCEL_NETLIST_OUT、ACCEL_TOP、
#           ACCEL_PREP_STAT（stat 输出）、ACCEL_LPFLOW_MAP（techmap，仅 sky130hd 有；没设就跳过）、
#           ACCEL_TIEHI_CELL / _PORT、ACCEL_TIELO_CELL / _PORT、ACCEL_BUF_CELL / _IN / _OUT
#           （pdk.py orfs-prepenv 按 PDK 描述写进 --env-file）。yosys 0.68：yosys -c prep.tcl
yosys -import
set lib  $::env(ACCEL_LIB)
set top  $::env(ACCEL_TOP)

read_liberty -overwrite -setattr liberty_cell -lib $lib
read_verilog -sv $::env(ACCEL_NETLIST_IN)
hierarchy -check -top $top

if {[info exists ::env(ACCEL_LPFLOW_MAP)] && $::env(ACCEL_LPFLOW_MAP) ne ""} {
  techmap -map $::env(ACCEL_LPFLOW_MAP)
}
# 常量输出 / 悬空常量：与 ORFS synth 同一组 tie 单元（平台 config.mk 的 TIEHI/TIELO_CELL_AND_PORT）。
hilomap -singleton -hicell $::env(ACCEL_TIEHI_CELL) $::env(ACCEL_TIEHI_PORT) \
  -locell $::env(ACCEL_TIELO_CELL) $::env(ACCEL_TIELO_PORT)
opt_clean -purge
# 拆掉复合 assign（assign {..} = {..}），再把剩下的端口别名 assign 换成缓冲器（与 ORFS 同：MIN_BUF_CELL_AND_PORTS）。
splitnets
opt_clean -purge
insbuf -buf $::env(ACCEL_BUF_CELL) $::env(ACCEL_BUF_IN) $::env(ACCEL_BUF_OUT)

tee -o $::env(ACCEL_PREP_STAT) stat -liberty $lib
write_verilog -noexpr -nohex -nodec -noattr $::env(ACCEL_NETLIST_OUT)
