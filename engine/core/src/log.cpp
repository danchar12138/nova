#include "nova/core/log.h"

#include <atomic>
#include <chrono>
#include <cstdio>
#include <ctime>
#include <mutex>

namespace nova {

std::string ErrorCode::str() const {
    return std::format("NV-{}-{:04d}", category, number);
}

const ErrorCode* findErrorCode(const std::string& text) {
    static const ErrorCode* const all[] = {
#define NOVA_ERROR(cat, num, msg, hint) &err::cat##_##num,
#include "nova/core/error_codes.def"
#undef NOVA_ERROR
    };
    for (const ErrorCode* code : all) {
        if (code->str() == text) return code;
    }
    return nullptr;
}

namespace log {
namespace {

struct State {
    std::mutex mutex;
    std::FILE* runFile = nullptr;
    std::FILE* latestFile = nullptr;
    std::filesystem::path runPath;
    Level minLevel = Level::Info;
    bool echoInfo = true;
    std::atomic<uint64_t> frame{0};
    std::atomic<uint32_t> counts[6]{};
    std::chrono::steady_clock::time_point start = std::chrono::steady_clock::now();
};

State& state() {
    static State s;
    return s;
}

const char* levelName(Level level) {
    switch (level) {
        case Level::Trace: return "trace";
        case Level::Debug: return "debug";
        case Level::Info: return "info";
        case Level::Warn: return "warn";
        case Level::Error: return "error";
        case Level::Fatal: return "fatal";
    }
    return "info";
}

std::string timestampForFileName() {
    std::time_t now = std::time(nullptr);
    std::tm local{};
    localtime_s(&local, &now);
    char buf[32];
    std::strftime(buf, sizeof(buf), "%Y%m%d-%H%M%S", &local);
    return buf;
}

}  // namespace

std::string jsonEscape(std::string_view text) {
    std::string out;
    out.reserve(text.size() + 8);
    for (unsigned char c : text) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    out += std::format("\\u{:04x}", static_cast<unsigned>(c));
                } else {
                    out += static_cast<char>(c);
                }
        }
    }
    return out;
}

void init(const Config& config) {
    State& s = state();
    std::lock_guard lock(s.mutex);
    s.minLevel = config.minLevel;
    s.echoInfo = config.echoInfo;
    if (config.runDir.empty() || s.runFile) {
        return;
    }
    std::error_code ec;
    std::filesystem::path dir = config.runDir / "logs";
    std::filesystem::create_directories(dir, ec);
    s.runPath = std::filesystem::absolute(dir / ("run-" + timestampForFileName() + ".jsonl"), ec);
    // Two runs started in the same second must not share a file.
    if (std::filesystem::exists(s.runPath, ec)) {
        auto unique = std::chrono::steady_clock::now().time_since_epoch().count();
        s.runPath = std::filesystem::absolute(
            dir / ("run-" + timestampForFileName() + "-" + std::to_string(unique) + ".jsonl"), ec);
    }
    s.runFile = std::fopen(s.runPath.string().c_str(), "wb");
    s.latestFile = std::fopen((dir / "latest.jsonl").string().c_str(), "wb");
    if (!s.runFile) {
        std::fprintf(stderr, "[warn] cannot open log file %s\n", s.runPath.string().c_str());
        s.runPath.clear();
    }
}

void shutdown() {
    State& s = state();
    std::lock_guard lock(s.mutex);
    if (s.runFile) std::fclose(s.runFile);
    if (s.latestFile) std::fclose(s.latestFile);
    s.runFile = nullptr;
    s.latestFile = nullptr;
}

void setFrame(uint64_t frame) {
    state().frame.store(frame, std::memory_order_relaxed);
}

std::filesystem::path runLogPath() {
    // Deliberately lock-free: the path is written once in init(), and the crash handler must be able to read it even
    // when the fault happened while the log mutex was held.
    return state().runPath;
}

uint32_t count(Level level) {
    return state().counts[static_cast<int>(level)].load(std::memory_order_relaxed);
}

void write(Level level, std::string_view category, const ErrorCode* code, std::string_view message,
           std::string_view hint, std::string_view source, std::string_view dataJson) {
    State& s = state();
    if (level < s.minLevel) {
        return;
    }
    s.counts[static_cast<int>(level)].fetch_add(1, std::memory_order_relaxed);

    double t = std::chrono::duration<double>(std::chrono::steady_clock::now() - s.start).count();
    std::string line = std::format("{{\"t\":{:.3f},\"f\":{},\"lvl\":\"{}\",\"cat\":\"{}\"", t,
                                   s.frame.load(std::memory_order_relaxed), levelName(level), jsonEscape(category));
    if (level >= Level::Warn && !code) {
        // Warn and above must carry a code (PLAN section 8.2): never emit a record without one.
        code = &err::LOG_1;
    }
    if (code) {
        line += std::format(",\"code\":\"{}\"", code->str());
    }
    line += std::format(",\"msg\":\"{}\"", jsonEscape(message));
    if (!hint.empty()) {
        line += std::format(",\"hint\":\"{}\"", jsonEscape(hint));
    } else if (code) {
        line += std::format(",\"hint\":\"{}\"", jsonEscape(code->hint));
    }
    if (!source.empty()) {
        line += std::format(",\"src\":\"{}\"", jsonEscape(source));
    }
    line += ",\"data\":";
    line += dataJson.empty() ? std::string_view("{}") : dataJson;
    line += "}\n";

    std::lock_guard lock(s.mutex);
    if (s.runFile) {
        std::fwrite(line.data(), 1, line.size(), s.runFile);
        std::fflush(s.runFile);
    }
    if (s.latestFile) {
        std::fwrite(line.data(), 1, line.size(), s.latestFile);
        std::fflush(s.latestFile);
    }
    if (level >= Level::Warn || (s.echoInfo && level >= Level::Info)) {
        std::fprintf(stderr, "[%s] %s%s%s: %.*s\n", levelName(level), code ? code->str().c_str() : "",
                     code ? " " : "", std::string(category).c_str(), static_cast<int>(message.size()), message.data());
    }
}

}  // namespace log
}  // namespace nova
