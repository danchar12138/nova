#include "nova/script/host.h"

#include <libplatform/libplatform.h>
#include <v8.h>

#include <algorithm>
#include <chrono>
#include <format>
#include <fstream>
#include <nlohmann/json.hpp>
#include <optional>
#include <set>
#include <sstream>
#include <string_view>
#include <system_error>
#include <unordered_map>

#include "../api/app_api.h"
#include "../api/audio_api.h"
#include "../api/physics_api.h"
#include "../api/sim_api.h"
#include "../api/ui_api.h"
#include "host_internal.h"
#include "inspector.h"
#include "nova/core/log.h"
#include "nova/core/pak.h"
#include "nova/platform/file_watch.h"
#include "nova/platform/process.h"
#include "nova/script/sourcemap.h"

namespace nova::script {

namespace fs = std::filesystem;

namespace {

std::unique_ptr<v8::Platform> g_platform;
bool g_v8Initialised = false;

int64_t unixMillis() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count();
}

double steadyMillis() {
    static const auto start = std::chrono::steady_clock::now();
    return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - start).count();
}

std::string readFile(const fs::path& path, bool* ok = nullptr) {
    std::ifstream in(path, std::ios::binary);
    if (!in) {
        if (ok) *ok = false;
        return {};
    }
    std::stringstream buffer;
    buffer << in.rdbuf();
    if (ok) *ok = true;
    return buffer.str();
}

bool hasExtension(const fs::path& path, std::initializer_list<const char*> extensions) {
    std::string ext = path.extension().string();
    std::transform(ext.begin(), ext.end(), ext.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    for (const char* e : extensions) {
        if (ext == e) return true;
    }
    return false;
}

bool isScript(const fs::path& path) {
    return hasExtension(path, {".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"});
}

// The bundler replaces malformed text. Report the first broken sequence in the original input instead.
std::optional<size_t> invalidUtf8(std::string_view text) {
    for (size_t i = 0; i < text.size();) {
        const auto lead = static_cast<unsigned char>(text[i]);
        if (lead < 0x80) {
            ++i;
            continue;
        }
        if (lead < 0xc2 || lead > 0xf4)
            return i;
        const size_t length = lead < 0xe0 ? 2 : (lead < 0xf0 ? 3 : 4);
        if (text.size() - i < length)
            return i;
        const auto second = static_cast<unsigned char>(text[i + 1]);
        // Exclude overlong encodings, surrogate code points and values beyond U+10FFFF.
        if ((lead == 0xe0 && second < 0xa0) || (lead == 0xed && second > 0x9f) || (lead == 0xf0 && second < 0x90) ||
            (lead == 0xf4 && second > 0x8f))
            return i;
        for (size_t j = 1; j < length; ++j) {
            if ((text[i + j] & 0xc0) != 0x80)
                return i;
        }
        i += length;
    }
    return std::nullopt;
}

}  // namespace

std::string toUtf8(v8::Isolate* isolate, v8::Local<v8::Value> value) {
    v8::String::Utf8Value utf8(isolate, value);
    return *utf8 ? std::string(*utf8, static_cast<size_t>(utf8.length())) : std::string();
}

v8::Local<v8::String> fromUtf8(v8::Isolate* isolate, const std::string& text) {
    return v8::String::NewFromUtf8(isolate, text.data(), v8::NewStringType::kNormal, static_cast<int>(text.size()))
        .ToLocalChecked();
}

void throwCoded(v8::Isolate* isolate, const char* code, const std::string& message) {
    v8::Local<v8::Value> error = v8::Exception::Error(fromUtf8(isolate, message));
    if (error->IsObject()) {
        v8::Local<v8::Context> context = isolate->GetCurrentContext();
        error.As<v8::Object>()->Set(context, fromUtf8(isolate, "code"), fromUtf8(isolate, code)).Check();
    }
    isolate->ThrowException(error);
}

BindingContext& bindingContext() {
    static BindingContext context;
    return context;
}

struct Host::Impl {
    HostConfig cfg;
    HostServices services;
    v8::Isolate* isolate = nullptr;
    v8::Global<v8::Context> context;
    v8::Global<v8::Object> nativeObj;
    v8::Global<v8::Object> hotData;
    v8::Global<v8::Module> nativeModule;
    std::unordered_map<std::string, SourceMap> maps;
    platform::FileWatcher watcher;
    bool faulted = false;
    std::vector<v8::Global<v8::Promise>> rejected;
    std::string lastCallbackFailure = "null";
    uint64_t loads = 0;
    int64_t lastLoadMs = 0;
    fs::path bundlePath;
    std::string prelude;
    nlohmann::json loadedScripts;
    bool pendingScript = false;
    uint64_t reloadAttempts = 0;
    nlohmann::json lastReload;
    std::vector<fs::path> pendingShaders;
    std::chrono::steady_clock::time_point lastEvent;
    int64_t firstEventUnixMs = 0;
    std::string pendingFile;
    // Changed asset files (images, glTF and its buffers, sounds) as project-relative paths; "*" means every tracked asset (ctl reload what=assets).
    std::set<std::string> pendingAssets;
    std::set<fs::path> scriptJsonInputs;
    std::chrono::steady_clock::time_point lastAssetEvent;
    std::unique_ptr<Inspector> inspector;
};

namespace {

// Script names are file URLs so debuggers resolve the bundle's relative source map link.
std::string scriptUrl(const fs::path& path) { return "file:///" + path.generic_string(); }

Host::Impl* g_impl = nullptr;  // one host per process: V8 callbacks are plain function pointers

std::optional<SourcePosition> mapPosition(Host::Impl& impl, const std::string& file, uint32_t line, uint32_t column) {
    auto it = impl.maps.find(file);
    if (it == impl.maps.end()) return std::nullopt;
    return it->second.lookup(line, column);
}

// Logs an exception thrown in script code and returns the summary line.
std::string reportException(Host::Impl& impl, v8::TryCatch& tryCatch, const ErrorCode& fallback, const std::string& label) {
    v8::Isolate* isolate = impl.isolate;
    v8::HandleScope scope(isolate);
    v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
    v8::Local<v8::Value> exception = tryCatch.Exception();
    std::string text, stack, codeText;
    const ErrorCode* code = &fallback;
    if (!exception.IsEmpty() && exception->IsObject()) {
        v8::Local<v8::Object> obj = exception.As<v8::Object>();
        v8::Local<v8::Value> name, message, stackValue, codeValue;
        if (obj->Get(ctx, fromUtf8(isolate, "code")).ToLocal(&codeValue) && codeValue->IsString()) {
            codeText = toUtf8(isolate, codeValue);
            if (const ErrorCode* found = findErrorCode(codeText)) code = found;
        }
        if (obj->Get(ctx, fromUtf8(isolate, "name")).ToLocal(&name) && obj->Get(ctx, fromUtf8(isolate, "message")).ToLocal(&message)) {
            text = toUtf8(isolate, name) + ": " + toUtf8(isolate, message);
        }
        if (obj->Get(ctx, fromUtf8(isolate, "stack")).ToLocal(&stackValue) && stackValue->IsString()) {
            stack = toUtf8(isolate, stackValue);
        }
    }
    if (text.empty() && !exception.IsEmpty()) text = toUtf8(isolate, exception);

    std::string src;
    v8::Local<v8::Message> msg = tryCatch.Message();
    if (!msg.IsEmpty()) {
        v8::Local<v8::Value> resource = msg->GetScriptResourceName();
        int line = msg->GetLineNumber(ctx).FromMaybe(0);
        int column = msg->GetStartColumn(ctx).FromMaybe(0) + 1;
        std::string file = resource.IsEmpty() ? std::string() : toUtf8(isolate, resource);
        if (auto mapped = mapPosition(impl, file, static_cast<uint32_t>(line), static_cast<uint32_t>(column))) {
            src = std::format("{}:{}:{}", mapped->file, mapped->line, mapped->column);
        } else if (!file.empty()) {
            src = std::format("{}:{}:{}", file, line, column);
        }
    }
    if (!stack.empty()) {
        // The prepared stack already names TS positions; prefer its first frame, it is the throw site.
        // Frames look like "    at fn (file:line:col)" or, for anonymous functions, "    at file:line:col".
        size_t frameStart = stack.find("\n    at ");
        if (frameStart != std::string::npos) {
            size_t lineEnd = stack.find('\n', frameStart + 1);
            std::string frameText = stack.substr(frameStart + 8, lineEnd == std::string::npos ? std::string::npos : lineEnd - frameStart - 8);
            size_t open = frameText.rfind('(');
            if (open != std::string::npos && frameText.back() == ')') src = frameText.substr(open + 1, frameText.size() - open - 2);
            else src = frameText;
        }
    }
    std::string full = label.empty() ? text : label + ": " + text;
    nlohmann::json data;
    if (!stack.empty()) data["stack"] = stack;
    if (!codeText.empty()) data["scriptCode"] = codeText;
    log::write(log::Level::Error, "script", code, full, code->hint, src, data.empty() ? std::string() : data.dump());
    if (label == "frame callback" || label == "timer callback" || label == "asset reload") {
        impl.lastCallbackFailure =
            nlohmann::json({{"code", code->str()}, {"stage", label}, {"message", text}, {"location", src}}).dump();
    }
    return full;
}

// ---- native functions available to the prelude and, through "nova-native", to scripts ----------------------------

void nativeLog(const v8::FunctionCallbackInfo<v8::Value>& args) {
    v8::Isolate* isolate = args.GetIsolate();
    Host::Impl& impl = *g_impl;
    int level = args[0]->Int32Value(isolate->GetCurrentContext()).FromMaybe(2);
    std::string text = toUtf8(isolate, args[1]);

    std::string src;
    v8::Local<v8::StackTrace> trace = v8::StackTrace::CurrentStackTrace(isolate, 12);
    for (int i = 0; i < trace->GetFrameCount(); ++i) {
        v8::Local<v8::StackFrame> frame = trace->GetFrame(isolate, i);
        std::string file = frame->GetScriptName().IsEmpty() ? std::string() : toUtf8(isolate, frame->GetScriptName());
        if (file.empty() || file == "nova:prelude") continue;
        uint32_t line = static_cast<uint32_t>(frame->GetLineNumber());
        uint32_t col = static_cast<uint32_t>(frame->GetColumn());
        if (auto mapped = mapPosition(impl, file, line, col)) {
            src = std::format("{}:{}:{}", mapped->file, mapped->line, mapped->column);
        } else {
            src = std::format("{}:{}:{}", file, line, col);
        }
        break;
    }
    switch (level) {
        case 1: log::write(log::Level::Debug, "script", nullptr, text, {}, src); break;
        case 3: log::write(log::Level::Warn, "script", &err::SCRIPT_5, text, err::SCRIPT_5.hint, src); break;
        case 4: log::write(log::Level::Error, "script", &err::SCRIPT_6, text, err::SCRIPT_6.hint, src); break;
        default: log::write(log::Level::Info, "script", nullptr, text, {}, src); break;
    }
}

void nativeMapPosition(const v8::FunctionCallbackInfo<v8::Value>& args) {
    v8::Isolate* isolate = args.GetIsolate();
    v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
    std::string file = toUtf8(isolate, args[0]);
    uint32_t line = args[1]->Uint32Value(ctx).FromMaybe(0);
    uint32_t col = args[2]->Uint32Value(ctx).FromMaybe(0);
    auto mapped = mapPosition(*g_impl, file, line, col);
    if (!mapped) {
        args.GetReturnValue().SetNull();
        return;
    }
    v8::Local<v8::Array> out = v8::Array::New(isolate, 4);
    out->Set(ctx, 0, fromUtf8(isolate, mapped->file)).Check();
    out->Set(ctx, 1, v8::Integer::NewFromUnsigned(isolate, mapped->line)).Check();
    out->Set(ctx, 2, v8::Integer::NewFromUnsigned(isolate, mapped->column)).Check();
    out->Set(ctx, 3, fromUtf8(isolate, mapped->name)).Check();
    args.GetReturnValue().Set(out);
}

void nativeNowMs(const v8::FunctionCallbackInfo<v8::Value>& args) {
    args.GetReturnValue().Set(steadyMillis());
}

void nativeUnixMs(const v8::FunctionCallbackInfo<v8::Value>& args) {
    args.GetReturnValue().Set(static_cast<double>(unixMillis()));
}

void nativeUtf8Encode(const v8::FunctionCallbackInfo<v8::Value>& args) {
    v8::Isolate* isolate = args.GetIsolate();
    std::string text = toUtf8(isolate, args[0]);
    v8::Local<v8::ArrayBuffer> buffer = v8::ArrayBuffer::New(isolate, text.size());
    if (!text.empty()) std::memcpy(buffer->Data(), text.data(), text.size());
    args.GetReturnValue().Set(v8::Uint8Array::New(buffer, 0, text.size()));
}

void nativeUtf8Decode(const v8::FunctionCallbackInfo<v8::Value>& args) {
    v8::Isolate* isolate = args.GetIsolate();
    if (!args[0]->IsArrayBufferView()) {
        args.GetReturnValue().Set(fromUtf8(isolate, ""));
        return;
    }
    v8::Local<v8::ArrayBufferView> view = args[0].As<v8::ArrayBufferView>();
    std::string bytes(view->ByteLength(), '\0');
    view->CopyContents(bytes.data(), bytes.size());
    args.GetReturnValue().Set(fromUtf8(isolate, bytes));
}

void nativeReportLeak(const v8::FunctionCallbackInfo<v8::Value>& args) {
    v8::Isolate* isolate = args.GetIsolate();
    std::string kind = toUtf8(isolate, args[0]);
    std::string name = toUtf8(isolate, args[1]);
    std::string created = toUtf8(isolate, args[2]);
    log::write(log::Level::Warn, "script", &err::LEAK_1,
               std::format("{} '{}' was garbage-collected without dispose()", kind, name), err::LEAK_1.hint, created);
}

v8::MaybeLocal<v8::Module> resolveModule(v8::Local<v8::Context> context, v8::Local<v8::String> specifier,
                                         v8::Local<v8::FixedArray>, v8::Local<v8::Module>) {
    v8::Isolate* isolate = context->GetIsolate();
    std::string name = toUtf8(isolate, specifier);
    if (name == "nova-native" && !g_impl->nativeModule.IsEmpty()) {
        return g_impl->nativeModule.Get(isolate);
    }
    throwCoded(isolate, "NV-SCRIPT-0002", "cannot resolve import '" + name + "' (only bundled code and 'nova-native' exist at runtime)");
    return {};
}

v8::MaybeLocal<v8::Value> nativeModuleSteps(v8::Local<v8::Context> context, v8::Local<v8::Module> module) {
    v8::Isolate* isolate = context->GetIsolate();
    module->SetSyntheticModuleExport(isolate, fromUtf8(isolate, "native"), g_impl->nativeObj.Get(isolate)).Check();
    return v8::Undefined(isolate);
}

void importMetaCallback(v8::Local<v8::Context> context, v8::Local<v8::Module>, v8::Local<v8::Object> meta) {
    v8::Isolate* isolate = context->GetIsolate();
    meta->Set(context, fromUtf8(isolate, "url"), fromUtf8(isolate, "file:///" + g_impl->bundlePath.generic_string())).Check();
    v8::Local<v8::Value> factory;
    if (context->Global()->Get(context, fromUtf8(isolate, "__novaCreateHot")).ToLocal(&factory) && factory->IsFunction()) {
        v8::Local<v8::Value> hot;
        if (factory.As<v8::Function>()->Call(context, context->Global(), 0, nullptr).ToLocal(&hot)) {
            meta->Set(context, fromUtf8(isolate, "hot"), hot).Check();
        }
    }
}

void promiseRejectCallback(v8::PromiseRejectMessage message) {
    if (message.GetEvent() != v8::kPromiseRejectWithNoHandler) return;
    // A catch handler can be attached later in the same microtask checkpoint.
    g_impl->rejected.emplace_back(g_impl->isolate, message.GetPromise());
}

void reportRejection(Host::Impl& impl, v8::Local<v8::Value> reason) {
    v8::Isolate* isolate = impl.isolate;
    v8::HandleScope scope(isolate);
    v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
    std::string text, stack, codeText;
    const ErrorCode* code = &err::SCRIPT_4;
    if (!reason.IsEmpty() && reason->IsObject()) {
        v8::Local<v8::Object> obj = reason.As<v8::Object>();
        v8::Local<v8::Value> value;
        if (obj->Get(ctx, fromUtf8(isolate, "code")).ToLocal(&value) && value->IsString()) {
            if (const ErrorCode* found = findErrorCode(toUtf8(isolate, value))) code = found;
        }
        if (obj->Get(ctx, fromUtf8(isolate, "stack")).ToLocal(&value) && value->IsString()) stack = toUtf8(isolate, value);
        if (obj->Get(ctx, fromUtf8(isolate, "message")).ToLocal(&value)) text = toUtf8(isolate, value);
    }
    if (text.empty() && !reason.IsEmpty()) text = toUtf8(isolate, reason);
    std::string src;
    size_t open = stack.find('(');
    size_t close = open == std::string::npos ? std::string::npos : stack.find(')', open);
    if (open != std::string::npos && close != std::string::npos) src = stack.substr(open + 1, close - open - 1);
    nlohmann::json data;
    if (!stack.empty()) data["stack"] = stack;
    impl.faulted = true;
    impl.lastCallbackFailure =
        nlohmann::json({{"code", code->str()}, {"stage", "promise"}, {"message", text}, {"location", src}}).dump();
    log::write(log::Level::Error, "script", code, "unhandled promise rejection: " + text, code->hint, src,
               data.empty() ? std::string() : data.dump());
}

void ensureV8(const HostConfig& cfg) {
    if (g_v8Initialised) return;
    std::string exe = (cfg.exeDir / "nova.exe").string();
    v8::V8::InitializeICUDefaultLocation(exe.c_str());
    v8::V8::InitializeExternalStartupData(exe.c_str());
    g_platform = v8::platform::NewDefaultPlatform();
    v8::V8::InitializePlatform(g_platform.get());
    if (cfg.exposeGc) v8::V8::SetFlagsFromString("--expose-gc");
    v8::V8::SetFlagsFromString("--no-freeze-flags-after-init");
    v8::V8::Initialize();
    g_v8Initialised = true;
}

void setFunction(v8::Isolate* isolate, v8::Local<v8::Context> ctx, v8::Local<v8::Object> target, const char* name,
                 v8::FunctionCallback callback) {
    v8::Local<v8::Function> fn = v8::Function::New(ctx, callback).ToLocalChecked();
    target->Set(ctx, fromUtf8(isolate, name), fn).Check();
}

// Compiles and runs a classic script; returns an empty handle after logging when it throws.
v8::MaybeLocal<v8::Value> runScript(Host::Impl& impl, const std::string& source, const std::string& name, const char* label) {
    v8::Isolate* isolate = impl.isolate;
    v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
    v8::TryCatch tryCatch(isolate);
    v8::ScriptOrigin origin(fromUtf8(isolate, name));
    v8::Local<v8::Script> script;
    if (!v8::Script::Compile(ctx, fromUtf8(isolate, source), &origin).ToLocal(&script)) {
        reportException(impl, tryCatch, err::SCRIPT_2, label);
        return {};
    }
    v8::Local<v8::Value> result;
    if (!script->Run(ctx).ToLocal(&result)) {
        reportException(impl, tryCatch, err::SCRIPT_3, label);
        return {};
    }
    return result;
}

// Identity for comparing executed bytes across reloads, independent of disk edits after evaluation.
std::string scriptId(std::string_view text) {
    uint64_t value = 14695981039346656037ull;
    for (unsigned char c : text) value = (value ^ c) * 1099511628211ull;
    return std::format("{:016x}", value);
}

Result<void> loadPrelude(Host::Impl& impl) {
    if (pak::mounted()) {
        auto bytes = pak::mounted()->read("prelude.js");
        if (!bytes || bytes.value().empty())
            return makeError(err::SCRIPT_1, "missing packaged prelude.js");
        impl.prelude.assign(bytes.value().begin(), bytes.value().end());
    } else {
        impl.prelude = readFile(impl.cfg.libDir / "prelude.js");
    }
    if (impl.prelude.empty() || invalidUtf8(impl.prelude)) {
        return makeError(err::SCRIPT_1, "missing, empty or invalid UTF-8: engine/prelude.js");
    }
    return {};
}

Result<void> bundleProject(Host::Impl& impl) {
    const HostConfig& cfg = impl.cfg;
    if (auto result = loadPrelude(impl); !result)
        return result.error();
    std::error_code ec;
    impl.bundlePath = (cfg.cacheDir / "main.js").lexically_normal();
    if (pak::mounted() && pak::mounted()->exists("main.js")) {
        log::info("script", "using the packaged script bundle");
        return {};
    }
    fs::create_directories(cfg.cacheDir, ec);
    fs::path entry = cfg.projectDir / cfg.entry;
    if (!fs::exists(entry)) {
        return makeError(err::SCRIPT_1, "entry file does not exist: " + entry.string());
    }
    impl.bundlePath = (cfg.cacheDir / "main.js").lexically_normal();
    const fs::path metafilePath = cfg.cacheDir / "metafile.json";
    std::vector<std::string> args = {
        entry.string(), "--bundle", "--format=esm", "--target=es2023", "--platform=neutral",
        "--main-fields=module,main", "--sourcemap=linked", "--sources-content=false",
        "--outfile=" + impl.bundlePath.string(), "--external:nova-native",
        "--alias:nova=" + cfg.libDir.string(),
        "--log-level=error", "--color=false", "--log-limit=0",
        "--tsconfig-raw={\"compilerOptions\":{\"useDefineForClassFields\":true}}"};
    args.push_back("--metafile=" + metafilePath.string());
    platform::ProcessResult result = platform::runProcess(cfg.esbuildExe, args, cfg.projectDir, 30000);
    if (result.exitCode != 0) {
        return makeError(err::SCRIPT_1, result.output.empty() ? "esbuild exited with code " + std::to_string(result.exitCode) : result.output);
    }
    const auto metadata = nlohmann::json::parse(readFile(metafilePath), nullptr, false);
    if (!metadata.contains("inputs") || !metadata.at("inputs").is_object())
        return makeError(err::SCRIPT_1, "missing or invalid script inputs: " + metafilePath.string());
    std::set<fs::path> jsonInputs;
    for (const auto& [name, info] : metadata.at("inputs").items()) {
        if (name.starts_with("data:") || name.starts_with("<"))
            continue;
        const fs::path input(std::u8string(name.begin(), name.end()));
        const bool json = hasExtension(input, {".json"});
        if (!json && !isScript(input))
            continue;
        const auto source = (cfg.projectDir / input).lexically_normal();
        if (cfg.watch && json)
            jsonInputs.insert(source);
        bool read = false;
        const auto bytes = readFile(source, &read);
        if (!read || info.value("bytes", bytes.size()) != bytes.size())
            return makeError(err::SCRIPT_1, "script input unreadable or changed during build: " + name + "; retry");
        if (const auto offset = invalidUtf8(bytes)) {
            // Allow repairing a newly imported JSON file while the previous context stays active.
            if (cfg.watch && json)
                impl.scriptJsonInputs.insert(source);
            return makeError(err::SCRIPT_1,
                             std::format("invalid UTF-8 sequence in '{}' at byte offset {} (zero-based). "
                                         "Save the file as UTF-8 and retry.",
                                         name, *offset));
        }
    }
    impl.scriptJsonInputs = std::move(jsonInputs);
    bool ok = false;
    std::string mapText = readFile(impl.bundlePath.string() + ".map", &ok);
    SourceMap map;
    if (ok && map.parse(mapText, impl.bundlePath.parent_path())) {
        impl.maps[scriptUrl(impl.bundlePath)] = std::move(map);
    }
    log::info("script", "bundled {} in {:.0f} ms", cfg.entry, result.seconds * 1000.0);
    return {};
}

// Creates a fresh context with the prelude and native object installed. Leaves it current via `scope` of the caller.
bool createContext(Host::Impl& impl) {
    v8::Isolate* isolate = impl.isolate;
    v8::HandleScope handles(isolate);
    v8::Local<v8::Context> ctx = v8::Context::New(isolate);
    v8::Context::Scope scope(ctx);

    v8::Local<v8::Object> native = v8::Object::New(isolate);
    setFunction(isolate, ctx, native, "log", nativeLog);
    setFunction(isolate, ctx, native, "mapPosition", nativeMapPosition);
    setFunction(isolate, ctx, native, "nowMs", nativeNowMs);
    setFunction(isolate, ctx, native, "unixMs", nativeUnixMs);
    setFunction(isolate, ctx, native, "utf8Encode", nativeUtf8Encode);
    setFunction(isolate, ctx, native, "utf8Decode", nativeUtf8Decode);
    setFunction(isolate, ctx, native, "reportLeak", nativeReportLeak);
    installGeneratedBindings(isolate, ctx, native);

    {
        // Engine options the TS library reads once at startup (deterministic mode and its seed).
        std::string configJson = std::format("{{\"deterministic\":{},\"sim\":{},\"seed\":{},\"hdr\":{},\"width\":{},\"height\":{},\"render\":{}}}", impl.cfg.deterministic ? "true" : "false", impl.cfg.simRun ? "true" : "false", impl.cfg.seed, impl.cfg.hdr ? "true" : "false",
                                        impl.cfg.windowWidth, impl.cfg.windowHeight, impl.cfg.renderConfigJson);
        v8::Local<v8::Value> config;
        if (v8::JSON::Parse(ctx, fromUtf8(isolate, configJson)).ToLocal(&config)) {
            native->Set(ctx, fromUtf8(isolate, "config"), config).Check();
        }
    }
    impl.nativeObj.Reset(isolate, native);
    v8::Local<v8::String> exportNames[] = {fromUtf8(isolate, "native")};
    v8::Local<v8::Module> nativeModule = v8::Module::CreateSyntheticModule(
        isolate, fromUtf8(isolate, "nova-native"), v8::MemorySpan<const v8::Local<v8::String>>(exportNames), nativeModuleSteps);
    impl.nativeModule.Reset(isolate, nativeModule);

    // hot.data survives reloads; the module system is told about the first context only after the prelude ran.
    v8::Local<v8::Object> hot = impl.hotData.IsEmpty() ? v8::Object::New(isolate) : impl.hotData.Get(isolate);
    impl.hotData.Reset(isolate, hot);
    ctx->Global()->Set(ctx, fromUtf8(isolate, "__novaHotData"), hot).Check();

    std::string wrapped = "(function (native) {\n" + impl.prelude + "\n})";
    v8::Local<v8::Value> fn;
    if (!runScript(impl, wrapped, "nova:prelude", "prelude").ToLocal(&fn) || !fn->IsFunction()) return false;
    v8::TryCatch tryCatch(isolate);
    v8::Local<v8::Value> argv[] = {native};
    if (fn.As<v8::Function>()->Call(ctx, v8::Undefined(isolate), 1, argv).IsEmpty()) {
        reportException(impl, tryCatch, err::SCRIPT_2, "prelude");
        return false;
    }
    if (impl.cfg.exposeGc) {
        runScript(impl, "globalThis.gc = globalThis.gc || (() => {});", "nova:gc", "gc");
    }
    impl.context.Reset(isolate, ctx);
    if (impl.inspector) impl.inspector->contextCreated(ctx);
    return true;
}

// Compiles, instantiates and evaluates the bundle in the current context.
bool runBundle(Host::Impl& impl) {
    v8::Isolate* isolate = impl.isolate;
    v8::HandleScope handles(isolate);
    v8::Local<v8::Context> ctx = impl.context.Get(isolate);
    v8::Context::Scope scope(ctx);
    v8::TryCatch tryCatch(isolate);

    bool ok = false;
    std::string source;
    std::vector<uint8_t> codeCache;
    if (pak::mounted() && pak::mounted()->exists("main.js")) {
        auto bytes = pak::mounted()->read("main.js");
        ok = bool(bytes);
        if (ok) source.assign(bytes.value().begin(), bytes.value().end());
        if (auto cached = pak::mounted()->read("main.jscache")) codeCache = std::move(cached.value());
    } else {
        source = readFile(impl.bundlePath, &ok);
    }
    if (!ok) {
        log::error(err::SCRIPT_2, "script", "cannot read bundle {}", impl.bundlePath.string());
        return false;
    }
    std::string name = pak::mounted() ? "nova-pak:///main.js" : scriptUrl(impl.bundlePath);
    v8::ScriptOrigin origin(fromUtf8(isolate, name), 0, 0, false, -1, v8::Local<v8::Value>(), false, false, true);
    // The V8 code cache of a packaged game: compiled once while packaging (NOVA_CODE_CACHE_OUT), consumed at start.
    v8::ScriptCompiler::CachedData* cachedData =
        codeCache.empty() ? nullptr : new v8::ScriptCompiler::CachedData(codeCache.data(), static_cast<int>(codeCache.size()), v8::ScriptCompiler::CachedData::BufferNotOwned);
    v8::ScriptCompiler::Source scriptSource(fromUtf8(isolate, source), origin, cachedData);
    v8::Local<v8::Module> module;
    if (!v8::ScriptCompiler::CompileModule(isolate, &scriptSource, cachedData ? v8::ScriptCompiler::kConsumeCodeCache : v8::ScriptCompiler::kNoCompileOptions).ToLocal(&module)) {
        reportException(impl, tryCatch, err::SCRIPT_2, "compiling the bundle");
        return false;
    }
    if (module->InstantiateModule(ctx, resolveModule).IsNothing()) {
        reportException(impl, tryCatch, err::SCRIPT_2, "linking the bundle");
        return false;
    }
    v8::Local<v8::Value> evaluated;
    if (!module->Evaluate(ctx).ToLocal(&evaluated)) {
        reportException(impl, tryCatch, err::SCRIPT_3, "running the bundle");
        return false;
    }
    isolate->PerformMicrotaskCheckpoint();
    if (evaluated->IsPromise()) {
        v8::Local<v8::Promise> promise = evaluated.As<v8::Promise>();
        if (promise->State() == v8::Promise::kRejected) {
            v8::Local<v8::Value> reason = promise->Result();
            isolate->ThrowException(reason);
            reportException(impl, tryCatch, err::SCRIPT_3, "running the bundle");
            promise->MarkAsHandled();
            return false;
        }
    }
    if (cachedData && cachedData->rejected) log::warn(err::SCRIPT_2, "script", "the V8 code cache of the packaged bundle was rejected (different V8 build?); compiled from source");
    if (const char* out = std::getenv("NOVA_CODE_CACHE_OUT"); out && *out) {
        std::unique_ptr<v8::ScriptCompiler::CachedData> cache(v8::ScriptCompiler::CreateCodeCache(module->GetUnboundModuleScript()));
        if (cache) {
            std::ofstream file(out, std::ios::binary);
            file.write(reinterpret_cast<const char*>(cache->data), cache->length);
            log::info("script", "wrote the V8 code cache ({} bytes) to {}", cache->length, out);
        }
    }
    impl.loadedScripts = {{"prelude", pak::mounted() ? "nova-pak:///prelude.js" : "engine/prelude.js"},
                          {"prelude_fnv1a64", scriptId(impl.prelude)},
                          {"bundle", name},
                          {"bundle_fnv1a64", scriptId(source)}};
    return true;
}

// Calls a global function if it exists. Returns false when it threw.
bool callGlobal(Host::Impl& impl, const char* path, std::initializer_list<v8::Local<v8::Value>> args, const char* label,
                bool* acknowledged = nullptr) {
    v8::Isolate* isolate = impl.isolate;
    v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
    v8::Local<v8::Value> target = ctx->Global();
    v8::Local<v8::Value> holder = target;
    std::string text = path;
    size_t start = 0;
    while (true) {
        size_t dot = text.find('.', start);
        std::string key = text.substr(start, dot == std::string::npos ? std::string::npos : dot - start);
        if (!target->IsObject()) return true;
        holder = target;
        v8::Local<v8::Value> next;
        if (!target.As<v8::Object>()->Get(ctx, fromUtf8(isolate, key)).ToLocal(&next) || next->IsUndefined()) return true;
        target = next;
        if (dot == std::string::npos) break;
        start = dot + 1;
    }
    if (!target->IsFunction()) return true;
    std::vector<v8::Local<v8::Value>> argv(args);
    v8::TryCatch tryCatch(isolate);
    v8::Local<v8::Value> returned;
    if (!target.As<v8::Function>()->Call(ctx, holder, static_cast<int>(argv.size()), argv.data()).ToLocal(&returned)) {
        reportException(impl, tryCatch, err::SCRIPT_3, label);
        return false;
    }
    if (acknowledged)
        *acknowledged = returned->IsTrue();
    return true;
}

// Rebuilds the bundle and swaps the running script for the new one. The old script keeps running when the new
// source does not even bundle.
void reloadScripts(Host::Impl& impl) {
    const auto started = std::chrono::steady_clock::now();
    ++impl.reloadAttempts;
    auto finish = [&](const char* status, const ErrorCode* error = nullptr) {
        const double elapsed =
            std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
        impl.lastReload = {{"attempt", impl.reloadAttempts},
                           {"status", status},
                           {"source", impl.pendingFile},
                           {"loads", impl.loads},
                           {"elapsed_ms", elapsed}};
        if (error)
            impl.lastReload["error"] = error->str();
    };
    log::info("script", "hot reload: rebuilding {} ({})", impl.cfg.entry, impl.pendingFile);
    auto bundled = bundleProject(impl);
    if (!bundled) {
        log::write(log::Level::Error, "script", &err::SCRIPT_1, "bundling failed:\n" + bundled.error().message, err::SCRIPT_1.hint,
                   impl.pendingFile);
        finish(impl.loads && !impl.faulted ? "previous-active" : "inactive", &err::SCRIPT_1);
        impl.lastReload["message"] = bundled.error().message;
        return;
    }
    v8::Isolate* isolate = impl.isolate;
    {
        v8::HandleScope handles(isolate);
        if (!impl.context.IsEmpty()) {
            v8::Local<v8::Context> old = impl.context.Get(isolate);
            v8::Context::Scope scope(old);
            callGlobal(impl, "__novaRunDispose", {}, "hot dispose");
        }
    }
    if (impl.inspector && !impl.context.IsEmpty()) impl.inspector->contextDestroyed(impl.context.Get(impl.isolate));
    api::stopAssetLoads();
    api::uiShutdown();
    impl.rejected.clear();
    impl.context.Reset();
    impl.nativeModule.Reset();
    impl.nativeObj.Reset();
    if (!createContext(impl)) {
        impl.faulted = true;
        finish("inactive", &err::SCRIPT_2);
        return;
    }
    bool ok = runBundle(impl);
    impl.faulted = !ok;
    if (!ok) {
        finish("inactive", &err::SCRIPT_3);
        return;
    }
    ++impl.loads;
    finish("loaded");
    impl.lastLoadMs = unixMillis();
    nlohmann::json data = {
        {"unix_ms", impl.lastLoadMs}, {"changed_unix_ms", impl.firstEventUnixMs}, {"file", impl.pendingFile}};
    log::write(log::Level::Info, "script", nullptr,
               std::format("hot reload complete in {} ms", impl.lastLoadMs - impl.firstEventUnixMs), {}, {},
               data.dump());
}

}  // namespace

// ------------------------------------------------------------------------------------------------------------------

Host::Host() = default;

Host::~Host() {
    api::physicsDestroy();   // Jolt objects must not outlive the script that created them
    api::stopAssetLoads();
    api::uiShutdown();
    api::audioShutdown();
    api::simReset();
    api::appReset();
    if (impl_) {
        impl_->rejected.clear();
        impl_->inspector.reset();
        impl_->context.Reset();
        impl_->nativeObj.Reset();
        impl_->nativeModule.Reset();
        impl_->hotData.Reset();
        if (impl_->isolate) impl_->isolate->Dispose();
        bindingContext() = {};
        g_impl = nullptr;
    }
}

Result<std::unique_ptr<Host>> Host::create(const HostConfig& config, const HostServices& services) {
    if (g_impl) return makeError(err::SCRIPT_2, "only one script host can exist per process");
    ensureV8(config);
    std::unique_ptr<Host> host(new Host());
    host->impl_ = std::make_unique<Impl>();
    Impl& impl = *host->impl_;
    impl.cfg = config;
    impl.services = services;
    g_impl = &impl;
    bindingContext().services = &impl.services;
    bindingContext().throwCoded = &throwCoded;

    bindingContext().allocator.reset(v8::ArrayBuffer::Allocator::NewDefaultAllocator());
    v8::Isolate::CreateParams params;
    params.array_buffer_allocator_shared = bindingContext().allocator;
    impl.isolate = v8::Isolate::New(params);
    impl.isolate->SetCaptureStackTraceForUncaughtExceptions(true, 20);
    impl.isolate->SetHostInitializeImportMetaObjectCallback(importMetaCallback);
    impl.isolate->SetPromiseRejectCallback(promiseRejectCallback);
    if (config.inspectPort != 0) {
        impl.inspector = Inspector::create(impl.isolate, config.inspectPort, config.projectDir.filename().string(),
                                           scriptUrl((config.cacheDir / "main.js").lexically_normal()));
    }
    if (config.watch) {
        impl.watcher.watch(config.projectDir, true);
        if (fs::exists(config.libDir)) {
            impl.watcher.watch(config.libDir, true);
            const auto shaders = config.libDir.parent_path() / "shaders";
            if (fs::exists(shaders)) impl.watcher.watch(shaders, true);
        }
    }
    return host;
}

Result<void> Host::load() {
    Impl& impl = *impl_;
    v8::Isolate::Scope isolateScope(impl.isolate);
    v8::HandleScope handles(impl.isolate);
    auto bundled = bundleProject(impl);
    if (!bundled) {
        log::write(log::Level::Error, "script", &err::SCRIPT_1, "bundling failed:\n" + bundled.error().message, err::SCRIPT_1.hint,
                   impl.cfg.entry);
        impl.faulted = true;
        return bundled.error();
    }
    if (!createContext(impl)) {
        impl.faulted = true;
        return makeError(err::SCRIPT_2, "script runtime setup failed (see log)");
    }
    bool ok = runBundle(impl);
    impl.faulted = !ok;
    if (!ok) return makeError(err::SCRIPT_3, "the entry module threw (see log)");
    ++impl.loads;
    impl.lastLoadMs = unixMillis();
    log::info("script", "entry module loaded");
    return {};
}

bool Host::tick(double dtSeconds, uint64_t frame, const std::string& inputJson, uint32_t width, uint32_t height) {
    Impl& impl = *impl_;
    v8::Isolate::Scope isolateScope(impl.isolate);
    v8::HandleScope handles(impl.isolate);
    if (impl.inspector) impl.inspector->pump();

    const bool resized = width && height && (width != impl.cfg.windowWidth || height != impl.cfg.windowHeight);
    if (resized) {
        impl.cfg.windowWidth = width;
        impl.cfg.windowHeight = height;
    }
    // Collect file changes. Editors often write a file twice; wait until the burst is over.
    if (impl.cfg.watch) {
        for (const platform::FileChange& change : impl.watcher.drain()) {
            const auto utf8 = change.path.generic_u8string();
            const std::string generic(utf8.begin(), utf8.end());
            if (generic.find("/.nova/") != std::string::npos || generic.find("/.git/") != std::string::npos ||
                generic.find("/node_modules/") != std::string::npos) {
                continue;
            }
            const fs::path changedPath = change.path.lexically_normal();
            const bool codeChanged = isScript(changedPath);
            // JSON written at runtime is data, not source. Failed initial builds still need a recovery path.
            const bool importedJsonChanged =
                hasExtension(changedPath, {".json"}) &&
                (impl.scriptJsonInputs.contains(changedPath) || (impl.faulted && !impl.loads));
            if (codeChanged || importedJsonChanged) {
                if (!impl.pendingScript) impl.firstEventUnixMs = unixMillis();
                impl.pendingScript = true;
                impl.pendingFile = generic;
                impl.lastEvent = std::chrono::steady_clock::now();
            } else if (hasExtension(change.path, {".png", ".jpg", ".jpeg", ".tga", ".bmp", ".hdr", ".gltf", ".glb",
                                                  ".bin", ".wav", ".mp3", ".flac", ".ogg"})) {
                std::error_code ec;
                const fs::path rel = fs::relative(change.path, impl.cfg.projectDir, ec);
                const std::string relText = rel.generic_string();
                if (!ec && !relText.empty() && relText.rfind("..", 0) != 0 && change.kind != platform::FileChange::Kind::Removed) {
                    impl.pendingAssets.insert(relText);
                    impl.lastAssetEvent = std::chrono::steady_clock::now();
                }
            } else if (hasExtension(change.path, {".slang", ".slangh", ".hlsl"})) {
                if (!impl.pendingScript && impl.pendingShaders.empty()) impl.firstEventUnixMs = unixMillis();
                impl.pendingShaders.push_back(change.path);
                impl.lastEvent = std::chrono::steady_clock::now();
            }
        }
    }
    // Explicit reload requests work with filesystem watching disabled as well.
    bool quiet = std::chrono::steady_clock::now() - impl.lastEvent > std::chrono::milliseconds(15);
    if (quiet && !impl.pendingShaders.empty()) {
        if (impl.services.shadersChanged) impl.services.shadersChanged(impl.pendingShaders);
        impl.pendingShaders.clear();
    }
    if (quiet && impl.pendingScript) {
        impl.pendingScript = false;
        reloadScripts(impl);
    }

    if (impl.faulted || impl.context.IsEmpty())
        return false;
    v8::Local<v8::Context> ctx = impl.context.Get(impl.isolate);
    v8::Context::Scope scope(ctx);
    if (resized &&
        !callGlobal(impl, "__nova.resize",
                    {v8::Number::New(impl.isolate, width), v8::Number::New(impl.isolate, height)}, "resize callback")) {
        impl.faulted = true;
        return false;
    }
    // Changed asset files: let the script reload the textures, models and sounds it loaded from them, in place. Waits for the writer to finish (100 ms quiet).
    if (!impl.pendingAssets.empty() && std::chrono::steady_clock::now() - impl.lastAssetEvent > std::chrono::milliseconds(100)) {
        nlohmann::json list = nlohmann::json::array();
        for (const std::string& path : impl.pendingAssets) list.push_back(path);
        impl.pendingAssets.clear();
        log::info("script", "asset reload: {}", list.dump());
        if (!callGlobal(impl, "__nova.assetsChanged", {fromUtf8(impl.isolate, list.dump())}, "asset reload")) {
            impl.faulted = true;
            return false;
        }
    }
    v8::Local<v8::Value> dt = v8::Number::New(impl.isolate, dtSeconds);
    v8::Local<v8::Value> frameValue = v8::Number::New(impl.isolate, static_cast<double>(frame));
    v8::Local<v8::Value> inputValue = fromUtf8(impl.isolate, inputJson.empty() ? std::string("[]") : inputJson);
    bool acknowledged = false;
    if (!callGlobal(impl, "__novaTick", {dt}, "timer callback") ||
        !callGlobal(impl, "__nova.frame", {dt, frameValue, inputValue}, "frame callback", &acknowledged)) {
        impl.faulted = true;
        log::warn(err::SCRIPT_3, "script", "script callbacks are paused until the source is fixed and saved");
        return false;
    }
    impl.isolate->PerformMicrotaskCheckpoint();
    // Foreground tasks V8 posted itself: FinalizationRegistry cleanups (leak reports), async compilation results.
    while (v8::platform::PumpMessageLoop(g_platform.get(), impl.isolate)) {
    }
    std::vector<v8::Global<v8::Promise>> pending;
    pending.swap(impl.rejected);
    for (auto& entry : pending) {
        auto promise = entry.Get(impl.isolate);
        if (!promise->HasHandler())
            reportRejection(impl, promise->Result());
    }
    return acknowledged;
}

void Host::requestAssetReload() {
    impl_->pendingAssets.insert("*");
    impl_->lastAssetEvent = std::chrono::steady_clock::now() - std::chrono::seconds(1);
}

uint64_t Host::requestReload() {
    if (!impl_->pendingScript) {
        impl_->firstEventUnixMs = unixMillis();
        impl_->pendingFile = "ctl";
        impl_->pendingScript = true;
    }
    impl_->lastEvent = std::chrono::steady_clock::now();
    return impl_->reloadAttempts + 1;
}

std::string Host::loadedScriptsJson() const {
    return impl_->faulted || !impl_->loads ? std::string{} : impl_->loadedScripts.dump();
}

std::string Host::reloadJson() const {
    if (!impl_->pendingScript && !impl_->reloadAttempts)
        return {};
    nlohmann::json result = {{"last", impl_->lastReload}, {"pending", nullptr}};
    if (impl_->pendingScript)
        result["pending"] = {{"attempt", impl_->reloadAttempts + 1}, {"source", impl_->pendingFile}};
    return result.dump();
}

std::string Host::lastCallbackFailure() const {
    return impl_->lastCallbackFailure;
}

bool Host::faulted() const { return impl_->faulted; }
uint64_t Host::loadCount() const { return impl_->loads; }
void Host::beginAudioCapture() {
    api::beginAudioCapture();
}
Result<std::span<const float>> Host::finishAudioFrame(double dt) {
    return api::finishAudioFrame(dt);
}
std::string Host::audioUsageJson() {
    return api::audioUsageJson();
}
std::string Host::simResult() const { return api::simResultJson(); }
bool Host::simFinished() const { return api::simFinished(); }
bool Host::simHeld() const { return api::simHeld(); }
bool Host::quitRequested() const { return api::appQuitRequested(); }
bool Host::takeMouseRequest(bool& relative, bool& visible) const { return api::takeMouseRequest(relative, visible); }
bool Host::takeTextInputRequest(bool& on) const { return api::takeTextInputRequest(on); }
int64_t Host::lastLoadUnixMs() const { return impl_->lastLoadMs; }

double Host::heapUsedMB() const {
    if (!impl_ || !impl_->isolate) return 0;
    v8::HeapStatistics stats;
    impl_->isolate->GetHeapStatistics(&stats);
    return static_cast<double>(stats.used_heap_size()) / (1024.0 * 1024.0);
}

Result<std::string> Host::eval(const std::string& source, const std::string& name) {
    Impl& impl = *impl_;
    v8::Isolate::Scope isolateScope(impl.isolate);
    v8::HandleScope handles(impl.isolate);
    if (impl.context.IsEmpty()) {
        // Standalone evaluation and application startup share the same globals.
        if (auto result = loadPrelude(impl); !result)
            return result.error();
        if (!createContext(impl)) return makeError(err::SCRIPT_2, "script runtime setup failed (see log)");
    }
    v8::Local<v8::Context> ctx = impl.context.Get(impl.isolate);
    v8::Context::Scope scope(ctx);
    v8::TryCatch tryCatch(impl.isolate);
    v8::ScriptOrigin origin(fromUtf8(impl.isolate, name));
    v8::Local<v8::Script> script;
    if (!v8::Script::Compile(ctx, fromUtf8(impl.isolate, source), &origin).ToLocal(&script)) {
        return makeError(err::SCRIPT_2, reportException(impl, tryCatch, err::SCRIPT_2, "eval"));
    }
    v8::Local<v8::Value> result;
    if (!script->Run(ctx).ToLocal(&result)) {
        return makeError(err::SCRIPT_3, reportException(impl, tryCatch, err::SCRIPT_3, "eval"));
    }
    impl.isolate->PerformMicrotaskCheckpoint();
    return toUtf8(impl.isolate, result);
}

void Host::collectGarbage() {
    Impl& impl = *impl_;
    if (!impl.cfg.exposeGc || impl.context.IsEmpty()) return;
    v8::Isolate::Scope isolateScope(impl.isolate);
    v8::HandleScope handles(impl.isolate);
    v8::Local<v8::Context> ctx = impl.context.Get(impl.isolate);
    v8::Context::Scope scope(ctx);
    impl.isolate->RequestGarbageCollectionForTesting(v8::Isolate::kFullGarbageCollection);
    impl.isolate->PerformMicrotaskCheckpoint();
}

}  // namespace nova::script
