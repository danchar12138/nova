#include "nova/core/file_io.h"

#include <process.h>

#include <atomic>
#include <cerrno>
#include <cstdio>
#include <fstream>
#include <string>
#include <system_error>

namespace nova {

Result<std::vector<uint8_t>> readWholeFile(const std::filesystem::path& path) {
    std::ifstream in(path, std::ios::binary | std::ios::ate);
    if (!in)
        return makeError(err::IO_1, "cannot open " + path.string());
    const std::streamoff length = in.tellg();
    if (length < 0 || !in.seekg(0))
        return makeError(err::IO_1, "cannot size " + path.string());
    std::vector<uint8_t> bytes(static_cast<size_t>(length));
    if (length && !in.read(reinterpret_cast<char*>(bytes.data()), length))
        return makeError(err::IO_1, "short read: " + path.string());
    return bytes;
}

Result<void> publishBytes(const std::filesystem::path& path, std::span<const uint8_t> data, bool overwrite) {
    // Live consumers may open the final name immediately. Only expose a complete, closed file.
    static std::atomic_uint64_t sequence{0};
    auto pending = path;
    pending += "." + std::to_string(_getpid()) + "." + std::to_string(sequence.fetch_add(1)) + ".tmp";
    std::FILE* out = nullptr;
    if (_wfopen_s(&out, pending.c_str(), L"wbx") != 0)
        return makeError(err::IO_1, "cannot stage output " + path.string());
    const auto written = data.empty() ? 0 : std::fwrite(data.data(), 1, data.size(), out);
    const bool closed = std::fclose(out) == 0;
    std::error_code ec;
    if (closed && written == data.size()) {
        if (overwrite) {
            std::filesystem::rename(pending, path, ec);
        } else if (_wrename(pending.c_str(), path.c_str()) != 0) {
            // The Windows CRT refuses an occupied destination, including a concurrent writer's file.
            ec = std::error_code(errno, std::generic_category());
        }
    }
    if (!closed || written != data.size() || ec) {
        const auto detail = ec ? ": " + ec.message() : "";
        std::filesystem::remove(pending, ec);
        return makeError(err::IO_1, "cannot publish output " + path.string() + detail);
    }
    return {};
}

}  // namespace nova
