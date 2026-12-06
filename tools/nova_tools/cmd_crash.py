"""nova crash symbolize <report.txt> --pdb <file.pdb | directory> [--out FILE]: turns the module+offset frames of a crash report of a packaged
game into function names and source lines (PLAN P14, "crash report symbolization").

A packaged game ships without its PDB. Its crash report names the executable (base address, PDB GUID and age) and every frame as module+offset.
`nova package` keeps the PDB of the build next to the package (<name>.symbols/); this command loads it with dbghelp, checks that GUID and age
match the report and prints the report again with symbols. Exit code 0 when at least one frame was resolved, 2 when the PDB does not match.
"""
import ctypes
import re
from ctypes import wintypes
from pathlib import Path

from .common import EXIT_ERROR, EXIT_USAGE, log, summary

MODULE_RE = re.compile(r"^module: (?P<name>\S+) base=0x(?P<base>[0-9a-fA-F]+) pdb-guid=(?P<guid>[0-9A-Fa-f]{32}) age=(?P<age>\d+)")
FRAME_RE = re.compile(r"^(?P<lead>\s*#\d+ 0x[0-9a-fA-F]+)\s+(?P<module>[^\s+]+)\+0x(?P<rva>[0-9a-fA-F]+)(?P<rest>.*)$")

SYMOPT_UNDNAME, SYMOPT_DEFERRED_LOADS, SYMOPT_LOAD_LINES = 0x2, 0x4, 0x10
BASE = 0x10000000


class GUID(ctypes.Structure):
    _fields_ = [("Data1", wintypes.DWORD), ("Data2", wintypes.WORD), ("Data3", wintypes.WORD), ("Data4", ctypes.c_ubyte * 8)]


class ModuleInfo(ctypes.Structure):
    _fields_ = [("SizeOfStruct", wintypes.DWORD), ("BaseOfImage", ctypes.c_uint64), ("ImageSize", wintypes.DWORD), ("TimeDateStamp", wintypes.DWORD),
                ("CheckSum", wintypes.DWORD), ("NumSyms", wintypes.DWORD), ("SymType", ctypes.c_int), ("ModuleName", ctypes.c_char * 32),
                ("ImageName", ctypes.c_char * 256), ("LoadedImageName", ctypes.c_char * 256), ("LoadedPdbName", ctypes.c_char * 256),
                ("CVSig", wintypes.DWORD), ("CVData", ctypes.c_char * 780), ("PdbSig", wintypes.DWORD), ("PdbSig70", GUID), ("PdbAge", wintypes.DWORD),
                ("PdbUnmatched", wintypes.BOOL), ("DbgUnmatched", wintypes.BOOL), ("LineNumbers", wintypes.BOOL), ("GlobalSymbols", wintypes.BOOL),
                ("TypeInfo", wintypes.BOOL), ("SourceIndexed", wintypes.BOOL), ("Publics", wintypes.BOOL), ("MachineType", wintypes.DWORD),
                ("Reserved", wintypes.DWORD)]


class SymbolInfo(ctypes.Structure):
    _fields_ = [("SizeOfStruct", wintypes.ULONG), ("TypeIndex", wintypes.ULONG), ("Reserved", ctypes.c_uint64 * 2), ("Index", wintypes.ULONG),
                ("Size", wintypes.ULONG), ("ModBase", ctypes.c_uint64), ("Flags", wintypes.ULONG), ("Value", ctypes.c_uint64), ("Address", ctypes.c_uint64),
                ("Register", wintypes.ULONG), ("Scope", wintypes.ULONG), ("Tag", wintypes.ULONG), ("NameLen", wintypes.ULONG), ("MaxNameLen", wintypes.ULONG),
                ("Name", ctypes.c_char * 1024)]


class LineInfo(ctypes.Structure):
    _fields_ = [("SizeOfStruct", wintypes.DWORD), ("Key", ctypes.c_void_p), ("LineNumber", wintypes.DWORD), ("FileName", ctypes.c_char_p),
                ("Address", ctypes.c_uint64)]


def guid_text(guid):
    return "%08X%04X%04X%s" % (guid.Data1, guid.Data2, guid.Data3, "".join("%02X" % b for b in guid.Data4))


class Symbols:
    """One PDB loaded through dbghelp at a fake base address."""

    def __init__(self, pdb):
        self.dbghelp = ctypes.WinDLL("dbghelp")
        d = self.dbghelp
        d.SymInitialize.argtypes = [wintypes.HANDLE, ctypes.c_char_p, wintypes.BOOL]
        d.SymSetOptions.argtypes = [wintypes.DWORD]
        d.SymLoadModuleEx.argtypes = [wintypes.HANDLE, wintypes.HANDLE, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint64, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]
        d.SymLoadModuleEx.restype = ctypes.c_uint64
        d.SymGetModuleInfo64.argtypes = [wintypes.HANDLE, ctypes.c_uint64, ctypes.POINTER(ModuleInfo)]
        d.SymFromAddr.argtypes = [wintypes.HANDLE, ctypes.c_uint64, ctypes.POINTER(ctypes.c_uint64), ctypes.POINTER(SymbolInfo)]
        d.SymGetLineFromAddr64.argtypes = [wintypes.HANDLE, ctypes.c_uint64, ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(LineInfo)]
        d.SymCleanup.argtypes = [wintypes.HANDLE]
        self.process = wintypes.HANDLE(0x4E4F5641)  # any unique value serves as the session handle
        d.SymSetOptions(SYMOPT_UNDNAME | SYMOPT_LOAD_LINES)
        if not d.SymInitialize(self.process, None, False):
            raise OSError("SymInitialize failed")
        size = 0x10000000
        if not d.SymLoadModuleEx(self.process, None, str(pdb).encode("mbcs"), b"nova", BASE, size, None, 0):
            raise OSError(f"cannot load {pdb}")
        info = ModuleInfo()
        info.SizeOfStruct = ctypes.sizeof(ModuleInfo)
        d.SymGetModuleInfo64(self.process, BASE, ctypes.byref(info))
        self.guid = guid_text(info.PdbSig70)
        self.age = info.PdbAge

    def resolve(self, rva):
        d = self.dbghelp
        symbol = SymbolInfo()
        symbol.SizeOfStruct = 88  # sizeof(SYMBOL_INFO) without the name buffer
        symbol.MaxNameLen = 1023
        displacement = ctypes.c_uint64(0)
        address = BASE + rva
        name = ""
        if d.SymFromAddr(self.process, address, ctypes.byref(displacement), ctypes.byref(symbol)):
            name = f"{symbol.Name.decode('utf-8', 'replace')}+0x{displacement.value:x}"
        line = LineInfo()
        line.SizeOfStruct = ctypes.sizeof(LineInfo)
        line_disp = wintypes.DWORD(0)
        where = ""
        if d.SymGetLineFromAddr64(self.process, address, ctypes.byref(line_disp), ctypes.byref(line)):
            where = f"({line.FileName.decode('utf-8', 'replace')}:{line.LineNumber})"
        return name, where

    def close(self):
        self.dbghelp.SymCleanup(self.process)


def find_pdb(spec, guid, age):
    """The PDB file (or the one in the directory) whose GUID and age match the report, with its Symbols; None when nothing matches."""
    spec = Path(spec)
    candidates = sorted(spec.rglob("*.pdb")) if spec.is_dir() else [spec]
    for candidate in candidates:
        try:
            symbols = Symbols(candidate)
        except OSError:
            continue
        if symbols.guid == guid.upper() and symbols.age == age:
            return candidate, symbols
        symbols.close()
    return None, None


def symbolize(report_text, pdb_spec):
    """Returns (symbolized text, number of resolved frames, error message or "")."""
    lines = report_text.splitlines()
    module = None
    for line in lines:
        m = MODULE_RE.match(line)
        if m:
            module = m
            break
    if module is None:
        return report_text, 0, "the report has no 'module:' line (it was written by a build older than P14)"
    pdb, symbols = find_pdb(pdb_spec, module["guid"], int(module["age"]))
    if symbols is None:
        return report_text, 0, f"no PDB with GUID {module['guid']} age {module['age']} in {pdb_spec}: use the PDB of the build that wrote the report"
    resolved = 0
    out = []
    try:
        for line in lines:
            m = FRAME_RE.match(line)
            if m and m["module"].lower() == module["name"].lower():
                name, where = symbols.resolve(int(m["rva"], 16))
                if name:
                    resolved += 1
                    out.append(f"{m['lead']}  {m['module']}+0x{m['rva']}  {name}  {where}".rstrip())
                    continue
            out.append(line)
    finally:
        symbols.close()
    return "\n".join(out) + "\n", resolved, ""


def main(args):
    rest = list(args.rest)
    if not rest or rest[0] != "symbolize":
        log("usage: nova crash symbolize <report.txt> --pdb <file.pdb | directory> [--out FILE]")
        return summary("crash", "usage-error", EXIT_USAGE)
    rest = rest[1:]
    report = pdb = out = None
    i = 0
    while i < len(rest):
        if rest[i] == "--pdb" and i + 1 < len(rest):
            pdb = rest[i + 1]
            i += 2
        elif rest[i] == "--out" and i + 1 < len(rest):
            out = rest[i + 1]
            i += 2
        elif report is None and not rest[i].startswith("-"):
            report = rest[i]
            i += 1
        else:
            log(f"unexpected argument {rest[i]}")
            return summary("crash", "usage-error", EXIT_USAGE)
    if not report or not pdb or not Path(report).exists():
        log("usage: nova crash symbolize <report.txt> --pdb <file.pdb | directory> [--out FILE]")
        return summary("crash", "usage-error", EXIT_USAGE)
    text, resolved, error = symbolize(Path(report).read_text(encoding="utf-8", errors="replace"), pdb)
    if error:
        log(error)
        return summary("crash", "no-match", 2, message=error)
    if out:
        Path(out).write_text(text, encoding="utf-8", newline="\n")
    else:
        print(text, end="")
    return summary("crash", "ok" if resolved else "unresolved", 0 if resolved else EXIT_ERROR, resolved=resolved)
