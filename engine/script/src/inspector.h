#pragma once

// V8 Inspector over the Chrome DevTools protocol (PLAN P2-10): `nova run <project> inspect=9229` listens on
// 127.0.0.1:<port>, answers the HTTP discovery endpoints VS Code and Chrome use (/json/version, /json/list) and speaks
// CDP over a WebSocket. The network thread only moves bytes; every V8 call happens on the game thread in pump(), or
// inside runMessageLoopOnPause while a breakpoint holds the game thread.

#include <v8.h>

#include <memory>
#include <string>

namespace nova::script {

class Inspector {
public:
    /// Starts listening. Returns null (and logs why) when the port cannot be bound.
    static std::unique_ptr<Inspector> create(v8::Isolate* isolate, int port, const std::string& title, const std::string& pageUrl);
    ~Inspector();
    Inspector(const Inspector&) = delete;
    Inspector& operator=(const Inspector&) = delete;

    /// Tells the debugger about a new script context (call after every hot reload) / about a discarded one.
    void contextCreated(v8::Local<v8::Context> context);
    void contextDestroyed(v8::Local<v8::Context> context);

    /// Game thread, once per frame: connects and disconnects sessions and dispatches queued protocol messages.
    void pump();

    int port() const;

    struct Impl;

private:
    Inspector();
    std::unique_ptr<Impl> impl_;
};

}  // namespace nova::script
