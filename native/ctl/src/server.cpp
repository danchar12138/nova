#include "nova/ctl/server.h"

#include <nlohmann/json.hpp>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <format>
#include <fstream>
#include <mutex>
#include <thread>

#include <windows.h>

#include "nova/core/log.h"

namespace nova::ctl {

struct Server::Impl {
    std::string pipe;
    std::filesystem::path infoFile;
    std::thread thread;
    std::atomic<bool> stopping{false};
    std::mutex mutex;
    std::vector<Request> inbox;

    // The reply slot of the request the connection thread is waiting for.
    struct Pending {
        std::mutex m;
        std::condition_variable cv;
        bool done = false;
        std::string reply;
    };

    static std::string errorReply(const std::string& idText, int code, const std::string& message, const std::string& nv) {
        nlohmann::json e = {{"code", code}, {"message", message}};
        if (!nv.empty()) e["data"] = {{"code", nv}};
        nlohmann::json r = {{"jsonrpc", "2.0"}, {"error", e}};
        nlohmann::json id = nlohmann::json::parse(idText, nullptr, false);
        r["id"] = id.is_discarded() ? nlohmann::json(nullptr) : id;
        return r.dump();
    }

    static bool writeAll(HANDLE h, const std::string& text) {
        std::string line = text + "\n";
        size_t off = 0;
        while (off < line.size()) {
            DWORD n = 0;
            if (!WriteFile(h, line.data() + off, static_cast<DWORD>(line.size() - off), &n, nullptr)) return false;
            off += n;
        }
        return true;
    }

    // Reads one line; returns false when the client disconnected or the server stops.
    bool readLine(HANDLE h, std::string& buffer, std::string& line) {
        while (!stopping) {
            size_t nl = buffer.find('\n');
            if (nl != std::string::npos) {
                line = buffer.substr(0, nl);
                buffer.erase(0, nl + 1);
                if (!line.empty() && line.back() == '\r') line.pop_back();
                return true;
            }
            char chunk[4096];
            DWORD n = 0;
            if (!ReadFile(h, chunk, sizeof(chunk), &n, nullptr) || n == 0) return false;
            buffer.append(chunk, n);
        }
        return false;
    }

    void serve() {
        while (!stopping) {
            HANDLE h = CreateNamedPipeA(pipe.c_str(), PIPE_ACCESS_DUPLEX,
                                        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, 1, 65536,
                                        65536, 0, nullptr);
            if (h == INVALID_HANDLE_VALUE) {
                log::warn(err::CTL_1, "ctl", "cannot create the control pipe {} (error {})", pipe, GetLastError());
                return;
            }
            BOOL connected = ConnectNamedPipe(h, nullptr) ? TRUE : (GetLastError() == ERROR_PIPE_CONNECTED);
            if (!connected || stopping) {
                CloseHandle(h);
                continue;
            }
            std::string buffer, line;
            while (readLine(h, buffer, line)) {
                if (line.empty()) continue;
                if (!handleLine(h, line)) break;
            }
            DisconnectNamedPipe(h);
            CloseHandle(h);
        }
    }

    bool handleLine(HANDLE h, const std::string& line) {
        nlohmann::json doc = nlohmann::json::parse(line, nullptr, false);
        if (doc.is_discarded() || !doc.is_object() || !doc.contains("method") || !doc["method"].is_string()) {
            return writeAll(h, errorReply("null", -32700, "request is not a JSON-RPC object with a string 'method'", ""));
        }
        const std::string idText = doc.contains("id") ? doc["id"].dump() : std::string("null");
        auto pending = std::make_shared<Pending>();
        auto finish = [pending](std::string reply) {
            std::lock_guard lock(pending->m);
            if (pending->done) return;
            pending->reply = std::move(reply);
            pending->done = true;
            pending->cv.notify_all();
        };
        Request request;
        request.method = doc["method"].get<std::string>();
        request.paramsJson = doc.contains("params") ? doc["params"].dump() : "null";
        request.respond = [finish, idText](std::string resultJson) {
            finish("{\"jsonrpc\":\"2.0\",\"id\":" + idText + ",\"result\":" + (resultJson.empty() ? "null" : resultJson) + "}");
        };
        request.fail = [finish, idText](int code, std::string message, std::string nv) {
            finish(errorReply(idText, code, message, nv));
        };
        {
            std::lock_guard lock(mutex);
            inbox.push_back(std::move(request));
        }
        std::unique_lock lock(pending->m);
        while (!pending->done) {
            if (stopping) return false;
            pending->cv.wait_for(lock, std::chrono::milliseconds(100));
        }
        std::string reply = pending->reply;
        lock.unlock();
        return writeAll(h, reply);
    }
};

Server::Server() = default;

Result<std::unique_ptr<Server>> Server::start(const std::filesystem::path& novaDir) {
    std::unique_ptr<Server> self(new Server());
    self->impl_ = std::make_unique<Impl>();
    Impl& d = *self->impl_;
    d.pipe = std::format("\\\\.\\pipe\\nova-{}", GetCurrentProcessId());
    d.infoFile = novaDir / std::format("ctl-{}.json", GetCurrentProcessId());
    nlohmann::json info = {{"pipe", d.pipe}, {"pid", GetCurrentProcessId()}};
    std::error_code ec;
    std::filesystem::create_directories(novaDir, ec);
    std::ofstream out(d.infoFile, std::ios::binary);
    if (!out) return makeError(err::APP_2, "cannot write " + d.infoFile.string());
    out << info.dump() << "\n";
    out.close();
    d.thread = std::thread([impl = self->impl_.get()] { impl->serve(); });
    return self;
}

Server::~Server() {
    if (!impl_) return;
    impl_->stopping = true;
    // Unblock ConnectNamedPipe: connect to our own pipe. A blocked read on a real client is cancelled from outside.
    HANDLE h = CreateFileA(impl_->pipe.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
    if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
    if (impl_->thread.joinable()) {
        CancelSynchronousIo(impl_->thread.native_handle());
        impl_->thread.join();
    }
    std::error_code ec;
    std::filesystem::remove(impl_->infoFile, ec);
}

std::vector<Request> Server::poll() {
    std::lock_guard lock(impl_->mutex);
    std::vector<Request> out;
    out.swap(impl_->inbox);
    return out;
}

const std::string& Server::pipeName() const { return impl_->pipe; }

}  // namespace nova::ctl
