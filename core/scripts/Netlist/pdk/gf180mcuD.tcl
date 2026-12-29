# gf180mcuD 的 OpenROAD 平台（只有 pnr 环节的 ORFS 整流程用，综合 / STA 流程不用它；约定同 sky130hd.tcl）。
# 路径取 ORFS 镜像里的 flow/platforms/gf180（9t / 5LM_1TM，缺省选择见 gf180mcuD.json 的 orfs.track_choice）。
source [file join [file dirname [info script]] common.tcl]
set pdk_plat /OpenROAD-flow-scripts/flow/platforms/gf180

proc pdk_read_lef {} {
  global pdk_plat
  read_lef [pdk_env TECH_LEF "$pdk_plat/lef/gf180mcu_5LM_1TM_9K_9t_tech.lef"]
  read_lef [pdk_env SC_LEF   "$pdk_plat/lef/gf180mcu_5LM_1TM_9K_9t_sc.lef"]
}

proc pdk_dont_use {} {}

proc pdk_wire_rc {} {
  set_wire_rc -signal -layer [pdk_env PDK_SIGNAL_LAYER Metal2]
  set_wire_rc -clock  -layer [pdk_env PDK_CLOCK_LAYER Metal4]
}

proc pdk_floorplan {util} {
  global pdk_plat
  initialize_floorplan -utilization $util -aspect_ratio 1 -core_space 10 -site GF018hv5v_green_sc9
  place_pins -hor_layers Metal3 -ver_layers Metal4 -random
}
