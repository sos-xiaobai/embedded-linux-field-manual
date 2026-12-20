#!/usr/bin/env python3
"""Insert the teaching 'el-demo' node into a decompiled QEMU virt DTS.

Usage: python3 inject-demo-node.py virt.dts [output.dts]
The input is normally produced by:
  dtc -I dtb -O dts -o virt.dts virt.dtb
Only a root-level node is appended; all existing QEMU nodes are preserved.
"""
import sys

NODE = """
\tel-demo {
\t\tcompatible = "el,demo-platform";
\t\tstatus = "okay";
\t\tlabel = "hello-from-dt";
\t\tmagic = <0x12345678>;
\t};
"""


def main() -> int:
    src = sys.argv[1] if len(sys.argv) > 1 else "virt.dts"
    out = sys.argv[2] if len(sys.argv) > 2 else src
    text = open(src, encoding="utf-8").read()
    if "el-demo {" in text:
        print(f"{src}: 'el-demo' node already present; nothing to do")
        return 0
    stripped = text.rstrip()
    if not stripped.endswith("};"):
        print(f"{src}: cannot find the root closing brace", file=sys.stderr)
        return 1
    text = stripped[:-2] + NODE + "};\n"
    open(out, "w", encoding="utf-8").write(text)
    print(f"{out}: inserted root node 'el-demo'")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
