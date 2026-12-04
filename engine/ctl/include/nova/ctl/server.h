#pragma once

// Real-time control protocol server (PLAN section 8.3): JSON-RPC 2.0 over the Windows named pipe \\.\pipe\nova-<pid>,
// one JSON object per line. A background thread owns the pipe and the framing; requests are handed to the game thread
// through poll(), and the connection thread waits until the game thread answers (immediately or a few frames later).

#include <cstdint>
#include <filesystem>
#include <functional>
#include <memory>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova::ctl {

struct Request {
    std::string method;
    std::string paramsJson = "null";   // the `params` member as JSON text ("null" when absent)
    /// Completes the request; callable from any thread, once. `resultJson` is a JSON value.
    std::function<void(std::string resultJson)> respond;
    /// Completes the request with a JSON-RPC error: a code (-32601 unknown method, -32602 bad params, -32000 failed),
    /// a message and an optional NV-xxx-nnnn engine code.
    std::function<void(int code, std::string message, std::string nvCode)> fail;
};

class Server {
public:
    /// Starts listening on \\.\pipe\nova-<pid> and writes <novaDir>/ctl.json {"pipe":..., "pid":...}.
    static Result<std::unique_ptr<Server>> start(const std::filesystem::path& novaDir);
    ~Server();
    Server(const Server&) = delete;
    Server& operator=(const Server&) = delete;

    /// Requests received since the last call (game thread).
    std::vector<Request> poll();

    const std::string& pipeName() const;

    struct Impl;

private:
    Server();
    std::unique_ptr<Impl> impl_;
};

}  // namespace nova::ctl
