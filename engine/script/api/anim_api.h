#pragma once

// Native animation API as seen by scripts (see gpu_api.h for the annotation rules). Types are in nova/anim/anim.h.

#include <cstdint>
#include <span>
#include <string>
#include <vector>

#include "nova/anim/anim.h"
#include "nova/core/result.h"

namespace nova::script::api {

// @fn
/// Creates a skeleton (the node hierarchy of a model with its rest pose) and returns its handle.
Result<uint32_t> animCreateSkeleton(const anim::SkeletonDesc& desc);

// @fn
/// Creates a clip for a skeleton from keyframe channels.
Result<uint32_t> animCreateClip(uint32_t skeleton, const anim::ClipDesc& desc);

// @fn
/// Defines a skin: the node index of each joint and the inverse bind matrices (16 floats per joint, column-major).
Result<uint32_t> animCreateSkin(uint32_t skeleton, const std::vector<uint32_t>& jointNodes, const std::vector<float>& inverseBind);

// @fn
/// Creates an animation instance (the current pose of one character) of a skeleton.
Result<uint32_t> animCreateInstance(uint32_t skeleton);

// @fn
/// Destroys an instance.
Result<void> animDestroyInstance(uint32_t instance);

// @fn
/// Destroys a skeleton with its clips, skins and instances.
Result<void> animDestroy(uint32_t skeleton);

// @fn
/// Poses an instance: applies the layers in order, then the IK constraints, then computes the model matrices.
Result<void> animEvaluate(uint32_t instance, const std::vector<anim::AnimLayer>& layers, const std::vector<anim::TwoBoneIk>& ik);

// @fn
/// Writes the skin matrices of `skin` (16 float32 per joint) into `out`; returns the joint count.
Result<uint32_t> animReadSkin(uint32_t instance, uint32_t skin, std::span<uint8_t> out);

// @fn
/// Writes the model-space matrices of all nodes (16 float32 each) into `out`; returns the node count.
Result<uint32_t> animReadModel(uint32_t instance, std::span<uint8_t> out);

// @fn
/// Writes the local pose of all nodes (10 float32 each: translation xyz, rotation xyzw, scale xyz) into `out`; returns the node count.
Result<uint32_t> animReadLocal(uint32_t instance, std::span<uint8_t> out);

// @fn
/// Replaces the local pose of all nodes (10 float32 each, see animReadLocal) and recomputes the model matrices.
Result<void> animWriteLocal(uint32_t instance, std::span<const uint8_t> data);

// @fn
/// Morph target weights of a node after the last evaluation (empty when no clip animates them).
Result<std::vector<float>> animMorphWeights(uint32_t instance, uint32_t node);

// @fn
/// Index of the node called `name` in the skeleton, or 4294967295 when there is none.
Result<uint32_t> animNodeIndex(uint32_t skeleton, const std::string& name);

// @fn
/// Length of a clip in seconds.
Result<double> animClipDuration(uint32_t clip);

}  // namespace nova::script::api
