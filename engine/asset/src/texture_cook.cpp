#include "nova/asset/texture_cook.h"

#include <format>
#include <utility>

namespace nova::asset {

bool compressionEligible(uint32_t width, uint32_t height) { return width >= 256 && height >= 256 && width % 4 == 0 && height % 4 == 0; }

bool imageIsGray(const DecodedImage& image) {
    if (image.hdr) return false;
    for (size_t i = 0; i + 3 < image.data.size(); i += 4) {
        if (image.data[i] != image.data[i + 1] || image.data[i] != image.data[i + 2] || image.data[i + 3] != 255) return false;
    }
    return true;
}

std::string chooseTextureFormat(const DecodedImage& image, const TextureCookRequest& request) {
    if (image.hdr || request.format == "rgba8") return "rgba8";
    if (request.format == "auto") {
        if (!compressionEligible(image.width, image.height)) return "rgba8";
        switch (request.use) {
            case TextureUse::Normal: return "bc5";
            case TextureUse::Mask: return "bc4";
            default: return "bc7";
        }
    }
    BcFormat f;
    if (!bcFromName(request.format, f)) return "rgba8";
    if (image.width % 4 != 0 || image.height % 4 != 0) return "rgba8";
    return request.format;
}

Result<CookedTexture> cookTexture(const DecodedImage& image, const TextureCookRequest& request, const BcOptions& options) {
    if (image.hdr) return makeError(err::ASSET_1, "cookTexture: HDR images are not compressed (use them as RGBA32F)");
    if (image.width == 0 || image.height == 0) return makeError(err::ASSET_1, "cookTexture: the image is empty");
    CookedTexture out;
    out.width = image.width;
    out.height = image.height;
    out.srgb = request.srgb;
    out.format = chooseTextureFormat(image, request);
    uint32_t levels = 1;
    // The image semantics determine filtering, not the compression threshold or alignment.
    std::vector<uint8_t> chain;
    if (request.cutout) {
        const auto filter = *request.cutout;
        if (!(filter.alphaTest > 0 && filter.alphaTest <= 1) || request.use == TextureUse::Normal ||
            request.use == TextureUse::Mask || (out.format != "rgba8" && out.format != "bc7"))
            return makeError(err::ASSET_1, "cutout mips need alphaTest in (0,1] and RGBA8 or BC7 color/data");
        chain = buildCutoutMipChainRgba8(image.data.data(), image.width, image.height, request.srgb, filter, &levels);
    } else if (request.use == TextureUse::Normal) {
        chain = buildMipChainNormalRgba8(image.data.data(), image.width, image.height, &levels);
    } else {
        chain = buildMipChainRgba8(image.data.data(), image.width, image.height, request.srgb, &levels);
    }
    if (out.format == "rgba8") {
        out.data = std::move(chain);
    } else {
        BcFormat f = BcFormat::Bc7;
        bcFromName(out.format, f);
        out.data = bcEncodeChain(f, chain.data(), image.width, image.height, levels, options);
    }
    out.levels = levels;
    return out;
}

}  // namespace nova::asset
