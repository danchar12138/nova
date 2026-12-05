#pragma once

// GDeflate page compression for virtual geometry containers (DirectStorage's CPU codec, loaded from dstorage.dll at run time so the
// engine works without it; a container then simply stores its pages uncompressed).

#include <cstdint>
#include <vector>

namespace nova::asset {

/// True when dstorage.dll could be loaded.
bool vgCodecAvailable();
/// Compresses one page; false when the codec is not available (the caller stores the page raw).
bool vgCompressPage(const std::vector<uint8_t>& raw, std::vector<uint8_t>& out);
/// Decompresses a page into `dst` (rawBytes bytes).
bool vgDecompressPage(const std::vector<uint8_t>& stored, uint8_t* dst, uint32_t rawBytes);

}  // namespace nova::asset
