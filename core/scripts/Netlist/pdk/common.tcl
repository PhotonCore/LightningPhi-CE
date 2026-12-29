# 各 PDK 平台 tcl 共用的部分。opensta/*.tcl 经 `source /pdk/$env(PDK_PLATFORM)` 取用，
# 平台文件再 source 本文件。约定的 proc（每个平台都要有，见 README）：
#   pdk_read_lef                  读工艺 LEF 与标准单元 LEF
#   pdk_dont_use                  link 之后调用：排除不该用的单元
#   pdk_wire_rc                   无坐标口径（repair_design / opu_paths）的线 RC
#   pdk_floorplan util            布图 + 布轨 + 引脚 + 线 RC（place_repair / power 的布局前准备）
#   pdk_banner                    把使用限制打印到报告开头
proc pdk_banner {} {
  if {[info exists ::env(PDK_BANNER)] && $::env(PDK_BANNER) ne ""} {
    puts "# $::env(PDK_BANNER)"
  }
}

proc pdk_env {name default} {
  return [expr {[info exists ::env($name)] ? $::env($name) : $default}]
}
