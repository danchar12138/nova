// nova_flip: compares two PNG images with NVIDIA FLIP (LDR) and prints one JSON line.
//   nova_flip <reference.png> <test.png> [heatmap.png]
// Both inputs are sRGB. The summary has the mean and maximum FLIP error in [0, 1]; the optional heat map shows the
// per-pixel error with the magma colour map. Exit code 0 when the comparison ran, 1 on errors (sizes differ, unreadable).
#include <cstdio>
#include <string>
#include <vector>

#include "FLIP.h"
#include "nova/core/image_io.h"

namespace {

FLIP::image<FLIP::color3> toLinear(const nova::Image& img) {
    FLIP::image<FLIP::color3> out(static_cast<int>(img.width), static_cast<int>(img.height));
    for (uint32_t y = 0; y < img.height; ++y) {
        for (uint32_t x = 0; x < img.width; ++x) {
            const uint8_t* p = &img.rgba[(static_cast<size_t>(y) * img.width + x) * 4];
            FLIP::color3 srgb(p[0] / 255.0f, p[1] / 255.0f, p[2] / 255.0f);
            out.set(static_cast<int>(x), static_cast<int>(y), FLIP::color3::sRGBToLinearRGB(srgb));
        }
    }
    return out;
}

int fail(const std::string& message) {
    std::printf("{\"result\":\"error\",\"message\":\"%s\"}\n", message.c_str());
    return 1;
}

}  // namespace

int main(int argc, char** argv) {
    if (argc < 3) return fail("usage: nova_flip reference.png test.png [heatmap.png]");
    auto ref = nova::readPng(argv[1]);
    auto test = nova::readPng(argv[2]);
    if (!ref) return fail("cannot read reference: " + ref.error().message);
    if (!test) return fail("cannot read test image: " + test.error().message);
    if (ref.value().width != test.value().width || ref.value().height != test.value().height) {
        return fail("image sizes differ: " + std::to_string(ref.value().width) + "x" + std::to_string(ref.value().height) + " vs " +
                    std::to_string(test.value().width) + "x" + std::to_string(test.value().height));
    }
    const int w = static_cast<int>(ref.value().width), h = static_cast<int>(ref.value().height);
    FLIP::image<FLIP::color3> a = toLinear(ref.value());
    FLIP::image<FLIP::color3> b = toLinear(test.value());
    FLIP::Parameters parameters;  // default viewing conditions: 0.7 m from a 0.7 m wide 3840 px monitor (67 PPD)
    FLIP::image<float> error(w, h, 0.0f);
    FLIP::image<float> exposure(w, h, 0.0f);
    FLIP::evaluate(a, b, false, parameters, error, exposure);

    double sum = 0.0, maxError = 0.0;
    for (int y = 0; y < h; ++y) {
        for (int x = 0; x < w; ++x) {
            float e = error.get(x, y);
            sum += e;
            if (e > maxError) maxError = e;
        }
    }
    const double mean = sum / (static_cast<double>(w) * h);
    if (argc > 3) {
        FLIP::image<FLIP::color3> heat(w, h);
        heat.colorMap(error, FLIP::magmaMap);
        std::vector<uint8_t> rgba(static_cast<size_t>(w) * h * 4);
        for (int y = 0; y < h; ++y) {
            for (int x = 0; x < w; ++x) {
                FLIP::color3 c = FLIP::color3::clamp(heat.get(x, y), 0.0f, 1.0f);
                uint8_t* p = &rgba[(static_cast<size_t>(y) * w + x) * 4];
                p[0] = static_cast<uint8_t>(c.x * 255.0f + 0.5f);
                p[1] = static_cast<uint8_t>(c.y * 255.0f + 0.5f);
                p[2] = static_cast<uint8_t>(c.z * 255.0f + 0.5f);
                p[3] = 255;
            }
        }
        if (auto r = nova::writePng(argv[3], static_cast<uint32_t>(w), static_cast<uint32_t>(h), rgba.data(), static_cast<uint32_t>(w) * 4); !r) {
            return fail("cannot write heat map: " + r.error().message);
        }
    }
    std::printf("{\"result\":\"ok\",\"mean\":%.6f,\"max\":%.6f,\"width\":%d,\"height\":%d}\n", mean, maxError, w, h);
    return 0;
}
