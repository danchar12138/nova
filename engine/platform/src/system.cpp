#include "nova/platform/system.h"

#include <windows.h>
// DbgHelp must come after windows.h.
#include <dbghelp.h>

#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <ctime>
#include <exception>
#include <stdexcept>
#include <mutex>
#include <string>

#include "nova/core/fatal.h"
#include "nova/core/log.h"

#ifdef _DEBUG
#include <crtdbg.h>
#endif

namespace nova::platform {
namespace {

std::mutex g_mutex;
std::string g_command = "nova";
std::filesystem::path g_crashDir;
std::filesystem::path g_lastReport;
bool g_symbolsReady = false;
volatile LONG g_crashing = 0;
EXCEPTION_POINTERS* g_exceptionInfo = nullptr;

void ensureSymbols() {
    if (!g_symbolsReady) {
        SymSetOptions(SYMOPT_DEFERRED_LOADS | SYMOPT_LOAD_LINES | SYMOPT_UNDNAME);
        SymInitialize(GetCurrentProcess(), nullptr, TRUE);
        g_symbolsReady = true;
    }
}

std::string describeAddress(DWORD64 address) {
    char buffer[sizeof(SYMBOL_INFO) + 256]{};
    auto* symbol = reinterpret_cast<SYMBOL_INFO*>(buffer);
    symbol->SizeOfStruct = sizeof(SYMBOL_INFO);
    symbol->MaxNameLen = 255;
    DWORD64 displacement = 0;
    char hex[32];
    std::snprintf(hex, sizeof(hex), "0x%016llx", static_cast<unsigned long long>(address));
    std::string text = hex;
    // module+offset is what offline symbolization (nova crash symbolize) needs when the executable has no PDB next to it
    IMAGEHLP_MODULE64 module{};
    module.SizeOfStruct = sizeof(module);
    if (SymGetModuleInfo64(GetCurrentProcess(), address, &module)) {
        text += std::string("  ") + module.ModuleName + "+0x" + [&] {
            char off[32];
            std::snprintf(off, sizeof(off), "%llx", static_cast<unsigned long long>(address - module.BaseOfImage));
            return std::string(off);
        }();
    }
    if (SymFromAddr(GetCurrentProcess(), address, &displacement, symbol)) {
        text += std::string("  ") + symbol->Name + "+0x" + std::to_string(displacement);
        IMAGEHLP_LINE64 line{};
        line.SizeOfStruct = sizeof(line);
        DWORD lineDisplacement = 0;
        if (SymGetLineFromAddr64(GetCurrentProcess(), address, &lineDisplacement, &line)) {
            text += std::string("  (") + line.FileName + ":" + std::to_string(line.LineNumber) + ")";
        }
    }
    return text;
}

// Walks the stack of `context` (or of the current thread when null).
std::string captureStack(CONTEXT* context) {
    ensureSymbols();
    CONTEXT local{};
    if (!context) {
        RtlCaptureContext(&local);
        context = &local;
    }
    STACKFRAME64 frame{};
    frame.AddrPC.Offset = context->Rip;
    frame.AddrFrame.Offset = context->Rbp;
    frame.AddrStack.Offset = context->Rsp;
    frame.AddrPC.Mode = frame.AddrFrame.Mode = frame.AddrStack.Mode = AddrModeFlat;
    std::string out;
    HANDLE process = GetCurrentProcess();
    HANDLE thread = GetCurrentThread();
    for (int i = 0; i < 48; ++i) {
        if (!StackWalk64(IMAGE_FILE_MACHINE_AMD64, process, thread, &frame, context, nullptr,
                         SymFunctionTableAccess64, SymGetModuleBase64, nullptr) ||
            frame.AddrPC.Offset == 0) {
            break;
        }
        out += "  #" + std::to_string(i) + " " + describeAddress(frame.AddrPC.Offset) + "\n";
    }
    return out;
}

std::string timestamp() {
    std::time_t now = std::time(nullptr);
    std::tm local{};
    localtime_s(&local, &now);
    char buf[32];
    std::strftime(buf, sizeof(buf), "%Y%m%d-%H%M%S", &local);
    return buf;
}

// Writes the crash report, the stdout summary, then terminates. Only the first crashing thread gets to do this.
[[noreturn]] void terminateWithReport(const std::string& code, const std::string& message, const std::string& stack) {
    if (InterlockedCompareExchange(&g_crashing, 1, 0) != 0) {
        Sleep(INFINITE);  // another thread is already reporting; it will terminate the process
    }
    std::filesystem::path report;
    if (!g_crashDir.empty()) {
        std::error_code ec;
        std::filesystem::create_directories(g_crashDir, ec);
        report = std::filesystem::absolute(g_crashDir / ("crash-" + timestamp() + ".txt"), ec);
        if (std::FILE* f = std::fopen(report.string().c_str(), "wb")) {
            std::fprintf(f, "nova crash report\ncode: %s\nmessage: %s\nlog: %s\n", code.c_str(), message.c_str(), log::runLogPath().string().c_str());
            // The identity of the executable: nova crash symbolize picks the matching PDB by GUID and age.
            ensureSymbols();
            IMAGEHLP_MODULE64 module{};
            module.SizeOfStruct = sizeof(module);
            if (SymGetModuleInfo64(GetCurrentProcess(), reinterpret_cast<DWORD64>(GetModuleHandleW(nullptr)), &module)) {
                const GUID& g = module.PdbSig70;
                std::fprintf(f, "module: %s base=0x%llx pdb-guid=%08lX%04X%04X%02X%02X%02X%02X%02X%02X%02X%02X age=%lu\n", module.ModuleName,
                             static_cast<unsigned long long>(module.BaseOfImage), g.Data1, g.Data2, g.Data3, g.Data4[0], g.Data4[1], g.Data4[2], g.Data4[3], g.Data4[4],
                             g.Data4[5], g.Data4[6], g.Data4[7], module.PdbAge);
            }
            std::fprintf(f, "\ncall stack:\n%s", stack.c_str());
            std::fclose(f);
            g_lastReport = report;
        } else {
            report.clear();
        }
        // A minidump next to the report (open it in Visual Studio or WinDbg with the PDB of the build).
        if (!report.empty()) {
            std::filesystem::path dump = report;
            dump.replace_extension(".dmp");
            HANDLE file = CreateFileW(dump.wstring().c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
            if (file != INVALID_HANDLE_VALUE) {
                MINIDUMP_EXCEPTION_INFORMATION mei{};
                mei.ThreadId = GetCurrentThreadId();
                mei.ExceptionPointers = g_exceptionInfo;
                mei.ClientPointers = FALSE;
                MiniDumpWriteDump(GetCurrentProcess(), GetCurrentProcessId(), file, static_cast<MINIDUMP_TYPE>(MiniDumpWithThreadInfo | MiniDumpWithIndirectlyReferencedMemory),
                                  g_exceptionInfo ? &mei : nullptr, nullptr, nullptr);
                CloseHandle(file);
            }
        }
    }
    std::fprintf(stderr, "fatal %s: %s\n%s", code.c_str(), message.c_str(), stack.c_str());
    std::printf("{\"nova\":\"%s\",\"result\":\"fatal\",\"exit\":1,\"error\":\"%s\",\"message\":\"%s\",\"log\":\"%s\","
                "\"crash\":\"%s\"}\n",
                log::jsonEscape(g_command).c_str(), code.c_str(), log::jsonEscape(message).c_str(),
                log::jsonEscape(log::runLogPath().string()).c_str(), log::jsonEscape(report.string()).c_str());
    std::fflush(stdout);
    std::fflush(stderr);
    TerminateProcess(GetCurrentProcess(), 1);
    std::abort();  // unreachable
}

void fatalHandler(const ErrorCode& code, std::string_view category, std::string_view message,
                  const std::source_location& where) {
    std::string text = std::string(category) + ": " + std::string(message) + "\n  at " + where.file_name() + ":" +
                       std::to_string(where.line());
    terminateWithReport(code.str(), text, captureStack(nullptr));
}

LONG WINAPI unhandledExceptionFilter(EXCEPTION_POINTERS* info) {
    char buf[160];
    std::snprintf(buf, sizeof(buf), "unhandled exception 0x%08lx at 0x%016llx",
                  static_cast<unsigned long>(info->ExceptionRecord->ExceptionCode),
                  static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(info->ExceptionRecord->ExceptionAddress)));
    std::string message = buf;
    g_exceptionInfo = info;
    log::write(log::Level::Fatal, "crash", &err::CRASH_1, message);
    terminateWithReport(err::CRASH_1.str(), message, captureStack(info->ContextRecord));
}

void terminateHandler() {
    std::string message = "std::terminate called";
    if (auto ex = std::current_exception()) {
        try {
            std::rethrow_exception(ex);
        } catch (const std::exception& e) {
            message = std::string("uncaught C++ exception: ") + e.what();
        } catch (...) {
            message = "uncaught C++ exception of unknown type";
        }
    }
    log::write(log::Level::Fatal, "crash", &err::CRASH_1, message);
    terminateWithReport(err::CRASH_1.str(), message, captureStack(nullptr));
}

void abortHandler(int) {
    log::write(log::Level::Fatal, "crash", &err::CRASH_1, "abort() called");
    terminateWithReport(err::CRASH_1.str(), "abort() called", captureStack(nullptr));
}

void invalidParameterHandler(const wchar_t*, const wchar_t*, const wchar_t*, unsigned, uintptr_t) {
    log::write(log::Level::Fatal, "crash", &err::CRASH_1, "invalid parameter passed to a CRT function");
    terminateWithReport(err::CRASH_1.str(), "invalid parameter passed to a CRT function", captureStack(nullptr));
}

void purecallHandler() {
    log::write(log::Level::Fatal, "crash", &err::CRASH_1, "pure virtual function call");
    terminateWithReport(err::CRASH_1.str(), "pure virtual function call", captureStack(nullptr));
}

}  // namespace

void initProcess(const ProcessConfig& config) {
    {
        std::lock_guard lock(g_mutex);
        g_command = config.command;
        g_crashDir = config.crashDir;
    }
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
    _set_abort_behavior(0, _WRITE_ABORT_MSG | _CALL_REPORTFAULT);
    _set_error_mode(_OUT_TO_STDERR);
    _set_invalid_parameter_handler(invalidParameterHandler);
    _set_purecall_handler(purecallHandler);
#ifdef _DEBUG
    for (int type : {_CRT_WARN, _CRT_ERROR, _CRT_ASSERT}) {
        _CrtSetReportMode(type, _CRTDBG_MODE_FILE);
        _CrtSetReportFile(type, _CRTDBG_FILE_STDERR);
    }
#endif
    std::signal(SIGABRT, abortHandler);
    std::set_terminate(terminateHandler);
    SetUnhandledExceptionFilter(unhandledExceptionFilter);
    setFatalHandler(fatalHandler);
}

void setCrashDir(const std::filesystem::path& dir) {
    std::lock_guard lock(g_mutex);
    g_crashDir = dir;
}

std::filesystem::path exeDir() {
    wchar_t buffer[MAX_PATH * 4];
    DWORD n = GetModuleFileNameW(nullptr, buffer, static_cast<DWORD>(sizeof(buffer) / sizeof(buffer[0])));
    return std::filesystem::path(std::wstring(buffer, n)).parent_path();
}

std::filesystem::path lastCrashReport() {
    std::lock_guard lock(g_mutex);
    return g_lastReport;
}

[[noreturn]] void injectCrash(const std::string& kind) {
    if (kind == "access-violation") {
        volatile int* p = nullptr;
        *p = 1;
    } else if (kind == "abort") {
        std::abort();
    } else if (kind == "terminate") {
        throw std::runtime_error("injected exception");
    } else if (kind == "assert") {
        assertFailed("injected == false", "injected assertion failure", std::source_location::current());
    }
    fatal(err::CRASH_1, "inject", "injected fatal error: " + kind);
}

}  // namespace nova::platform
