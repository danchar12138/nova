// nova_flip: compares two PNG images with NVIDIA FLIP (LDR) and prints one JSON line.
//   nova_flip <reference.png> <test.png> [heatmap.png] [--ref-scale N]
// Both inputs are sRGB. The summary has the mean and maximum FLIP error in [0, 1]; the optional heat map shows the
// per-pixel error with the magma colour map. With --ref-scale N the reference is N times larger in each dimension (a supersampled
// render): it is box filtered down to the size of the test image in linear light before the comparison. Exit code 0 when the comparison ran, 1 on errors (sizes differ, unreadable).
#include <algorithm>
#include <cstdio>
#include <cstdlib>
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

FLIP::image<FLIP::color3> toLinearDownsampled(const nova::Image& img, int n) {
    const int w = static_cast<int>(img.width) / n, h = static_cast<int>(img.height) / n;
    FLIP::image<FLIP::color3> out(w, h);
    for (int y = 0; y < h; ++y) {
        for (int x = 0; x < w; ++x) {
            float r = 0, g = 0, b = 0;
            for (int dy = 0; dy < n; ++dy) {
                for (int dx = 0; dx < n; ++dx) {
                    const uint8_t* p = &img.rgba[(static_cast<size_t>(y * n + dy) * img.width + (x * n + dx)) * 4];
                    FLIP::color3 lin = FLIP::color3::sRGBToLinearRGB(FLIP::color3(p[0] / 255.0f, p[1] / 255.0f, p[2] / 255.0f));
                    r += lin.x;
                    g += lin.y;
                    b += lin.z;
                }
            }
            const float k = 1.0f / static_cast<float>(n * n);
            out.set(x, y, FLIP::color3(r * k, g * k, b * k));
        }
    }
    return out;
}

// Compare decoded RGBA before any filtering. FLIP itself only uses RGB.
void printPixelDelta(const nova::Image& ref, const nova::Image& test) {
    size_t changed = 0, peak = 0;
    int maximum = 0;
    uint32_t left = ref.width, top = ref.height, right = 0, bottom = 0;
    for (size_t i = 0; i < ref.rgba.size(); i += 4) {
        int delta = 0;
        for (size_t c = 0; c < 4; ++c) delta = std::max(delta, std::abs(ref.rgba[i + c] - test.rgba[i + c]));
        if (!delta)
            continue;
        ++changed;
        const auto x = static_cast<uint32_t>(i / 4 % ref.width), y = static_cast<uint32_t>(i / 4 / ref.width);
        left = std::min(left, x);
        top = std::min(top, y);
        right = std::max(right, x + 1);
        bottom = std::max(bottom, y + 1);
        if (delta > maximum) {
            maximum = delta;
            peak = i;
        }
    }
    std::printf(R"(,"rgba8":{"changed_pixels":%zu,"max_channel_delta":%d)", changed, maximum);
    if (changed) {
        const auto* a = ref.rgba.data() + peak;
        const auto* b = test.rgba.data() + peak;
        std::printf(
            R"(,"bounds_xywh":[%u,%u,%u,%u],"peak_xy":[%zu,%zu],"reference":[%d,%d,%d,%d],"test":[%d,%d,%d,%d])", left,
            top, right - left, bottom - top, peak / 4 % ref.width, peak / 4 / ref.width, a[0], a[1], a[2], a[3], b[0],
            b[1], b[2], b[3]);
    }
    std::printf("}");
}

int fail(const std::string& message) {
    std::printf("{\"result\":\"error\",\"message\":\"%s\"}\n", message.c_str());
    return 1;
}

}  // namespace

int main(int argc, char** argv) {
    std::vector<std::string> positional;
    int refScale = 1;
    for (int i = 1; i < argc; ++i) {
        const std::string arg = argv[i];
        if (arg == "--ref-scale" && i + 1 < argc) refScale = std::max(1, std::atoi(argv[++i]));
        else positional.push_back(arg);
    }
    if (positional.size() < 2) return fail("usage: nova_flip reference.png test.png [heatmap.png] [--ref-scale N]");
    auto ref = nova::readPng(positional[0]);
    auto test = nova::readPng(positional[1]);
    if (!ref) return fail("cannot read reference: " + ref.error().message);
    if (!test) return fail("cannot read test image: " + test.error().message);
    if (ref.value().width != test.value().width * static_cast<uint32_t>(refScale) || ref.value().height != test.value().height * static_cast<uint32_t>(refScale)) {
        return fail("image sizes differ: " + std::to_string(ref.value().width) + "x" + std::to_string(ref.value().height) + " vs " +
                    std::to_string(test.value().width) + "x" + std::to_string(test.value().height) + " (reference scale " + std::to_string(refScale) + ")");
    }
    const int w = static_cast<int>(test.value().width), h = static_cast<int>(test.value().height);
    FLIP::image<FLIP::color3> a = toLinearDownsampled(ref.value(), refScale);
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
    if (positional.size() > 2) {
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
        if (auto r = nova::writePng(positional[2], static_cast<uint32_t>(w), static_cast<uint32_t>(h), rgba.data(), static_cast<uint32_t>(w) * 4); !r) {
            return fail("cannot write heat map: " + r.error().message);
        }
    }
    std::printf("{\"result\":\"ok\",\"mean\":%.6f,\"max\":%.6f,\"width\":%d,\"height\":%d", mean, maxError, w, h);
    if (refScale == 1)
        printPixelDelta(ref.value(), test.value());
    std::printf("}\n");
    return 0;
}
