#pragma once

// Texture cooking policy: which GPU format a decoded image gets, and the mip chain in that format. Shared by the glTF
// cooker and by standalone images (`TextureLoader`, `compressTexture`), so both follow one rule.

#include <cstdint>
#include <optional>
#include <string>
#include <vector>

#include "nova/asset/bcn.h"
#include "nova/asset/image.h"
#include "nova/core/result.h"

namespace nova::asset {

/// Bumped when the encoder's output or the format policy changes; part of every cache key that holds cooked textures.
constexpr uint32_t kTextureCookVersion = 3;

/// What the texture is used for: selects the format (colour and data: BC7; normal: BC5; mask: BC4) and how mips are filtered.
enum class TextureUse : uint8_t { Color, Data, Normal, Mask };

struct TextureCookRequest {
    TextureUse use = TextureUse::Color;
    bool srgb = true;
    /// "auto" applies the policy (BC for images of at least 256 x 256 texels whose sides are multiples of 4, RGBA8 otherwise),
    /// "rgba8" never compresses, "bc7" / "bc5" / "bc4" force that format (falling back to RGBA8 when a side is not a multiple of 4).
    std::string format = "auto";
    std::optional<CutoutFilter> cutout = std::nullopt;
};

struct CookedTexture {
    uint32_t width = 0, height = 0, levels = 1;
    std::string format = "rgba8";   // "rgba8", "bc7", "bc5" or "bc4"
    bool srgb = false;
    std::vector<uint8_t> data;      // the full mip chain, level 0 first, each level tightly packed (rows of blocks for the BC formats)
};

/// True when automatic compression applies to an image of this size.
bool compressionEligible(uint32_t width, uint32_t height);

/// True when every texel has r == g == b and alpha 255 (a texture that holds one channel).
bool imageIsGray(const DecodedImage& image);

/// The format `request` resolves to for this image ("rgba8", "bc7", "bc5" or "bc4").
std::string chooseTextureFormat(const DecodedImage& image, const TextureCookRequest& request);

/// Builds the mip chain of an 8-bit image in the format `chooseTextureFormat` picks. HDR images are an error.
Result<CookedTexture> cookTexture(const DecodedImage& image, const TextureCookRequest& request, const BcOptions& options = {});

}  // namespace nova::asset
