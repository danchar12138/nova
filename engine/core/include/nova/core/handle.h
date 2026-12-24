#pragma once

// Generational handles. Script code and other long-lived references hold a Handle, never a
// pointer: a stale handle fails validation instead of dereferencing freed memory.

#include <cstdint>
#include <utility>
#include <vector>

namespace nova {

/// 64-bit handle: 32-bit slot index and 32-bit generation. The zero value is the invalid handle.
template <class Tag>
struct Handle {
    uint32_t index = 0;       // slot index + 1 (0 means invalid)
    uint32_t generation = 0;

    constexpr bool valid() const { return index != 0; }
    constexpr uint64_t bits() const { return (static_cast<uint64_t>(generation) << 32) | index; }
    static constexpr Handle fromBits(uint64_t bits) {
        return Handle{static_cast<uint32_t>(bits & 0xffffffffu), static_cast<uint32_t>(bits >> 32)};
    }
    friend constexpr bool operator==(Handle a, Handle b) { return a.index == b.index && a.generation == b.generation; }
};

/// Owns objects and hands out handles. Not thread-safe: use from one thread or guard externally.
template <class T, class Tag>
class HandleTable {
public:
    using HandleType = Handle<Tag>;

    HandleType create(T value) {
        uint32_t slot;
        if (!free_.empty()) {
            slot = free_.back();
            free_.pop_back();
        } else {
            slot = static_cast<uint32_t>(slots_.size());
            slots_.emplace_back();
        }
        Slot& s = slots_[slot];
        s.value = std::move(value);
        s.alive = true;
        ++liveCount_;
        return HandleType{slot + 1, s.generation};
    }

    /// Returns nullptr if the handle is invalid or stale.
    T* get(HandleType handle) {
        Slot* s = find(handle);
        return s ? &s->value : nullptr;
    }
    const T* get(HandleType handle) const { return const_cast<HandleTable*>(this)->get(handle); }

    /// Destroys the object. Returns false if the handle was invalid or already stale.
    bool destroy(HandleType handle) {
        Slot* s = find(handle);
        if (!s) {
            return false;
        }
        s->value = T{};
        s->alive = false;
        ++s->generation;  // invalidates every outstanding copy of the handle
        free_.push_back(handle.index - 1);
        --liveCount_;
        return true;
    }

    /// Drop live objects without making old handles valid on the next allocation.
    void clear() {
        for (uint32_t i = 0; i < slots_.size(); ++i) {
            if (slots_[i].alive)
                destroy({i + 1, slots_[i].generation});
        }
    }

    size_t liveCount() const { return liveCount_; }

private:
    struct Slot {
        T value{};
        uint32_t generation = 1;
        bool alive = false;
    };

    Slot* find(HandleType handle) {
        if (!handle.valid() || handle.index > slots_.size()) {
            return nullptr;
        }
        Slot& s = slots_[handle.index - 1];
        return (s.alive && s.generation == handle.generation) ? &s : nullptr;
    }

    std::vector<Slot> slots_;
    std::vector<uint32_t> free_;
    size_t liveCount_ = 0;
};

}  // namespace nova
