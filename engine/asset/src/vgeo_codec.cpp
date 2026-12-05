#include "vgeo_codec.h"

namespace nova::asset {

// Replaced by the DirectStorage codec when GDeflate support is added (see the DirectStorage milestone of P8).
bool vgCompressPage(const std::vector<uint8_t>&, std::vector<uint8_t>&) { return false; }
bool vgDecompressPage(const std::vector<uint8_t>&, uint8_t*, uint32_t) { return false; }

}  // namespace nova::asset
