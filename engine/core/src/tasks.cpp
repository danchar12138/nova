#include "nova/core/tasks.h"

#include <algorithm>
#include <thread>

#include "TaskScheduler.h"
#include "nova/core/profile.h"

namespace nova {

struct TaskSystem::Impl {
    enki::TaskScheduler scheduler;
    bool running = false;
};

TaskSystem::TaskSystem() : impl_(std::make_unique<Impl>()) {}

TaskSystem::~TaskSystem() {
    shutdown();
}

void TaskSystem::init(uint32_t threadCount) {
    if (impl_->running) {
        return;
    }
    if (threadCount == 0) {
        uint32_t hardware = std::max(1u, std::thread::hardware_concurrency());
        threadCount = hardware > 2 ? hardware - 2 : 1;
    }
    impl_->scheduler.Initialize(threadCount);
    impl_->running = true;
}

void TaskSystem::shutdown() {
    if (impl_ && impl_->running) {
        impl_->scheduler.WaitforAllAndShutdown();
        impl_->running = false;
    }
}

uint32_t TaskSystem::threadCount() const {
    return impl_->running ? impl_->scheduler.GetNumTaskThreads() : 0;
}

void TaskSystem::parallelFor(uint32_t count, uint32_t minGrain,
                             const std::function<void(uint32_t begin, uint32_t end)>& body) {
    NOVA_ZONE("parallelFor");
    if (count == 0) {
        return;
    }
    if (!impl_->running || count <= minGrain) {
        body(0, count);
        return;
    }
    enki::TaskSet task(count, [&body](enki::TaskSetPartition range, uint32_t /*thread*/) {
        body(range.start, range.end);
    });
    task.m_MinRange = std::max(1u, minGrain);
    impl_->scheduler.AddTaskSetToPipe(&task);
    impl_->scheduler.WaitforTask(&task);
}

}  // namespace nova
