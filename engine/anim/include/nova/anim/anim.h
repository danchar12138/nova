#pragma once

// Skeletal animation runtime (PLAN section 12.9, ADR 0009): skeletons, sampled clips, layered blending (blend, override with a joint
// mask, additive), morph target weights, two-bone IK, and skin matrices for GPU skinning. Game thread only. Structs marked
// `// @struct` are the script-visible types (tools/bindgen).

#include <array>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova::anim {

// @struct
struct SkeletonDesc {
    std::vector<std::string> names;         // one per node
    std::vector<int32_t> parents;           // parent node index, -1 for roots; any order
    std::vector<float> rest;                // 10 floats per node: translation xyz, rotation xyzw, scale xyz (local rest pose)
};

// @struct
struct ClipChannel {
    uint32_t node = 0;
    std::string path;                       // translation | rotation | scale | weights
    bool step = false;                      // hold the value until the next key instead of interpolating
    std::vector<float> times;               // seconds, ascending
    std::vector<float> values;              // 3 (translation, scale), 4 (rotation) or the target count (weights) floats per key
};

// @struct
struct ClipDesc {
    std::string name;
    double duration = 0.0;                  // seconds
    std::vector<ClipChannel> channels;
};

// @struct
struct AnimLayer {
    uint32_t clip = 0;
    double time = 0.0;                      // seconds into the clip (the caller handles looping)
    float weight = 1.0f;
    std::string mode = "blend";             // blend (weighted average with the other blend layers) | override | additive
    int32_t maskRoot = -1;                  // override and additive: apply only to this node and its descendants; -1 = all
};

// @struct
struct TwoBoneIk {
    uint32_t root = 0;                      // node indices of the three joints (shoulder, elbow, wrist; hip, knee, ankle)
    uint32_t mid = 0;
    uint32_t end = 0;
    std::array<float, 3> target = {0.0f, 0.0f, 0.0f};   // where the end joint should be, model space, metres
    std::array<float, 3> pole = {0.0f, 0.0f, 1.0f};     // the elbow or knee bends toward this point (model space)
    float weight = 1.0f;                    // 0..1
};

class Animator {
public:
    Animator();
    ~Animator();
    Animator(const Animator&) = delete;
    Animator& operator=(const Animator&) = delete;

    Result<uint32_t> createSkeleton(const SkeletonDesc& desc);
    Result<uint32_t> createClip(uint32_t skeleton, const ClipDesc& desc);
    /// Defines a skin of `skeleton`: the node index of each joint and its inverse bind matrix (16 floats, column-major).
    Result<uint32_t> createSkin(uint32_t skeleton, const std::vector<uint32_t>& jointNodes, const std::vector<float>& inverseBind);
    Result<uint32_t> createInstance(uint32_t skeleton);
    Result<void> destroyInstance(uint32_t instance);
    Result<void> destroy(uint32_t skeleton);   // skeleton with its clips, skins and instances

    /// Poses the instance: applies the layers in order, then the IK constraints, then computes the model matrices.
    Result<void> evaluate(uint32_t instance, const std::vector<AnimLayer>& layers, const std::vector<TwoBoneIk>& ik);
    /// Skin matrices (model matrix of each joint times its inverse bind matrix), 16 floats per joint, column-major, into `out`.
    Result<uint32_t> readSkin(uint32_t instance, uint32_t skin, float* out, size_t capacityFloats) const;
    /// Model matrices of all nodes (16 floats each, column-major) into `out`.
    Result<uint32_t> readModel(uint32_t instance, float* out, size_t capacityFloats) const;
    /// Local pose of every node (10 floats: translation xyz, rotation xyzw, scale xyz) into `out`.
    Result<uint32_t> readLocal(uint32_t instance, float* out, size_t capacityFloats) const;
    /// Replaces the local pose of every node (10 floats each, rotations are normalised) and recomputes the model matrices: the way scripts apply
    /// full-body IK, inertialisation or physics blending on top of the pose `evaluate` made.
    Result<void> writeLocal(uint32_t instance, const float* in, size_t floats);
    /// Morph target weights of node `node` after the last evaluate (empty when no clip animates it).
    Result<std::vector<float>> morphWeights(uint32_t instance, uint32_t node) const;
    Result<uint32_t> nodeIndex(uint32_t skeleton, const std::string& name) const;   // UINT32_MAX when there is no such node
    Result<double> clipDuration(uint32_t clip) const;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace nova::anim
