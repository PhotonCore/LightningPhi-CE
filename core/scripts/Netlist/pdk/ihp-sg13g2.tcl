# ihp-sg13g2 的 OpenROAD 平台（只有 pnr 环节的 ORFS 整流程用，综合 / STA 流程不用它；约定同 sky130hd.tcl）。
# 路径取 ORFS 镜像里的 flow/platforms/ihp-sg13g2。
source [file join [file dirname [info script]] common.tcl]
set pdk_plat /OpenROAD-flow-scripts/flow/platforms/ihp-sg13g2

proc pdk_read_lef {} {
  global pdk_plat
  read_lef [pdk_env TECH_LEF "$pdk_plat/lef/sg13g2_tech.lef"]
  read_lef [pdk_env SC_LEF   "$pdk_plat/lef/sg13g2_stdcell.lef"]
}

proc pdk_dont_use {} {}

proc pdk_wire_rc {} {
  set_wire_rc -signal -layer [pdk_env PDK_SIGNAL_LAYER Metal2]
  set_wire_rc -clock  -layer [pdk_env PDK_CLOCK_LAYER Metal4]
}

proc pdk_floorplan {util} {
  global pdk_plat
  initialize_floorplan -utilization $util -aspect_ratio 1 -core_space 10 -site CoreSite
  source $pdk_plat/make_tracks.tcl
  place_pins -hor_layers Metal3 -ver_layers Metal2 -random
  source $pdk_plat/setRC.tcl
}
