// Implementations of the native animation API declared in api/anim_api.h.

#include "../api/anim_api.h"

#include <algorithm>
#include <cstring>

#include "host_internal.h"

namespace nova::script::api {
namespace {
anim::Animator& animator() {
    static anim::Animator instance;
    return instance;
}
}  // namespace

Result<uint32_t> animCreateSkeleton(const anim::SkeletonDesc& desc) { return animator().createSkeleton(desc); }
Result<uint32_t> animCreateClip(uint32_t skeleton, const anim::ClipDesc& desc) { return animator().createClip(skeleton, desc); }
Result<uint32_t> animCreateSkin(uint32_t skeleton, const std::vector<uint32_t>& jointNodes, const std::vector<float>& inverseBind) { return animator().createSkin(skeleton, jointNodes, inverseBind); }
Result<uint32_t> animCreateInstance(uint32_t skeleton) { return animator().createInstance(skeleton); }
Result<void> animDestroyInstance(uint32_t instance) { return animator().destroyInstance(instance); }
Result<void> animDestroy(uint32_t skeleton) { return animator().destroy(skeleton); }
Result<void> animEvaluate(uint32_t instance, const std::vector<anim::AnimLayer>& layers, const std::vector<anim::TwoBoneIk>& ik) { return animator().evaluate(instance, layers, ik); }

Result<uint32_t> animReadSkin(uint32_t instance, uint32_t skin, std::span<uint8_t> out) {
    // The span may be unaligned; the matrices are written through a float view of a 4-byte aligned scratch copy.
    std::vector<float> scratch(out.size() / 4);
    auto r = animator().readSkin(instance, skin, scratch.data(), scratch.size());
    if (!r) return r;
    std::memcpy(out.data(), scratch.data(), std::min<size_t>(out.size(), static_cast<size_t>(r.value()) * 64));
    return r;
}

Result<uint32_t> animReadModel(uint32_t instance, std::span<uint8_t> out) {
    std::vector<float> scratch(out.size() / 4);
    auto r = animator().readModel(instance, scratch.data(), scratch.size());
    if (!r) return r;
    std::memcpy(out.data(), scratch.data(), std::min<size_t>(out.size(), static_cast<size_t>(r.value()) * 64));
    return r;
}

Result<uint32_t> animReadLocal(uint32_t instance, std::span<uint8_t> out) {
    std::vector<float> scratch(out.size() / 4);
    auto r = animator().readLocal(instance, scratch.data(), scratch.size());
    if (!r) return r;
    std::memcpy(out.data(), scratch.data(), std::min<size_t>(out.size(), static_cast<size_t>(r.value()) * 40));
    return r;
}

Result<void> animWriteLocal(uint32_t instance, std::span<const uint8_t> data) {
    std::vector<float> scratch(data.size() / 4);
    std::memcpy(scratch.data(), data.data(), scratch.size() * 4);
    return animator().writeLocal(instance, scratch.data(), scratch.size());
}

Result<std::vector<float>> animMorphWeights(uint32_t instance, uint32_t node) { return animator().morphWeights(instance, node); }
Result<uint32_t> animNodeIndex(uint32_t skeleton, const std::string& name) { return animator().nodeIndex(skeleton, name); }
Result<double> animClipDuration(uint32_t clip) { return animator().clipDuration(clip); }

}  // namespace nova::script::api
