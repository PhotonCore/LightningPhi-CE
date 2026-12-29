# Dump the floorplan facts of an ORFS 2_floorplan.odb as FP_* lines (read by pnr.py: the one reader of this output).
# env FP_ODB = the database. Geometry is in database units (FP_DBU per um); the area line is OpenROAD's own report_design_area,
# the same call the ORFS floorplan step ends with, so utilization is the number ORFS reports.
read_db $::env(FP_ODB)
set blk [ord::get_db_block]
puts "FP_DBU [$blk getDbUnitsPerMicron]"
set d [$blk getDieArea]
puts "FP_DIE [$d xMin] [$d yMin] [$d xMax] [$d yMax]"
set c [$blk getCoreArea]
puts "FP_CORE [$c xMin] [$c yMin] [$c xMax] [$c yMax]"
foreach row [$blk getRows] {
  set b [$row getBBox]
  puts "FP_ROW [$row getName] [[$row getSite] getName] [$row getOrient] [$row getSiteCount] [$b xMin] [$b yMin] [$b xMax] [$b yMax]"
}
foreach bt [$blk getBTerms] {
  foreach bp [$bt getBPins] {
    foreach box [$bp getBoxes] {
      puts "FP_PIN [$bt getName] [$bt getIoType] [$bp getPlacementStatus] [[$box getTechLayer] getName] [$box xMin] [$box yMin] [$box xMax] [$box yMax]"
    }
  }
}
puts "FP_INSTS [llength [$blk getInsts]]"
report_design_area
