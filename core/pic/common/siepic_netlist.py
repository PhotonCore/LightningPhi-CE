#!/usr/bin/env python3
"""流程环节 siepic_netlist：见 pic/common/siepic/driver.py。
    scripts/photonics-tools.sh exec python3 pic/common/siepic_netlist.py --run <运行目录> --gds <运行目录内版图>"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "siepic"))
import driver  # noqa: E402

if __name__ == "__main__":
    sys.exit(driver.main("siepic_netlist"))
