#pragma once

// Task system on top of enkiTS (PLAN section 3.4): worker threads shared by culling, skinning, physics, recording, ...

#include <cstdint>
#include <functional>
#include <memory>

namespace nova {

class TaskSystem {
public:
    TaskSystem();
    ~TaskSystem();
    TaskSystem(const TaskSystem&) = delete;
    TaskSystem& operator=(const TaskSystem&) = delete;

    /// Starts the workers. threadCount 0 picks "logical cores - 2" (the game and render threads), at least 1.
    /// The calling thread also participates while it waits in parallelFor.
    void init(uint32_t threadCount = 0);
    void shutdown();

    /// Number of threads that execute tasks, including the calling thread.
    uint32_t threadCount() const;

    /// Runs body(begin, end) over [0, count) split into ranges of at least minGrain items, and waits for completion.
    void parallelFor(uint32_t count, uint32_t minGrain, const std::function<void(uint32_t begin, uint32_t end)>& body);

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace nova
