#!/usr/bin/env python3
"""nova command line dispatcher (PLAN section 8.1).

Every command prints human-readable progress to stderr and, as the LAST line of stdout, a one-line JSON summary
(PLAN section 8.2). Exit codes: 0 ok, 1 runtime/engine error, 2 check/test failed, 3 performance/quality target
missed, 4 environment/hardware requirement not met, 5 usage error.
"""
import sys

from nova_tools import cli

if __name__ == "__main__":
    sys.exit(cli.main(sys.argv[1:]))
