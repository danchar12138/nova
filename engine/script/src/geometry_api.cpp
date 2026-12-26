#include "../api/geometry_api.h"

#include <manifold/manifold.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <limits>
#include <string>

#if defined(_M_X64) || defined(__SSE2__)
#include <emmintrin.h>
#endif

#include "host_internal.h"
#include "nova/core/changed_ranges.h"
#include "nova/core/error_codes.h"
#include "nova/core/image_io.h"
#include "nova/core/tasks.h"

namespace nova::script::api {
namespace {

Result<manifold::Manifold> inputMesh(const std::vector<double>& positions, const std::vector<uint32_t>& indices,
                                     const std::vector<uint32_t>& faceIds, uint32_t originalId) {
    if (positions.empty() && indices.empty() && faceIds.empty())
        return manifold::Manifold{};
    if (positions.empty() || positions.size() % 3 != 0 || indices.empty() || indices.size() % 3 != 0 ||
        faceIds.size() != indices.size() / 3)
        return makeError(err::GEOMETRY_1,
                         "boolean input needs XYZ vertices, triangle indices and one face id per triangle");
    if (positions.size() / 3 > std::numeric_limits<uint32_t>::max())
        return makeError(err::GEOMETRY_1, "boolean input has too many vertices");
    manifold::MeshGL64 mesh;
    mesh.vertProperties = positions;
    mesh.triVerts.assign(indices.begin(), indices.end());
    mesh.faceID.assign(faceIds.begin(), faceIds.end());
    mesh.runIndex = {0, static_cast<uint64_t>(indices.size())};
    mesh.runOriginalID = {originalId};
    for (uint32_t index : indices)
        if (index >= positions.size() / 3)
            return makeError(err::GEOMETRY_1, "boolean input index is outside the vertex array");
    manifold::Manifold result(mesh);
    if (result.Status() != manifold::Manifold::Error::NoError)
        return makeError(err::GEOMETRY_1, "boolean input is not a valid closed manifold (Manifold status " +
                                              std::to_string(static_cast<int>(result.Status())) + ")");
    return result;
}

bool overlaps(std::span<const uint8_t> a, std::span<const uint8_t> b) {
    const auto x = reinterpret_cast<uintptr_t>(a.data());
    const auto y = reinterpret_cast<uintptr_t>(b.data());
    return !a.empty() && !b.empty() && x < y + b.size() && y < x + a.size();
}

uint32_t spread(double v) {
    uint32_t n = static_cast<uint32_t>(std::clamp(v, 0.0, 1023.0));
    n = (n | (n << 16)) & 0x030000ff;
    n = (n | (n << 8)) & 0x0300f00f;
    n = (n | (n << 4)) & 0x030c30c3;
    return (n | (n << 2)) & 0x09249249;
}

// No JS handles cross the call boundary. All input and output storage is validated before dispatch.
template <class Run>
void parallelJobs(uint32_t count, const Run& run) {
    const auto* services = bindingContext().services;
    if (services && services->tasks && count > 1)
        services->tasks->parallelFor(count, 1, run);
    else
        run(0, count);
}

void updateItems(const uint8_t* source, uint8_t* target, uint32_t base, uint32_t count, size_t stride,
                 std::vector<ChangedRange>& edits) {
    for (const auto& [first, end] : changedRanges(target, source, count, stride)) {
        const size_t offset = first * stride;
        std::memcpy(target + offset, source + offset, (end - first) * stride);
        if (!edits.empty() && edits.back().end == base + first)
            edits.back().end = base + end;
        else
            edits.push_back({base + first, base + end});
    }
}

}  // namespace

Result<std::vector<uint32_t>> geometryCopyChanged(std::span<const uint8_t> source, std::span<uint8_t> target,
                                                  uint32_t stride) {
    if (!stride || source.size() != target.size() || source.size() % stride != 0 ||
        source.size() / stride > UINT32_MAX || overlaps(source, target))
        return makeError(err::GEOMETRY_1, "geometryCopyChanged needs equal non-overlapping streams of whole items");
    constexpr uint32_t batch = 32768;
    const auto count = static_cast<uint32_t>(source.size() / stride);
    const uint32_t jobs = count / batch + uint32_t(count % batch != 0);
    if (!jobs)
        return std::vector<uint32_t>{};
    std::vector<ChangedRange> single;
    std::vector<std::vector<ChangedRange>> groups(jobs > 1 ? jobs : 0);
    const auto runs = [&](uint32_t job) -> std::vector<ChangedRange>& { return jobs == 1 ? single : groups[job]; };
    parallelJobs(jobs, [&](uint32_t begin, uint32_t end) {
        for (uint32_t job = begin; job < end; ++job) {
            const auto first = job * batch, n = std::min(batch, count - first);
            const size_t offset = size_t(first) * stride;
            const auto* src = source.data() + offset;
            auto* dst = target.data() + offset;
            if (std::memcmp(src, dst, size_t(n) * stride) != 0)
                updateItems(src, dst, first, n, stride, runs(job));
        }
    });
    std::vector<uint32_t> bounds;
    for (uint32_t job = 0; job < jobs; ++job) {
        for (const auto& [first, end] : runs(job)) {
            if (!bounds.empty() && bounds.back() == first)
                bounds.back() = end;
            else
                bounds.insert(bounds.end(), {first, end});
        }
    }
    return bounds;
}

Result<bool> geometryUpdateIndices(std::span<const uint8_t> submitted, std::span<uint8_t> previous) {
    if (submitted.size() != previous.size() || submitted.size() % sizeof(uint32_t) != 0 ||
        overlaps(submitted, previous))
        return makeError(err::GEOMETRY_1, "geometryUpdateIndices requires equal, non-overlapping uint32 streams");
    if (submitted.empty() || std::memcmp(submitted.data(), previous.data(), submitted.size()) == 0)
        return false;
    std::memcpy(previous.data(), submitted.data(), submitted.size());
    return true;
}

namespace {
using Streams = std::array<std::span<uint8_t>, 6>;
constexpr std::array<size_t, 6> widths{12, 12, 8, 8, 16, 16};
constexpr uint32_t verticesPerJob = 8192;

Result<void> validateVertices(std::span<const uint8_t> packed, const Streams& fields) {
    const size_t count = packed.size() / 64;
    if (packed.size() % 64 || count > UINT32_MAX)
        return makeError(err::GEOMETRY_1, "expected complete 64-byte vertices with uint32 offsets");
    for (size_t i = 0; i < fields.size(); ++i) {
        if (i == 5 && fields[i].empty())
            continue;
        if (fields[i].size() != count * widths[i])
            return makeError(err::GEOMETRY_1, "expected matching float32 channels for packed vertices");
        if (overlaps(packed, fields[i]))
            return makeError(err::GEOMETRY_1, "packed vertices overlap output");
        for (size_t j = 0; j < i; ++j)
            if (overlaps(fields[i], fields[j]))
                return makeError(err::GEOMETRY_1, "vertex channels overlap");
    }
    return {};
}

bool unpack(const uint8_t* source, const Streams& output, size_t n) {
    const auto& [position, normal, uv, uv1, tangent, color] = output;
    const float* lookup = nullptr;
    if (!color.empty()) {
        static const auto table = [] {
            std::array<float, 65536> values{};
            for (size_t i = 0; i < values.size(); ++i) values[i] = halfToFloat(static_cast<uint16_t>(i));
            return values;
        }();
        lookup = table.data();
    }
    // Inputs and outputs can be byte views at arbitrary offsets. Copy the exact float bits, including signed zero.
    uint32_t tangentBits = 0;
    for (size_t i = 0; i < n; ++i) {
        const auto* src = source + 64 * i;
        std::memcpy(position.data() + 12 * i, src, 12);
        std::memcpy(normal.data() + 12 * i, src + 12, 12);
        std::memcpy(uv.data() + 8 * i, src + 24, 8);
        std::memcpy(uv1.data() + 8 * i, src + 48, 8);
        uint32_t t[4];
        std::memcpy(t, src + 32, sizeof(t));
        std::memcpy(tangent.data() + 16 * i, t, sizeof(t));
        tangentBits |= t[0] | t[1] | t[2] | t[3];
        if (lookup) {
            uint16_t h[4];
            std::memcpy(h, src + 56, sizeof(h));
            const float rgba[]{lookup[h[0]], lookup[h[1]], lookup[h[2]], lookup[h[3]]};
            std::memcpy(color.data() + 16 * i, rgba, sizeof(rgba));
        }
    }
    return (tangentBits & 0x7fffffffU) != 0;
}

struct VertexJob {
    bool tangent = false;
    std::array<std::vector<ChangedRange>, 6> edits;
};

// Keep the decode and comparison for one tile on the same worker. Only channel runs survive the job.
void updateTile(const uint8_t* packed, const Streams& fields, uint32_t first, uint32_t count, VertexJob& job) {
    constexpr uint32_t tile = 1024;
    constexpr size_t bytesPerItem = [] {
        size_t total = 0;
        for (const size_t width : widths) total += width;
        return total;
    }();
    std::array<uint8_t, tile * bytesPerItem> scratch;
    for (uint32_t i = 0; i < count; i += tile) {
        const uint32_t n = std::min(tile, count - i);
        Streams decoded{};
        size_t offset = 0;
        for (size_t k = 0; k < fields.size(); ++k) {
            if (fields[k].empty())
                continue;
            decoded[k] = {scratch.data() + offset, n * widths[k]};
            offset += decoded[k].size();
        }
        const size_t base = first + i;
        job.tangent |= unpack(packed + base * 64, decoded, n);
        for (size_t k = 0; k < fields.size(); ++k) {
            if (fields[k].empty())
                continue;
            const auto stride = widths[k];
            auto* dst = fields[k].data() + base * stride;
            const auto* src = decoded[k].data();
            updateItems(src, dst, first + i, n, stride, job.edits[k]);
        }
    }
}

// Only the caller touches V8 and publishes revisions. Wait for all writes before returning to JS.
void decodeJobs(std::span<const uint8_t> packed, const Streams& fields, std::vector<VertexJob>& jobs, bool update) {
    const auto count = static_cast<uint32_t>(packed.size() / 64);
    const auto run = [&](uint32_t begin, uint32_t end) {
        for (auto i = begin; i < end; ++i) {
            const uint32_t first = i * verticesPerJob, n = std::min(count - first, verticesPerJob);
            if (update) {
                updateTile(packed.data(), fields, first, n, jobs[i]);
            } else {
                Streams output{};
                for (size_t k = 0; k < fields.size(); ++k)
                    if (!fields[k].empty())
                        output[k] = fields[k].subspan(first * widths[k], n * widths[k]);
                jobs[i].tangent = unpack(packed.data() + size_t(first) * 64, output, n);
            }
        }
    };
    parallelJobs(static_cast<uint32_t>(jobs.size()), run);
}
}  // namespace

Result<bool> geometryUnpackVertices(std::span<const uint8_t> packed, std::span<uint8_t> position,
                                    std::span<uint8_t> normal, std::span<uint8_t> uv, std::span<uint8_t> uv1,
                                    std::span<uint8_t> tangent, std::span<uint8_t> color) {
    const Streams fields{position, normal, uv, uv1, tangent, color};
    if (auto valid = validateVertices(packed, fields); !valid)
        return valid.error();
    std::vector<VertexJob> jobs((packed.size() / 64 + verticesPerJob - 1) / verticesPerJob);
    decodeJobs(packed, fields, jobs, false);
    return std::any_of(jobs.begin(), jobs.end(), [](const auto& job) { return job.tangent; });
}

Result<std::vector<uint32_t>> geometryUpdateVertices(std::span<const uint8_t> packed, std::span<uint8_t> position,
                                                     std::span<uint8_t> normal, std::span<uint8_t> uv,
                                                     std::span<uint8_t> uv1, std::span<uint8_t> tangent,
                                                     std::span<uint8_t> color) {
    const Streams fields{position, normal, uv, uv1, tangent, color};
    if (auto valid = validateVertices(packed, fields); !valid)
        return valid.error();
    std::vector<VertexJob> jobs((packed.size() / 64 + verticesPerJob - 1) / verticesPerJob);
    decodeJobs(packed, fields, jobs, true);
    std::vector<uint32_t> result{0};
    for (const auto& job : jobs) result.front() |= uint32_t(job.tangent);
    for (uint32_t k = 0; k < fields.size(); ++k) {
        const size_t initial = result.size();
        for (const auto& job : jobs) {
            for (const auto& [start, end] : job.edits[k]) {
                if (result.size() != initial && result.back() == start)
                    result.back() = end;
                else
                    result.insert(result.end(), {k, start, end});
            }
        }
    }
    return result;
}

Result<void> geometryBlockBounds(std::span<const uint8_t> positions, uint32_t blockSize, std::span<uint8_t> out) {
    constexpr size_t stride = 3 * sizeof(float);
    constexpr size_t record = 6 * sizeof(double);
    if (blockSize == 0 || positions.size() % stride != 0)
        return makeError(err::GEOMETRY_1, "geometryBlockBounds requires float32 XYZ triples and a positive block size");
    const size_t count = positions.size() / stride;
    if (out.size() != ((count + blockSize - 1) / blockSize) * record)
        return makeError(err::GEOMETRY_1, "geometryBlockBounds needs exactly six float64 values per block");
    if (overlaps(positions, out))
        return makeError(err::GEOMETRY_1, "geometryBlockBounds input and output overlap");
    for (size_t begin = 0; begin < count; begin += blockSize) {
        const size_t end = std::min(begin + blockSize, count);
        constexpr float inf = std::numeric_limits<float>::infinity();
        float lo[3]{inf, inf, inf}, hi[3]{-inf, -inf, -inf};
        size_t i = begin;
#if defined(_M_X64) || defined(__SSE2__)
        // Four consecutive XYZ triples fill three registers exactly. Fold lanes only once per block.
        if (end - begin >= 4) {
            __m128 low[3], high[3];
            for (size_t k = 0; k < 3; ++k) {
                low[k] = _mm_set1_ps(inf);
                high[k] = _mm_set1_ps(-inf);
            }
            __m128 invalid = _mm_setzero_ps();
            for (; i + 4 <= end; i += 4) {
                for (size_t k = 0; k < 3; ++k) {
                    __m128 v;
                    std::memcpy(&v, positions.data() + i * stride + k * sizeof(v), sizeof(v));
                    invalid = _mm_or_ps(invalid, _mm_cmpnlt_ps(_mm_andnot_ps(_mm_set1_ps(-0.0f), v), _mm_set1_ps(inf)));
                    low[k] = _mm_min_ps(low[k], v);
                    high[k] = _mm_max_ps(high[k], v);
                }
            }
            if (_mm_movemask_ps(invalid))
                return makeError(err::GEOMETRY_1,
                                 "non-finite XYZ in block starting at vertex " + std::to_string(begin));
            float a[12], b[12];
            std::memcpy(a, low, sizeof(a));
            std::memcpy(b, high, sizeof(b));
            for (size_t k = 0; k < 12; ++k) {
                lo[k % 3] = std::min(lo[k % 3], a[k]);
                hi[k % 3] = std::max(hi[k % 3], b[k]);
            }
        }
#endif
        for (; i < end; ++i) {
            float v[3];
            std::memcpy(v, positions.data() + i * stride, stride);
            for (size_t axis = 0; axis < 3; ++axis) {
                if (!std::isfinite(v[axis]))
                    return makeError(err::GEOMETRY_1, "non-finite XYZ at vertex " + std::to_string(i));
                lo[axis] = std::min(lo[axis], v[axis]);
                hi[axis] = std::max(hi[axis], v[axis]);
            }
        }
        const double box[]{lo[0], lo[1], lo[2], hi[0], hi[1], hi[2]};
        std::memcpy(out.data(), box, record);
        out = out.subspan(record);
    }
    return {};
}

namespace {
template <bool keysOnly>
Result<void> triangleMorton(std::span<const uint8_t> positions, std::span<const uint8_t> indices,
                            std::span<const uint8_t> domain, std::span<uint8_t> out) {
    constexpr size_t stride = 3 * sizeof(float);
    const size_t vertices = positions.size() / stride;
    const size_t corners = indices.empty() ? vertices : indices.size() / sizeof(uint32_t);
    if ((!vertices && corners) || vertices > UINT32_MAX || positions.size() % stride ||
        indices.size() % sizeof(uint32_t) || corners % 3 || corners / 3 > UINT32_MAX ||
        out.size() != corners / 3 * sizeof(uint32_t))
        return makeError(err::GEOMETRY_1,
                         "triangle grouping needs XYZ triples, complete triangles and one uint32 output per triangle");
    using Point = std::array<float, 3>;
    Point lo{}, hi{};
    if constexpr (keysOnly) {
        if (domain.size() != 2 * stride)
            return makeError(err::GEOMETRY_1, "triangle domain needs six float32 values");
        std::memcpy(lo.data(), domain.data(), stride);
        std::memcpy(hi.data(), domain.data() + stride, stride);
        for (size_t k = 0; k < 3; ++k)
            if (!std::isfinite(lo[k]) || !std::isfinite(hi[k]) || lo[k] > hi[k])
                return makeError(err::GEOMETRY_1, "triangle domain needs finite ordered bounds");
    }
    if (!corners)
        return {};
    if (overlaps(out, positions) || overlaps(out, indices) || overlaps(out, domain))
        return makeError(err::GEOMETRY_1, "triangle grouping input and output overlap");
    const auto count = static_cast<uint32_t>(corners / 3);
    const auto vertex = [&](size_t i) {
        Point v;
        std::memcpy(v.data(), positions.data() + i * stride, stride);
        return v;
    };
    if constexpr (!keysOnly) {
        lo = hi = vertex(0);
        for (size_t i = 0; i < vertices; ++i) {
            const auto p = vertex(i);
            for (size_t k = 0; k < 3; ++k) {
                if (!std::isfinite(p[k]))
                    return makeError(err::GEOMETRY_1, "non-finite XYZ at vertex " + std::to_string(i));
                lo[k] = std::min(lo[k], p[k]);
                hi[k] = std::max(hi[k], p[k]);
            }
        }
    }
    double scale[3];
    for (size_t k = 0; k < 3; ++k) scale[k] = hi[k] > lo[k] ? 1024.0 / (3 * (static_cast<double>(hi[k]) - lo[k])) : 0;
    struct Entry {
        uint32_t key, face;
    };
    std::vector<Entry> entries(keysOnly ? 0 : count), tmp(keysOnly ? 0 : count);
    std::array<std::array<uint32_t, 1024>, 3> offsets{};
    for (uint32_t i = 0; i < count; ++i) {
        const auto start = static_cast<size_t>(i) * 3;
        double sum[3]{};
        for (size_t j = start; j < start + 3; ++j) {
            auto index = static_cast<uint32_t>(j);
            if (!indices.empty())
                std::memcpy(&index, indices.data() + j * sizeof(index), sizeof(index));
            if (index >= vertices)
                return makeError(err::GEOMETRY_1,
                                 "triangle index outside vertex stream at corner " + std::to_string(j));
            const auto v = vertex(index);
            for (size_t k = 0; k < 3; ++k) {
                if constexpr (keysOnly) {
                    if (!std::isfinite(v[k]))
                        return makeError(err::GEOMETRY_1, "non-finite XYZ at vertex " + std::to_string(index));
                }
                sum[k] += v[k];
            }
        }
        uint32_t key = 0;
        for (size_t k = 0; k < 3; ++k) key |= spread((sum[k] - 3.0 * lo[k]) * scale[k]) << k;
        if constexpr (keysOnly) {
            std::memcpy(out.data() + i * sizeof(key), &key, sizeof(key));
            continue;
        }
        entries[i] = {key, i};
        for (size_t pass = 0; pass < 3; ++pass) ++offsets[pass][(key >> (pass * 10)) & 1023];
    }
    if constexpr (keysOnly)
        return {};
    for (size_t pass = 0; pass < 3; ++pass) {
        auto& histogram = offsets[pass];
        uint32_t start = 0;
        for (auto& offset : histogram) {
            const uint32_t n = offset;
            offset = start;
            start += n;
        }
        for (auto e : entries) tmp[histogram[(e.key >> (pass * 10)) & 1023]++] = e;
        entries.swap(tmp);
    }
    for (size_t i = 0; i < count; ++i)
        std::memcpy(out.data() + i * sizeof(uint32_t), &entries[i].face, sizeof(uint32_t));
    return {};
}

}  // namespace

Result<void> geometryTriangleOrder(std::span<const uint8_t> positions, std::span<const uint8_t> indices,
                                   std::span<uint8_t> out) {
    return triangleMorton<false>(positions, indices, {}, out);
}

Result<void> geometryTriangleKeys(std::span<const uint8_t> positions, std::span<const uint8_t> indices,
                                  std::span<const uint8_t> domain, std::span<uint8_t> out) {
    return triangleMorton<true>(positions, indices, domain, out);
}

Result<GeometryBooleanData> geometryBoolean(const std::vector<double>& firstPositions,
                                            const std::vector<uint32_t>& firstIndices,
                                            const std::vector<uint32_t>& firstFaceIds,
                                            const std::vector<double>& secondPositions,
                                            const std::vector<uint32_t>& secondIndices,
                                            const std::vector<uint32_t>& secondFaceIds, const std::string& operation) {
    manifold::OpType op;
    if (operation == "union")
        op = manifold::OpType::Add;
    else if (operation == "subtract")
        op = manifold::OpType::Subtract;
    else if (operation == "intersect")
        op = manifold::OpType::Intersect;
    else
        return makeError(err::GEOMETRY_1, "boolean operation must be union, subtract or intersect");

    const uint32_t ids = manifold::Manifold::ReserveIDs(2);
    auto first = inputMesh(firstPositions, firstIndices, firstFaceIds, ids);
    if (!first)
        return first.error();
    auto second = inputMesh(secondPositions, secondIndices, secondFaceIds, ids + 1);
    if (!second)
        return second.error();
    const manifold::Manifold result = first.value().Boolean(second.value(), op);
    if (result.Status() != manifold::Manifold::Error::NoError)
        return makeError(err::GEOMETRY_2,
                         "manifold Boolean failed (status " + std::to_string(static_cast<int>(result.Status())) + ")");

    if (result.IsEmpty())
        return GeometryBooleanData{};
    const auto mesh = result.GetMeshGL64();
    GeometryBooleanData out;
    out.positions = mesh.vertProperties;
    out.indices.reserve(mesh.triVerts.size());
    for (uint64_t index : mesh.triVerts) {
        if (index > std::numeric_limits<uint32_t>::max())
            return makeError(err::GEOMETRY_2, "Boolean output exceeds Nova index capacity");
        out.indices.push_back(static_cast<uint32_t>(index));
    }
    out.volume = result.Volume();
    out.sourceMeshes.reserve(mesh.triVerts.size() / 3);
    out.sourceFaces.reserve(mesh.faceID.size());
    for (uint64_t face : mesh.faceID) {
        if (face > std::numeric_limits<uint32_t>::max())
            return makeError(err::GEOMETRY_2, "Boolean source face exceeds Nova index capacity");
        out.sourceFaces.push_back(static_cast<uint32_t>(face));
    }
    if (out.sourceFaces.size() != mesh.triVerts.size() / 3 || mesh.runIndex.size() != mesh.runOriginalID.size() + 1)
        return makeError(err::GEOMETRY_2, "manifold Boolean did not return complete source-face provenance");
    for (size_t run = 0; run < mesh.runOriginalID.size(); ++run) {
        const uint32_t original = mesh.runOriginalID[run];
        if (original != ids && original != ids + 1)
            return makeError(err::GEOMETRY_2, "manifold Boolean returned an unknown source mesh id");
        out.sourceMeshes.insert(out.sourceMeshes.end(), (mesh.runIndex[run + 1] - mesh.runIndex[run]) / 3,
                                original - ids);
    }
    if (out.sourceMeshes.size() != out.sourceFaces.size())
        return makeError(err::GEOMETRY_2, "manifold Boolean returned incomplete source mesh runs");
    return out;
}

}  // namespace nova::script::api
