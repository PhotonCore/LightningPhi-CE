#!/usr/bin/env python3
"""流程环节 example_ring：生成 EBeam 双总线环示例版图 ring.gds，见 pic/common/siepic/driver.py。
    scripts/photonics-tools.sh exec python3 pic/common/siepic_example_ring.py --run <运行目录> [--r-um 10] [--g-um 0.2]"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "siepic"))
import driver  # noqa: E402

if __name__ == "__main__":
    sys.exit(driver.main("example_ring"))
