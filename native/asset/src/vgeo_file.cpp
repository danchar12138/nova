// NVG1 container: writer (thread safe appends) and reader (tables in memory, pages on demand).

#include <cstring>
#include <format>
#include <fstream>

#include "nova/asset/vgeo.h"
#include "vgeo_codec.h"

namespace nova::asset {
namespace {

constexpr uint32_t kMagic = 0x3147564e;   // "NVG1"
constexpr uint32_t kVersion = 1, kAttributeVersion = 2;
constexpr uint64_t kHeaderBytes = 256;

struct Header {
    uint32_t magic = kMagic;
    uint32_t version = kVersion;
    uint32_t meshCount = 0;
    uint32_t clusterCount = 0;
    uint32_t childCount = 0;
    uint32_t pageCount = 0;
    uint64_t tablesOffset = 0;
    uint64_t totalBytes = 0;
};

template <class T>
void writeVector(std::ofstream& out, const std::vector<T>& v) {
    if (!v.empty()) out.write(reinterpret_cast<const char*>(v.data()), static_cast<std::streamsize>(v.size() * sizeof(T)));
}

template <class T>
bool readVector(std::ifstream& in, std::vector<T>& v, size_t count) {
    v.resize(count);
    if (count == 0) return true;
    in.read(reinterpret_cast<char*>(v.data()), static_cast<std::streamsize>(count * sizeof(T)));
    return static_cast<bool>(in);
}

}  // namespace

struct VgWriter::Impl {
    std::filesystem::path path;
    bool compress = false;
    bool attributes = false;
    std::ofstream out;
    std::mutex mutex;
    std::vector<VgMesh> meshes;
    std::vector<VgCluster> clusters;
    std::vector<uint32_t> children;
    std::vector<VgPageEntry> pages;
    uint64_t position = kHeaderBytes;
    bool failed = false;
};

VgWriter::VgWriter(std::filesystem::path path, bool compress) : impl_(std::make_unique<Impl>()) {
    impl_->path = std::move(path);
    impl_->compress = compress;
    std::error_code ec;
    std::filesystem::create_directories(impl_->path.parent_path(), ec);
    impl_->out.open(impl_->path, std::ios::binary | std::ios::trunc);
    if (!impl_->out) {
        impl_->failed = true;
        return;
    }
    const std::vector<char> blank(kHeaderBytes, 0);
    impl_->out.write(blank.data(), kHeaderBytes);
}

VgWriter::~VgWriter() = default;

Result<uint32_t> VgWriter::add(VgBuiltMesh&& mesh) {
    // Compress outside the lock.
    struct Stored {
        std::vector<uint8_t> bytes;
        uint32_t codec = 0;
        uint32_t raw = 0;
    };
    std::vector<Stored> stored(mesh.pages.size());
    for (size_t i = 0; i < mesh.pages.size(); ++i) {
        stored[i].raw = static_cast<uint32_t>(mesh.pages[i].size());
        if (impl_->compress && vgCompressPage(mesh.pages[i], stored[i].bytes)) {
            stored[i].codec = 1;
        } else {
            stored[i].bytes = std::move(mesh.pages[i]);
        }
    }
    std::lock_guard lock(impl_->mutex);
    if (impl_->failed) return makeError(err::IO_1, "cannot write " + impl_->path.string());
    const uint32_t meshIndex = static_cast<uint32_t>(impl_->meshes.size());
    const uint32_t clusterBase = static_cast<uint32_t>(impl_->clusters.size());
    const uint32_t childBase = static_cast<uint32_t>(impl_->children.size());
    const uint32_t pageBase = static_cast<uint32_t>(impl_->pages.size());
    for (VgCluster c : mesh.clusters) {
        c.page += pageBase;
        c.childStart += childBase;
        c.mesh = meshIndex;
        if (c.attributes) impl_->attributes = true;
        impl_->clusters.push_back(c);
    }
    for (uint32_t c : mesh.children) impl_->children.push_back(c + clusterBase);
    for (const Stored& s : stored) {
        // Pages start on 4 KB boundaries: DirectStorage reads whole sectors, so aligned pages are read without waste.
        if (const uint64_t pad = (4096 - impl_->position % 4096) % 4096; pad != 0) {
            static const std::vector<char> zeros(4096, 0);
            impl_->out.write(zeros.data(), static_cast<std::streamsize>(pad));
            impl_->position += pad;
        }
        VgPageEntry e{};
        e.fileOffset = impl_->position;
        e.storedBytes = static_cast<uint32_t>(s.bytes.size());
        e.rawBytes = s.raw;
        e.codec = s.codec;
        impl_->out.write(reinterpret_cast<const char*>(s.bytes.data()), static_cast<std::streamsize>(s.bytes.size()));
        impl_->position += s.bytes.size();
        impl_->pages.push_back(e);
    }
    if (!impl_->out) {
        impl_->failed = true;
        return makeError(err::IO_1, "cannot write " + impl_->path.string());
    }
    VgMesh m = mesh.mesh;
    m.clusterStart = clusterBase;
    m.rootCluster += clusterBase;
    m.pageStart = pageBase;
    impl_->meshes.push_back(m);
    return meshIndex;
}

Result<void> VgWriter::finish() {
    std::lock_guard lock(impl_->mutex);
    if (impl_->failed) return makeError(err::IO_1, "cannot write " + impl_->path.string());
    Header h;
    if (impl_->attributes) h.version = kAttributeVersion;
    h.meshCount = static_cast<uint32_t>(impl_->meshes.size());
    h.clusterCount = static_cast<uint32_t>(impl_->clusters.size());
    h.childCount = static_cast<uint32_t>(impl_->children.size());
    h.pageCount = static_cast<uint32_t>(impl_->pages.size());
    h.tablesOffset = impl_->position;
    writeVector(impl_->out, impl_->meshes);
    writeVector(impl_->out, impl_->clusters);
    writeVector(impl_->out, impl_->children);
    writeVector(impl_->out, impl_->pages);
    h.totalBytes = static_cast<uint64_t>(impl_->out.tellp());
    impl_->out.seekp(0);
    impl_->out.write(reinterpret_cast<const char*>(&h), sizeof(h));
    impl_->out.close();
    if (!impl_->out) return makeError(err::IO_1, "cannot finish " + impl_->path.string());
    return {};
}

uint64_t VgWriter::bytesWritten() const { return impl_->position; }

Result<std::shared_ptr<VgContainer>> VgContainer::open(const std::filesystem::path& path) {
    std::ifstream in(path, std::ios::binary);
    if (!in) return makeError(err::IO_1, "cannot open " + path.string());
    Header h;
    in.read(reinterpret_cast<char*>(&h), sizeof(h));
    if (!in || h.magic != kMagic || (h.version != kVersion && h.version != kAttributeVersion)) return makeError(err::ASSET_3, path.string() + " is not a virtual geometry container (NVG1)");
    in.seekg(0, std::ios::end);
    const auto length = in.tellg();
    const uint64_t tableBytes = uint64_t(h.meshCount) * sizeof(VgMesh) + uint64_t(h.clusterCount) * sizeof(VgCluster) +
                                uint64_t(h.childCount) * sizeof(uint32_t) + uint64_t(h.pageCount) * sizeof(VgPageEntry);
    if (length < 0 || h.totalBytes != static_cast<uint64_t>(length) || h.tablesOffset < kHeaderBytes || h.tablesOffset > h.totalBytes ||
        tableBytes != h.totalBytes - h.tablesOffset) return makeError(err::ASSET_3, "invalid NVG1 table sizes in " + path.string());
    auto c = std::shared_ptr<VgContainer>(new VgContainer());
    c->path_ = path;
    in.seekg(static_cast<std::streamoff>(h.tablesOffset));
    if (!readVector(in, c->meshes_, h.meshCount) || !readVector(in, c->clusters_, h.clusterCount) || !readVector(in, c->children_, h.childCount) ||
        !readVector(in, c->pages_, h.pageCount))
        return makeError(err::ASSET_3, path.string() + " is truncated");
    uint64_t next = kHeaderBytes;
    for (const auto& page : c->pages_) {
        if (page.fileOffset < next || page.fileOffset > h.tablesOffset || !page.storedBytes || page.storedBytes > h.tablesOffset - page.fileOffset ||
            page.rawBytes > kVgPageBytes || page.storedBytes > page.rawBytes || page.codec > 1 || (!page.codec && page.rawBytes != page.storedBytes))
            return makeError(err::ASSET_3, "invalid NVG1 page directory in " + path.string());
        next = page.fileOffset + page.storedBytes;
    }
    for (const auto& mesh : c->meshes_) {
        if (!mesh.pageCount || uint64_t(mesh.pageStart) + mesh.pageCount > h.pageCount ||
            mesh.pinnedPages > mesh.pageCount || uint64_t(mesh.coverageOffset) + mesh.coveragePages > mesh.pageCount ||
            uint64_t(mesh.clusterStart) + mesh.clusterCount > h.clusterCount || mesh.rootCluster < mesh.clusterStart ||
            mesh.rootCluster - mesh.clusterStart >= mesh.clusterCount)
            return makeError(err::ASSET_3, "invalid NVG1 mesh range in " + path.string());
    }
    for (const auto& cluster : c->clusters_) {
        const uint32_t triangles = cluster.counts & 255u, vertices = (cluster.counts >> 8) & 255u;
        const uint32_t mask = cluster.attributes;
        const uint32_t payload = vertices * (kVgVertexBytes + 4u * vgExtraFloats(mask)) + ((triangles * 3u + 3u) & ~3u);
        if ((mask && h.version == kVersion) || (mask & ~(kVgUv1 | kVgColor | kVgTangent)) || (cluster.offset & 3u) ||
            cluster.mesh >= h.meshCount || cluster.page >= h.pageCount || uint64_t(cluster.childStart) + cluster.childCount > h.childCount ||
            !vertices || vertices > kVgClusterVertices || !triangles || triangles > kVgClusterTriangles ||
            uint64_t(cluster.offset) + payload > c->pages_[cluster.page].rawBytes)
            return makeError(err::ASSET_3, "invalid NVG1 cluster range in " + path.string());
    }
    for (uint32_t child : c->children_) {
        if (child >= h.clusterCount) return makeError(err::ASSET_3, "invalid NVG1 child index in " + path.string());
    }
    return c;
}

Result<void> VgContainer::readPage(uint32_t page, uint8_t* dst) const {
    if (page >= pages_.size()) return makeError(err::ASSET_3, "page index out of range");
    const VgPageEntry& e = pages_[page];
    std::ifstream in(path_, std::ios::binary);
    if (!in) return makeError(err::IO_1, "cannot open " + path_.string());
    in.seekg(static_cast<std::streamoff>(e.fileOffset));
    std::memset(dst, 0, kVgPageBytes);
    if (e.codec == 0) {
        in.read(reinterpret_cast<char*>(dst), e.storedBytes);
        if (!in) return makeError(err::IO_1, "short read in " + path_.string());
        return {};
    }
    std::vector<uint8_t> stored(e.storedBytes);
    in.read(reinterpret_cast<char*>(stored.data()), e.storedBytes);
    if (!in) return makeError(err::IO_1, "short read in " + path_.string());
    if (!vgDecompressPage(stored, dst, e.rawBytes)) return makeError(err::ASSET_3, "page decompression failed in " + path_.string());
    return {};
}

uint64_t VgContainer::triangles() const {
    uint64_t t = 0;
    for (const VgMesh& m : meshes_) t += m.triangles;
    return t;
}

}  // namespace nova::asset
