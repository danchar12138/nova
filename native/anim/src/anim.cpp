// Skeletal animation runtime (see anim.h).

#include "nova/anim/anim.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <format>
#include <map>

namespace nova::anim {
namespace {

struct V3 {
    float x = 0, y = 0, z = 0;
};
struct Q4 {
    float x = 0, y = 0, z = 0, w = 1;
};
struct Pose {   // local TRS of one node
    V3 t;
    Q4 r;
    V3 s{1, 1, 1};
};
using Mat = std::array<float, 16>;   // column-major

V3 operator+(V3 a, V3 b) { return {a.x + b.x, a.y + b.y, a.z + b.z}; }
V3 operator-(V3 a, V3 b) { return {a.x - b.x, a.y - b.y, a.z - b.z}; }
V3 operator*(V3 a, float k) { return {a.x * k, a.y * k, a.z * k}; }
float dot(V3 a, V3 b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
V3 cross(V3 a, V3 b) { return {a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x}; }
float len(V3 a) { return std::sqrt(dot(a, a)); }
V3 norm(V3 a) {
    const float l = len(a);
    return l > 1e-12f ? a * (1.0f / l) : V3{0, 1, 0};
}
V3 lerp(V3 a, V3 b, float t) { return a + (b - a) * t; }

Q4 qmul(Q4 a, Q4 b) {
    return {a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y, a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x, a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
            a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z};
}
Q4 qconj(Q4 a) { return {-a.x, -a.y, -a.z, a.w}; }
Q4 qnorm(Q4 a) {
    const float l = std::sqrt(a.x * a.x + a.y * a.y + a.z * a.z + a.w * a.w);
    return l > 1e-12f ? Q4{a.x / l, a.y / l, a.z / l, a.w / l} : Q4{};
}
float qdot(Q4 a, Q4 b) { return a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w; }
Q4 nlerp(Q4 a, Q4 b, float t) {
    if (qdot(a, b) < 0.0f) b = {-b.x, -b.y, -b.z, -b.w};
    return qnorm({a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t, a.w + (b.w - a.w) * t});
}
Q4 slerp(Q4 a, Q4 b, float t) {
    float d = qdot(a, b);
    if (d < 0.0f) {
        b = {-b.x, -b.y, -b.z, -b.w};
        d = -d;
    }
    if (d > 0.9995f) return nlerp(a, b, t);
    const float theta = std::acos(std::clamp(d, -1.0f, 1.0f));
    const float s = std::sin(theta);
    const float wa = std::sin((1.0f - t) * theta) / s, wb = std::sin(t * theta) / s;
    return qnorm({a.x * wa + b.x * wb, a.y * wa + b.y * wb, a.z * wa + b.z * wb, a.w * wa + b.w * wb});
}
V3 rotate(Q4 q, V3 v) {
    const V3 u{q.x, q.y, q.z};
    const V3 t = cross(u, v) * 2.0f;
    return v + t * q.w + cross(u, t);
}
Q4 fromTo(V3 a, V3 b) {   // shortest rotation taking direction a to direction b
    a = norm(a);
    b = norm(b);
    const float d = dot(a, b);
    if (d < -0.999999f) {
        V3 axis = cross(V3{1, 0, 0}, a);
        if (len(axis) < 1e-4f) axis = cross(V3{0, 1, 0}, a);
        axis = norm(axis);
        return {axis.x, axis.y, axis.z, 0.0f};
    }
    const V3 c = cross(a, b);
    return qnorm({c.x, c.y, c.z, 1.0f + d});
}

Mat compose(const Pose& p) {
    const float x = p.r.x, y = p.r.y, z = p.r.z, w = p.r.w;
    Mat m{};
    m[0] = (1 - 2 * (y * y + z * z)) * p.s.x; m[1] = 2 * (x * y + z * w) * p.s.x; m[2] = 2 * (x * z - y * w) * p.s.x;
    m[4] = 2 * (x * y - z * w) * p.s.y; m[5] = (1 - 2 * (x * x + z * z)) * p.s.y; m[6] = 2 * (y * z + x * w) * p.s.y;
    m[8] = 2 * (x * z + y * w) * p.s.z; m[9] = 2 * (y * z - x * w) * p.s.z; m[10] = (1 - 2 * (x * x + y * y)) * p.s.z;
    m[12] = p.t.x; m[13] = p.t.y; m[14] = p.t.z; m[15] = 1;
    return m;
}
Mat mul(const Mat& a, const Mat& b) {
    Mat r{};
    for (int c = 0; c < 4; ++c) {
        for (int row = 0; row < 4; ++row) {
            float s = 0;
            for (int k = 0; k < 4; ++k) s += a[k * 4 + row] * b[c * 4 + k];
            r[c * 4 + row] = s;
        }
    }
    return r;
}
V3 position(const Mat& m) { return {m[12], m[13], m[14]}; }
/// Rotation of a model matrix (scale removed).
Q4 rotationOf(const Mat& m) {
    V3 c0 = norm({m[0], m[1], m[2]}), c1 = norm({m[4], m[5], m[6]}), c2 = norm({m[8], m[9], m[10]});
    const float tr = c0.x + c1.y + c2.z;
    Q4 q;
    if (tr > 0) {
        const float s = std::sqrt(tr + 1.0f) * 2;
        q = {(c1.z - c2.y) / s, (c2.x - c0.z) / s, (c0.y - c1.x) / s, 0.25f * s};
    } else if (c0.x > c1.y && c0.x > c2.z) {
        const float s = std::sqrt(1.0f + c0.x - c1.y - c2.z) * 2;
        q = {0.25f * s, (c1.x + c0.y) / s, (c2.x + c0.z) / s, (c1.z - c2.y) / s};
    } else if (c1.y > c2.z) {
        const float s = std::sqrt(1.0f + c1.y - c0.x - c2.z) * 2;
        q = {(c1.x + c0.y) / s, 0.25f * s, (c2.y + c1.z) / s, (c2.x - c0.z) / s};
    } else {
        const float s = std::sqrt(1.0f + c2.z - c0.x - c1.y) * 2;
        q = {(c2.x + c0.z) / s, (c2.y + c1.z) / s, 0.25f * s, (c0.y - c1.x) / s};
    }
    return qnorm(q);
}

struct Track {
    std::vector<float> times, values;
    uint32_t comps = 3;
    bool step = false;
};

/// Samples a track at `t` into `out` (comps floats).
void sampleTrack(const Track& tr, double t, float* out, bool isRotation) {
    const size_t n = tr.times.size();
    // Compare and search on the same clock. A double just below the final float key
    // (e.g. 0.6 seconds) can round up to it, putting upper_bound past the last sample.
    const float keyTime = static_cast<float>(t);
    if (n == 1 || keyTime <= tr.times.front()) {
        std::copy(tr.values.begin(), tr.values.begin() + tr.comps, out);
        return;
    }
    if (keyTime >= tr.times.back()) {
        std::copy(tr.values.end() - tr.comps, tr.values.end(), out);
        return;
    }
    const size_t hi =
        static_cast<size_t>(std::upper_bound(tr.times.begin(), tr.times.end(), keyTime) - tr.times.begin());
    const size_t lo = hi - 1;
    const float* a = &tr.values[lo * tr.comps];
    const float* b = &tr.values[hi * tr.comps];
    if (tr.step) {
        std::copy(a, a + tr.comps, out);
        return;
    }
    const float span = tr.times[hi] - tr.times[lo];
    const float u = span > 1e-9f ? (keyTime - tr.times[lo]) / span : 0.0f;
    if (isRotation) {
        const Q4 q = slerp({a[0], a[1], a[2], a[3]}, {b[0], b[1], b[2], b[3]}, u);
        out[0] = q.x; out[1] = q.y; out[2] = q.z; out[3] = q.w;
    } else {
        for (uint32_t c = 0; c < tr.comps; ++c) out[c] = a[c] + (b[c] - a[c]) * u;
    }
}

}  // namespace

struct Animator::Impl {
    struct Skeleton {
        std::vector<std::string> names;
        std::vector<int32_t> parents;
        std::vector<uint32_t> order;   // parents before children
        std::vector<Pose> rest;
        std::vector<std::vector<uint32_t>> children;
    };
    struct Clip {
        uint32_t skeleton = 0;
        double duration = 0;
        std::vector<std::array<int, 4>> trackOf;   // per node: translation, rotation, scale, weights track index or -1
        std::vector<Track> tracks;
    };
    struct Skin {
        uint32_t skeleton = 0;
        std::vector<uint32_t> joints;
        std::vector<float> inverseBind;
    };
    struct Instance {
        uint32_t skeleton = 0;
        std::vector<Pose> local;
        std::vector<Mat> model;
        std::vector<std::vector<float>> weights;   // morph weights per node
    };

    std::map<uint32_t, Skeleton> skeletons;
    std::map<uint32_t, Clip> clips;
    std::map<uint32_t, Skin> skins;
    std::map<uint32_t, Instance> instances;
    uint32_t next = 1;

    /// True when `node` is `root` or below it.
    static bool under(const Skeleton& sk, uint32_t node, int32_t root) {
        if (root < 0) return true;
        for (int32_t n = static_cast<int32_t>(node); n >= 0; n = sk.parents[static_cast<size_t>(n)]) {
            if (n == root) return true;
        }
        return false;
    }

    static void computeModel(const Skeleton& sk, Instance& inst) {
        for (uint32_t n : sk.order) {
            const Mat l = compose(inst.local[n]);
            const int32_t p = sk.parents[n];
            inst.model[n] = p >= 0 ? mul(inst.model[static_cast<size_t>(p)], l) : l;
        }
    }
};

Animator::Animator() : impl_(std::make_unique<Impl>()) {}
Animator::~Animator() = default;

Result<uint32_t> Animator::createSkeleton(const SkeletonDesc& desc) {
    const size_t n = desc.names.size();
    if (n == 0 || desc.parents.size() != n || desc.rest.size() != n * 10) {
        return makeError(err::ANIM_1, "SkeletonDesc needs names, parents (one per node) and rest (10 floats per node)");
    }
    Impl::Skeleton sk;
    sk.names = desc.names;
    sk.parents = desc.parents;
    sk.children.resize(n);
    for (size_t i = 0; i < n; ++i) {
        const int32_t p = desc.parents[i];
        if (p >= static_cast<int32_t>(n) || p == static_cast<int32_t>(i)) return makeError(err::ANIM_1, std::format("node {} has an invalid parent {}", i, p));
        if (p >= 0) sk.children[static_cast<size_t>(p)].push_back(static_cast<uint32_t>(i));
        const float* r = &desc.rest[i * 10];
        sk.rest.push_back({{r[0], r[1], r[2]}, qnorm({r[3], r[4], r[5], r[6]}), {r[7], r[8], r[9]}});
    }
    // Parents before children (breadth first from the roots); a cycle leaves nodes unvisited.
    std::vector<uint32_t> queue;
    for (size_t i = 0; i < n; ++i) {
        if (desc.parents[i] < 0) queue.push_back(static_cast<uint32_t>(i));
    }
    for (size_t h = 0; h < queue.size(); ++h) {
        for (uint32_t c : sk.children[queue[h]]) queue.push_back(c);
    }
    if (queue.size() != n) return makeError(err::ANIM_1, "the skeleton hierarchy has a cycle");
    sk.order = std::move(queue);
    const uint32_t id = impl_->next++;
    impl_->skeletons[id] = std::move(sk);
    return id;
}

Result<uint32_t> Animator::createClip(uint32_t skeleton, const ClipDesc& desc) {
    auto it = impl_->skeletons.find(skeleton);
    if (it == impl_->skeletons.end()) return makeError(err::HANDLE_1, std::format("skeleton {} does not exist", skeleton));
    const size_t n = it->second.names.size();
    Impl::Clip clip;
    clip.skeleton = skeleton;
    clip.duration = desc.duration;
    clip.trackOf.assign(n, {-1, -1, -1, -1});
    for (const ClipChannel& ch : desc.channels) {
        if (ch.node >= n) return makeError(err::ANIM_1, std::format("clip '{}': channel targets node {} but the skeleton has {} nodes", desc.name, ch.node, n));
        int slot = ch.path == "translation" ? 0 : ch.path == "rotation" ? 1 : ch.path == "scale" ? 2 : ch.path == "weights" ? 3 : -1;
        if (slot < 0) return makeError(err::ANIM_1, "clip channel path must be translation, rotation, scale or weights, got '" + ch.path + "'");
        Track tr;
        if (ch.times.empty() || !std::is_sorted(ch.times.begin(), ch.times.end()) ||
            !std::all_of(ch.times.begin(), ch.times.end(), [](float key) { return std::isfinite(key); }))
            return makeError(err::ANIM_1,
                             std::format("clip '{}': expected nonempty ascending finite key times", desc.name));
        tr.times = ch.times;
        tr.values = ch.values;
        tr.step = ch.step;
        tr.comps = slot == 1 ? 4 : slot == 3 ? static_cast<uint32_t>(ch.values.size() / ch.times.size()) : 3;
        if (tr.comps == 0 || ch.values.size() != ch.times.size() * tr.comps) {
            return makeError(err::ANIM_1, std::format("clip '{}': channel for node {} ({}) has {} values for {} keys", desc.name, ch.node, ch.path, ch.values.size(), ch.times.size()));
        }
        clip.trackOf[ch.node][static_cast<size_t>(slot)] = static_cast<int>(clip.tracks.size());
        clip.tracks.push_back(std::move(tr));
    }
    const uint32_t id = impl_->next++;
    impl_->clips[id] = std::move(clip);
    return id;
}

Result<uint32_t> Animator::createSkin(uint32_t skeleton, const std::vector<uint32_t>& jointNodes, const std::vector<float>& inverseBind) {
    auto it = impl_->skeletons.find(skeleton);
    if (it == impl_->skeletons.end()) return makeError(err::HANDLE_1, std::format("skeleton {} does not exist", skeleton));
    if (inverseBind.size() != jointNodes.size() * 16) return makeError(err::ANIM_1, "createSkin: inverseBind needs 16 floats per joint");
    for (uint32_t j : jointNodes) {
        if (j >= it->second.names.size()) return makeError(err::ANIM_1, std::format("createSkin: joint node {} does not exist", j));
    }
    Impl::Skin s;
    s.skeleton = skeleton;
    s.joints = jointNodes;
    s.inverseBind = inverseBind;
    const uint32_t id = impl_->next++;
    impl_->skins[id] = std::move(s);
    return id;
}

Result<uint32_t> Animator::createInstance(uint32_t skeleton) {
    auto it = impl_->skeletons.find(skeleton);
    if (it == impl_->skeletons.end()) return makeError(err::HANDLE_1, std::format("skeleton {} does not exist", skeleton));
    Impl::Instance inst;
    inst.skeleton = skeleton;
    inst.local = it->second.rest;
    inst.model.resize(inst.local.size());
    inst.weights.resize(inst.local.size());
    Impl::computeModel(it->second, inst);
    const uint32_t id = impl_->next++;
    impl_->instances[id] = std::move(inst);
    return id;
}

Result<void> Animator::destroyInstance(uint32_t instance) {
    if (!impl_->instances.erase(instance)) return makeError(err::HANDLE_1, std::format("animation instance {} does not exist", instance));
    return {};
}

Result<void> Animator::destroy(uint32_t skeleton) {
    if (!impl_->skeletons.erase(skeleton)) return makeError(err::HANDLE_1, std::format("skeleton {} does not exist", skeleton));
    auto drop = [&](auto& map) {
        for (auto it = map.begin(); it != map.end();) it = it->second.skeleton == skeleton ? map.erase(it) : std::next(it);
    };
    drop(impl_->clips);
    drop(impl_->skins);
    drop(impl_->instances);
    return {};
}

Result<void> Animator::evaluate(uint32_t instance, const std::vector<AnimLayer>& layers, const std::vector<TwoBoneIk>& ik) {
    auto ii = impl_->instances.find(instance);
    if (ii == impl_->instances.end()) return makeError(err::HANDLE_1, std::format("animation instance {} does not exist", instance));
    Impl::Instance& inst = ii->second;
    const Impl::Skeleton& sk = impl_->skeletons.at(inst.skeleton);
    const size_t n = sk.names.size();
    inst.local = sk.rest;
    for (auto& w : inst.weights) w.clear();
    float blendWeight = 0.0f;   // sum of the weights of the blend layers applied so far

    for (const AnimLayer& layer : layers) {
        if (!std::isfinite(layer.time))
            return makeError(err::ANIM_1, "animation layer time must be finite");
        auto ci = impl_->clips.find(layer.clip);
        if (ci == impl_->clips.end() || ci->second.skeleton != inst.skeleton) return makeError(err::HANDLE_1, std::format("animation clip {} does not exist for this skeleton", layer.clip));
        const Impl::Clip& clip = ci->second;
        const float w = std::clamp(layer.weight, 0.0f, 1.0f);
        const bool blend = layer.mode == "blend", additive = layer.mode == "additive";
        if (!blend && layer.mode != "override" && !additive) return makeError(err::ANIM_1, "AnimLayer.mode must be blend, override or additive, got '" + layer.mode + "'");
        if (w <= 0.0f) continue;
        const float blendT = blend ? w / (blendWeight + w) : 0.0f;
        for (size_t node = 0; node < n; ++node) {
            const float mask = (blend || Impl::under(sk, static_cast<uint32_t>(node), layer.maskRoot)) ? 1.0f : 0.0f;
            if (mask == 0.0f) continue;
            const auto& tracks = clip.trackOf[node];
            Pose& pose = inst.local[node];
            const Pose& rest = sk.rest[node];
            Pose sampled = rest;
            Pose reference = rest;   // additive layers are relative to the first key of the clip
            float tmp[4];
            if (tracks[0] >= 0) {
                sampleTrack(clip.tracks[static_cast<size_t>(tracks[0])], layer.time, tmp, false);
                sampled.t = {tmp[0], tmp[1], tmp[2]};
                if (additive) {
                    sampleTrack(clip.tracks[static_cast<size_t>(tracks[0])], 0.0, tmp, false);
                    reference.t = {tmp[0], tmp[1], tmp[2]};
                }
            }
            if (tracks[1] >= 0) {
                sampleTrack(clip.tracks[static_cast<size_t>(tracks[1])], layer.time, tmp, true);
                sampled.r = qnorm({tmp[0], tmp[1], tmp[2], tmp[3]});
                if (additive) {
                    sampleTrack(clip.tracks[static_cast<size_t>(tracks[1])], 0.0, tmp, true);
                    reference.r = qnorm({tmp[0], tmp[1], tmp[2], tmp[3]});
                }
            }
            if (tracks[2] >= 0) {
                sampleTrack(clip.tracks[static_cast<size_t>(tracks[2])], layer.time, tmp, false);
                sampled.s = {tmp[0], tmp[1], tmp[2]};
                if (additive) {
                    sampleTrack(clip.tracks[static_cast<size_t>(tracks[2])], 0.0, tmp, false);
                    reference.s = {tmp[0], tmp[1], tmp[2]};
                }
            }
            if (additive) {
                const float k = w * mask;
                pose.t = pose.t + (sampled.t - reference.t) * k;
                pose.r = qmul(nlerp(Q4{}, qmul(sampled.r, qconj(reference.r)), k), pose.r);
                pose.s = {pose.s.x * (1.0f + (sampled.s.x / std::max(reference.s.x, 1e-6f) - 1.0f) * k), pose.s.y * (1.0f + (sampled.s.y / std::max(reference.s.y, 1e-6f) - 1.0f) * k),
                          pose.s.z * (1.0f + (sampled.s.z / std::max(reference.s.z, 1e-6f) - 1.0f) * k)};
            } else {
                const float t = blend ? blendT : w * mask;
                pose.t = lerp(pose.t, sampled.t, t);
                pose.r = nlerp(pose.r, sampled.r, t);
                pose.s = lerp(pose.s, sampled.s, t);
            }
            if (tracks[3] >= 0) {
                const Track& wt = clip.tracks[static_cast<size_t>(tracks[3])];
                std::vector<float> sw(wt.comps, 0.0f);
                sampleTrack(wt, layer.time, sw.data(), false);
                std::vector<float>& dst = inst.weights[node];
                if (dst.size() != sw.size()) dst.assign(sw.size(), 0.0f);
                const float t = blend ? blendT : (additive ? w * mask : w * mask);
                for (size_t k = 0; k < sw.size(); ++k) dst[k] = additive ? dst[k] + sw[k] * t : dst[k] + (sw[k] - dst[k]) * t;
            }
        }
        if (blend) blendWeight += w;
    }

    Impl::computeModel(sk, inst);

    // Two-bone IK in model space: bend the chain so that the end joint reaches the target.
    for (const TwoBoneIk& c : ik) {
        if (c.root >= n || c.mid >= n || c.end >= n || sk.parents[c.mid] != static_cast<int32_t>(c.root) || sk.parents[c.end] != static_cast<int32_t>(c.mid)) {
            return makeError(err::ANIM_1, "TwoBoneIk: root, mid and end must be a parent-child chain of three joints");
        }
        const float weight = std::clamp(c.weight, 0.0f, 1.0f);
        if (weight <= 0.0f) continue;
        const V3 a = position(inst.model[c.root]), b = position(inst.model[c.mid]), e = position(inst.model[c.end]);
        const V3 target = lerp(e, V3{c.target[0], c.target[1], c.target[2]}, weight);
        const float l1 = len(b - a), l2 = len(e - b);
        if (l1 < 1e-5f || l2 < 1e-5f) continue;
        V3 toTarget = target - a;
        const float margin = std::min(1e-4f, 0.5f * std::min(l1, l2));
        const float dist = std::clamp(len(toTarget), std::abs(l1 - l2) + margin, l1 + l2 - margin);
        const V3 dir = norm(toTarget);
        // Elbow position: along dir by x, off-axis by h toward the pole.
        const float x = (l1 * l1 - l2 * l2 + dist * dist) / (2.0f * dist);
        const float h = std::sqrt(std::max(0.0f, l1 * l1 - x * x));
        V3 poleDir = V3{c.pole[0], c.pole[1], c.pole[2]} - a;
        poleDir = poleDir - dir * dot(poleDir, dir);
        if (len(poleDir) < 1e-5f) poleDir = (b - a) - dir * dot(b - a, dir);
        // A straight chain and collinear pole supply no bend plane. A fixed fallback (e.g. +Y) can itself be parallel.
        if (len(poleDir) < 1e-5f)
            poleDir = cross(dir, std::abs(dir.z) < 0.9f ? V3{0, 0, 1} : V3{1, 0, 0});
        poleDir = norm(poleDir);
        const V3 newB = a + dir * x + poleDir * h;
        const V3 newE = a + dir * dist;
        // Rotate the root joint so that a->b points to newB, then the mid joint so that b->e points to newE.
        const Q4 d1 = fromTo(b - a, newB - a);
        const Q4 rootModel = qmul(d1, rotationOf(inst.model[c.root]));
        const Q4 d2 = fromTo(rotate(d1, e - b), newE - newB);
        const Q4 midModel = qmul(d2, qmul(d1, rotationOf(inst.model[c.mid])));
        auto setLocalRotation = [&](uint32_t node, Q4 modelRot) {
            const int32_t p = sk.parents[node];
            const Q4 parentRot = p >= 0 ? rotationOf(inst.model[static_cast<size_t>(p)]) : Q4{};
            inst.local[node].r = nlerp(inst.local[node].r, qnorm(qmul(qconj(parentRot), modelRot)), 1.0f);
        };
        setLocalRotation(c.root, rootModel);
        // The mid joint's parent (the root) has the new rotation: recompute that part of the chain before the mid rotation is localised.
        inst.model[c.root] = [&] {
            Mat m = compose(inst.local[c.root]);
            const int32_t p = sk.parents[c.root];
            return p >= 0 ? mul(inst.model[static_cast<size_t>(p)], m) : m;
        }();
        setLocalRotation(c.mid, midModel);
        Impl::computeModel(sk, inst);
    }
    return {};
}

Result<uint32_t> Animator::readSkin(uint32_t instance, uint32_t skin, float* out, size_t capacityFloats) const {
    auto ii = impl_->instances.find(instance);
    auto si = impl_->skins.find(skin);
    if (ii == impl_->instances.end()) return makeError(err::HANDLE_1, std::format("animation instance {} does not exist", instance));
    if (si == impl_->skins.end() || si->second.skeleton != ii->second.skeleton) return makeError(err::HANDLE_1, std::format("skin {} does not exist for this skeleton", skin));
    const Impl::Skin& s = si->second;
    const size_t count = s.joints.size();
    for (size_t j = 0; j < count && (j + 1) * 16 <= capacityFloats; ++j) {
        Mat ibm;
        std::copy(s.inverseBind.begin() + static_cast<std::ptrdiff_t>(j * 16), s.inverseBind.begin() + static_cast<std::ptrdiff_t>(j * 16 + 16), ibm.begin());
        const Mat m = mul(ii->second.model[s.joints[j]], ibm);
        std::memcpy(out + j * 16, m.data(), 64);
    }
    return static_cast<uint32_t>(count);
}

Result<uint32_t> Animator::readLocal(uint32_t instance, float* out, size_t capacityFloats) const {
    auto ii = impl_->instances.find(instance);
    if (ii == impl_->instances.end()) return makeError(err::HANDLE_1, std::format("animation instance {} does not exist", instance));
    const size_t count = ii->second.local.size();
    for (size_t i = 0; i < count && (i + 1) * 10 <= capacityFloats; ++i) {
        const Pose& p = ii->second.local[i];
        const float v[10] = {p.t.x, p.t.y, p.t.z, p.r.x, p.r.y, p.r.z, p.r.w, p.s.x, p.s.y, p.s.z};
        std::memcpy(out + i * 10, v, sizeof v);
    }
    return static_cast<uint32_t>(count);
}

Result<void> Animator::writeLocal(uint32_t instance, const float* in, size_t floats) {
    auto ii = impl_->instances.find(instance);
    if (ii == impl_->instances.end()) return makeError(err::HANDLE_1, std::format("animation instance {} does not exist", instance));
    Impl::Instance& inst = ii->second;
    if (floats < inst.local.size() * 10) return makeError(err::ANIM_1, std::format("writeLocal needs {} floats (10 per node), got {}", inst.local.size() * 10, floats));
    for (size_t i = 0; i < inst.local.size(); ++i) {
        const float* v = in + i * 10;
        inst.local[i].t = {v[0], v[1], v[2]};
        inst.local[i].r = qnorm({v[3], v[4], v[5], v[6]});
        inst.local[i].s = {v[7], v[8], v[9]};
    }
    Impl::computeModel(impl_->skeletons.at(inst.skeleton), inst);
    return {};
}

Result<uint32_t> Animator::readModel(uint32_t instance, float* out, size_t capacityFloats) const {
    auto ii = impl_->instances.find(instance);
    if (ii == impl_->instances.end()) return makeError(err::HANDLE_1, std::format("animation instance {} does not exist", instance));
    const size_t count = ii->second.model.size();
    for (size_t i = 0; i < count && (i + 1) * 16 <= capacityFloats; ++i) std::memcpy(out + i * 16, ii->second.model[i].data(), 64);
    return static_cast<uint32_t>(count);
}

Result<std::vector<float>> Animator::morphWeights(uint32_t instance, uint32_t node) const {
    auto ii = impl_->instances.find(instance);
    if (ii == impl_->instances.end()) return makeError(err::HANDLE_1, std::format("animation instance {} does not exist", instance));
    if (node >= ii->second.weights.size()) return std::vector<float>{};
    return ii->second.weights[node];
}

Result<uint32_t> Animator::nodeIndex(uint32_t skeleton, const std::string& name) const {
    auto it = impl_->skeletons.find(skeleton);
    if (it == impl_->skeletons.end()) return makeError(err::HANDLE_1, std::format("skeleton {} does not exist", skeleton));
    for (size_t i = 0; i < it->second.names.size(); ++i) {
        if (it->second.names[i] == name) return static_cast<uint32_t>(i);
    }
    return UINT32_MAX;
}

Result<double> Animator::clipDuration(uint32_t clip) const {
    auto it = impl_->clips.find(clip);
    if (it == impl_->clips.end()) return makeError(err::HANDLE_1, std::format("animation clip {} does not exist", clip));
    return it->second.duration;
}

}  // namespace nova::anim
