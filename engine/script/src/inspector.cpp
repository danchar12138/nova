#include "inspector.h"

#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <bcrypt.h>

#include <v8-inspector.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstring>
#include <deque>
#include <format>
#include <mutex>
#include <thread>
#include <vector>

#include "nova/core/log.h"
#include "nova/core/version.h"

namespace nova::script {
namespace {

using v8_inspector::StringBuffer;
using v8_inspector::StringView;

constexpr int kContextGroup = 1;

std::u16string utf8ToUtf16(const std::string& text) {
    if (text.empty()) return {};
    int n = MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0);
    std::u16string out(static_cast<size_t>(n), u'\0');
    MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), reinterpret_cast<wchar_t*>(out.data()), n);
    return out;
}

std::string toUtf8(const StringView& view) {
    if (view.length() == 0) return {};
    if (view.is8Bit()) {
        // Latin-1: expand every byte >= 0x80 to two UTF-8 bytes.
        std::string out;
        out.reserve(view.length());
        for (size_t i = 0; i < view.length(); ++i) {
            uint8_t c = view.characters8()[i];
            if (c < 0x80) {
                out.push_back(static_cast<char>(c));
            } else {
                out.push_back(static_cast<char>(0xC0 | (c >> 6)));
                out.push_back(static_cast<char>(0x80 | (c & 0x3F)));
            }
        }
        return out;
    }
    int n = WideCharToMultiByte(CP_UTF8, 0, reinterpret_cast<const wchar_t*>(view.characters16()), static_cast<int>(view.length()),
                                nullptr, 0, nullptr, nullptr);
    std::string out(static_cast<size_t>(n), '\0');
    WideCharToMultiByte(CP_UTF8, 0, reinterpret_cast<const wchar_t*>(view.characters16()), static_cast<int>(view.length()), out.data(), n,
                        nullptr, nullptr);
    return out;
}

std::string base64(const uint8_t* data, size_t size) {
    static const char* table = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    for (size_t i = 0; i < size; i += 3) {
        uint32_t v = static_cast<uint32_t>(data[i]) << 16;
        if (i + 1 < size) v |= static_cast<uint32_t>(data[i + 1]) << 8;
        if (i + 2 < size) v |= data[i + 2];
        out.push_back(table[(v >> 18) & 63]);
        out.push_back(table[(v >> 12) & 63]);
        out.push_back(i + 1 < size ? table[(v >> 6) & 63] : '=');
        out.push_back(i + 2 < size ? table[v & 63] : '=');
    }
    return out;
}

std::string websocketAccept(const std::string& key) {
    const std::string joined = key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    uint8_t digest[20] = {};
    BCRYPT_ALG_HANDLE alg = nullptr;
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA1_ALGORITHM, nullptr, 0) == 0) {
        BCryptHash(alg, nullptr, 0, reinterpret_cast<PUCHAR>(const_cast<char*>(joined.data())), static_cast<ULONG>(joined.size()), digest, 20);
        BCryptCloseAlgorithmProvider(alg, 0);
    }
    return base64(digest, 20);
}

std::string lower(std::string s) {
    for (char& c : s) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return s;
}

bool sendAll(SOCKET s, const char* data, size_t size) {
    while (size > 0) {
        int n = send(s, data, static_cast<int>(std::min<size_t>(size, 1 << 20)), 0);
        if (n <= 0) return false;
        data += n;
        size -= static_cast<size_t>(n);
    }
    return true;
}

bool recvAll(SOCKET s, char* data, size_t size) {
    while (size > 0) {
        int n = recv(s, data, static_cast<int>(size), 0);
        if (n <= 0) return false;
        data += n;
        size -= static_cast<size_t>(n);
    }
    return true;
}

}  // namespace

struct Inspector::Impl : public v8_inspector::V8InspectorClient {
    struct Event {
        enum class Kind { Connected, Message, Disconnected } kind;
        std::string text;
    };

    class ChannelImpl : public v8_inspector::V8Inspector::Channel {
    public:
        explicit ChannelImpl(Impl* owner) : owner_(owner) {}
        void sendResponse(int, std::unique_ptr<StringBuffer> message) override { owner_->sendText(toUtf8(message->string())); }
        void sendNotification(std::unique_ptr<StringBuffer> message) override { owner_->sendText(toUtf8(message->string())); }
        void flushProtocolNotifications() override {}

    private:
        Impl* owner_;
    };

    v8::Isolate* isolate = nullptr;
    std::unique_ptr<v8_inspector::V8Inspector> inspector;
    std::unique_ptr<v8_inspector::V8InspectorSession> session;
    ChannelImpl channel{this};
    int port = 0;
    std::string title, pageUrl, targetId;

    SOCKET listener = INVALID_SOCKET;
    std::thread acceptThread;
    std::atomic<bool> stopping{false};
    std::mutex threadsMutex;
    std::vector<std::thread> connectionThreads;

    std::mutex mutex;
    std::condition_variable cv;
    std::deque<Event> events;

    std::mutex sendMutex;
    SOCKET activeClient = INVALID_SOCKET;
    bool paused = false;

    // ---- V8InspectorClient ---------------------------------------------------------------------------------------
    void runMessageLoopOnPause(int) override {
        paused = true;
        while (paused && !stopping) {
            {
                std::unique_lock lock(mutex);
                cv.wait_for(lock, std::chrono::milliseconds(50), [&] { return !events.empty() || !paused || stopping; });
            }
            drain();
        }
    }
    void quitMessageLoopOnPause() override { paused = false; }
    void runIfWaitingForDebugger(int) override {}
    double currentTimeMS() override {
        return static_cast<double>(std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count());
    }

    // ---- game thread -----------------------------------------------------------------------------------------------
    void drain() {
        while (true) {
            Event event;
            {
                std::lock_guard lock(mutex);
                if (events.empty()) return;
                event = std::move(events.front());
                events.pop_front();
            }
            switch (event.kind) {
                case Event::Kind::Connected:
                    session = inspector->connect(kContextGroup, &channel, StringView(), v8_inspector::V8Inspector::kFullyTrusted,
                                                 v8_inspector::V8Inspector::kNotWaitingForDebugger);
                    log::info("script", "debugger attached");
                    break;
                case Event::Kind::Message:
                    if (session) {
                        std::u16string text = utf8ToUtf16(event.text);
                        session->dispatchProtocolMessage(StringView(reinterpret_cast<const uint16_t*>(text.data()), text.size()));
                    }
                    break;
                case Event::Kind::Disconnected:
                    session.reset();
                    paused = false;
                    log::info("script", "debugger detached");
                    break;
            }
        }
    }

    // ---- network ---------------------------------------------------------------------------------------------------
    void push(Event event) {
        {
            std::lock_guard lock(mutex);
            events.push_back(std::move(event));
        }
        cv.notify_all();
    }

    void sendText(const std::string& text) {
        std::string frame;
        frame.push_back(static_cast<char>(0x81));
        if (text.size() < 126) {
            frame.push_back(static_cast<char>(text.size()));
        } else if (text.size() <= 0xffff) {
            frame.push_back(126);
            frame.push_back(static_cast<char>(text.size() >> 8));
            frame.push_back(static_cast<char>(text.size() & 0xff));
        } else {
            frame.push_back(127);
            for (int shift = 56; shift >= 0; shift -= 8) frame.push_back(static_cast<char>((static_cast<uint64_t>(text.size()) >> shift) & 0xff));
        }
        frame += text;
        std::lock_guard lock(sendMutex);
        if (activeClient != INVALID_SOCKET) sendAll(activeClient, frame.data(), frame.size());
    }

    static void respond(SOCKET s, const char* status, const char* contentType, const std::string& body) {
        std::string head = std::format("HTTP/1.1 {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", status,
                                       contentType, body.size());
        sendAll(s, head.data(), head.size());
        sendAll(s, body.data(), body.size());
    }

    void serveConnection(SOCKET s) {
        DWORD timeoutMs = 5000;
        setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&timeoutMs), sizeof(timeoutMs));
        std::string request;
        char buffer[2048];
        while (request.find("\r\n\r\n") == std::string::npos && request.size() < 16384) {
            int n = recv(s, buffer, sizeof(buffer), 0);
            if (n <= 0) {
                closesocket(s);
                return;
            }
            request.append(buffer, static_cast<size_t>(n));
        }
        size_t lineEnd = request.find("\r\n");
        std::string requestLine = request.substr(0, lineEnd);
        std::string path;
        {
            size_t a = requestLine.find(' ');
            size_t b = requestLine.find(' ', a + 1);
            if (a != std::string::npos && b != std::string::npos) path = requestLine.substr(a + 1, b - a - 1);
        }
        std::string upgrade, key;
        size_t pos = lineEnd + 2;
        while (pos < request.size()) {
            size_t end = request.find("\r\n", pos);
            if (end == std::string::npos || end == pos) break;
            std::string header = request.substr(pos, end - pos);
            size_t colon = header.find(':');
            if (colon != std::string::npos) {
                std::string name = lower(header.substr(0, colon));
                std::string value = header.substr(colon + 1);
                value.erase(0, value.find_first_not_of(" \t"));
                if (name == "upgrade") upgrade = lower(value);
                if (name == "sec-websocket-key") key = value;
            }
            pos = end + 2;
        }

        const std::string hostPort = std::format("127.0.0.1:{}", port);
        if (upgrade == "websocket" && path == "/" + targetId && !key.empty()) {
            {
                std::lock_guard lock(sendMutex);
                if (activeClient != INVALID_SOCKET) {
                    respond(s, "503 Service Unavailable", "text/plain", "a debugger is already attached");
                    closesocket(s);
                    return;
                }
                std::string response = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
                                       websocketAccept(key) + "\r\n\r\n";
                sendAll(s, response.data(), response.size());
                activeClient = s;
            }
            DWORD noTimeout = 0;
            setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&noTimeout), sizeof(noTimeout));
            push({Event::Kind::Connected, {}});
            readFrames(s);
            {
                std::lock_guard lock(sendMutex);
                activeClient = INVALID_SOCKET;
            }
            push({Event::Kind::Disconnected, {}});
            closesocket(s);
            return;
        }
        if (path == "/json/version") {
            respond(s, "200 OK", "application/json",
                    std::format("{{\"Browser\":\"nova/{}\",\"Protocol-Version\":\"1.3\"}}", versionString()));
        } else if (path == "/json" || path == "/json/list") {
            std::string body = std::format(
                "[{{\"description\":\"nova script host\",\"id\":\"{0}\",\"title\":\"{1}\",\"type\":\"node\",\"url\":\"{2}\","
                "\"webSocketDebuggerUrl\":\"ws://{3}/{0}\"}}]",
                targetId, title, pageUrl, hostPort);
            respond(s, "200 OK", "application/json", body);
        } else {
            respond(s, "404 Not Found", "text/plain", "not found");
        }
        closesocket(s);
    }

    void readFrames(SOCKET s) {
        std::string message;
        while (!stopping) {
            uint8_t head[2];
            if (!recvAll(s, reinterpret_cast<char*>(head), 2)) return;
            const bool fin = (head[0] & 0x80) != 0;
            const int opcode = head[0] & 0x0f;
            const bool masked = (head[1] & 0x80) != 0;
            uint64_t length = head[1] & 0x7f;
            if (length == 126) {
                uint8_t ext[2];
                if (!recvAll(s, reinterpret_cast<char*>(ext), 2)) return;
                length = (static_cast<uint64_t>(ext[0]) << 8) | ext[1];
            } else if (length == 127) {
                uint8_t ext[8];
                if (!recvAll(s, reinterpret_cast<char*>(ext), 8)) return;
                length = 0;
                for (uint8_t b : ext) length = (length << 8) | b;
            }
            if (length > (64ull << 20)) return;
            uint8_t mask[4] = {};
            if (masked && !recvAll(s, reinterpret_cast<char*>(mask), 4)) return;
            std::string payload(static_cast<size_t>(length), '\0');
            if (length > 0 && !recvAll(s, payload.data(), payload.size())) return;
            if (masked) {
                for (size_t i = 0; i < payload.size(); ++i) payload[i] = static_cast<char>(static_cast<uint8_t>(payload[i]) ^ mask[i & 3]);
            }
            if (opcode == 0x8) {  // close: echo and stop
                char closeFrame[2] = {static_cast<char>(0x88), 0};
                std::lock_guard lock(sendMutex);
                sendAll(s, closeFrame, 2);
                return;
            }
            if (opcode == 0x9) {  // ping -> pong
                std::string pong;
                pong.push_back(static_cast<char>(0x8A));
                pong.push_back(static_cast<char>(std::min<size_t>(payload.size(), 125)));
                pong.append(payload.substr(0, 125));
                std::lock_guard lock(sendMutex);
                sendAll(s, pong.data(), pong.size());
                continue;
            }
            if (opcode == 0xA) continue;
            message += payload;
            if (fin) {
                push({Event::Kind::Message, std::move(message)});
                message.clear();
            }
        }
    }

    void acceptLoop() {
        while (!stopping) {
            fd_set set;
            FD_ZERO(&set);
            FD_SET(listener, &set);
            timeval timeout{0, 200000};
            int ready = select(0, &set, nullptr, nullptr, &timeout);
            if (ready <= 0) continue;
            SOCKET client = accept(listener, nullptr, nullptr);
            if (client == INVALID_SOCKET) continue;
            std::lock_guard lock(threadsMutex);
            connectionThreads.emplace_back([this, client] { serveConnection(client); });
        }
    }
};

Inspector::Inspector() = default;

Inspector::~Inspector() {
    if (!impl_) return;
    Impl& d = *impl_;
    d.stopping = true;
    d.cv.notify_all();
    {
        std::lock_guard lock(d.sendMutex);
        if (d.activeClient != INVALID_SOCKET) shutdown(d.activeClient, SD_BOTH);
    }
    if (d.acceptThread.joinable()) d.acceptThread.join();
    if (d.listener != INVALID_SOCKET) closesocket(d.listener);
    {
        std::lock_guard lock(d.threadsMutex);
        for (std::thread& t : d.connectionThreads) {
            if (t.joinable()) t.join();
        }
    }
    d.session.reset();
    d.inspector.reset();
    WSACleanup();
}

std::unique_ptr<Inspector> Inspector::create(v8::Isolate* isolate, int port, const std::string& title, const std::string& pageUrl) {
    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
        log::error(err::SCRIPT_2, "script", "inspector: WSAStartup failed");
        return nullptr;
    }
    SOCKET listener = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(static_cast<u_short>(port));
    inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);
    if (listener == INVALID_SOCKET || bind(listener, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0 || listen(listener, 4) != 0) {
        log::error(err::SCRIPT_2, "script", "inspector: cannot listen on 127.0.0.1:{} (is another process using it?)", port);
        if (listener != INVALID_SOCKET) closesocket(listener);
        WSACleanup();
        return nullptr;
    }
    std::unique_ptr<Inspector> self(new Inspector());
    self->impl_ = std::make_unique<Impl>();
    Impl& d = *self->impl_;
    d.isolate = isolate;
    d.port = port;
    d.title = title;
    d.pageUrl = pageUrl;
    d.targetId = std::format("nova-{:08x}", static_cast<uint32_t>(GetTickCount64()));
    d.listener = listener;
    d.inspector = v8_inspector::V8Inspector::create(isolate, &d);
    d.acceptThread = std::thread([&d] { d.acceptLoop(); });
    log::info("script", "inspector listening on 127.0.0.1:{} (attach a Node.js debugger to this port; see docs/architecture/script.md)", port);
    return self;
}

void Inspector::contextCreated(v8::Local<v8::Context> context) {
    std::u16string name = u"nova script";
    v8_inspector::V8ContextInfo info(context, kContextGroup, StringView(reinterpret_cast<const uint16_t*>(name.data()), name.size()));
    impl_->inspector->contextCreated(info);
}

void Inspector::contextDestroyed(v8::Local<v8::Context> context) { impl_->inspector->contextDestroyed(context); }

void Inspector::pump() { impl_->drain(); }

int Inspector::port() const { return impl_->port; }

}  // namespace nova::script
