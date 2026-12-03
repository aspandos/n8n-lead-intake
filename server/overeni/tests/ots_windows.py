# Runs the real ots client on Windows (local tests only; the server's Linux venv needs none of this).
# python-bitcoinlib loads OpenSSL with ctypes.util.find_library("ssl"), which finds nothing on Windows, and the
# client then fails at import ("LoadLibrary() argument 1 must be str, not None"). Python's own libcrypto DLL has the
# functions it needs, so this points the lookup there and then starts the client:
#   .venv-ots/Scripts/python.exe server/overeni/demo-seal.py --sample <dir> --ots server/overeni/tests/ots_windows.py
import ctypes.util
import glob
import os
import sys

_find = ctypes.util.find_library


def _find_library(name):
    found = _find(name)
    if found is None and name in ("ssl", "libeay32", "crypto"):
        dlls = sorted(glob.glob(os.path.join(sys.base_prefix, "DLLs", "libcrypto-*.dll")))
        if dlls:
            return dlls[-1]
    return found


ctypes.util.find_library = _find_library

from otsclient.ots import main  # noqa: E402

sys.exit(main())
