// nova_mp4: encodes a PNG sequence as an H.264 mp4 with the Windows Media Foundation encoder (no ffmpeg needed).
//   nova_mp4 <frames-dir> <out.mp4> [--fps N] [--kbps N] [--prefix frame-]
//   nova_mp4 --verify <video.mp4>     decodes the whole file with the Media Foundation decoder and prints the frame count
// The frames are the PNG files of the folder whose names start with the prefix (default "frame-"), in name order. Odd sizes are padded by one pixel
// (H.264 needs even sizes). The default bitrate is about 0.12 bits per pixel and frame, at least 4 Mbit/s. Prints one JSON line; exit code 0 on success.
#include <windows.h>

#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <mferror.h>
#include <wrl/client.h>

#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <string>
#include <vector>

#include "nova/core/image_io.h"

using Microsoft::WRL::ComPtr;
namespace fs = std::filesystem;

namespace {

int fail(const std::string& message) {
    std::printf("{\"result\":\"error\",\"message\":\"%s\"}\n", message.c_str());
    return 1;
}

#define CHECK(expr, what)                                                            \
    do {                                                                             \
        HRESULT hr__ = (expr);                                                       \
        if (FAILED(hr__)) return fail(std::string(what) + " failed: 0x" + hex(hr__)); \
    } while (0)

std::string hex(HRESULT hr) {
    char buf[16];
    std::snprintf(buf, sizeof(buf), "%08lx", static_cast<unsigned long>(hr));
    return buf;
}

}  // namespace

int verify(const std::string& path) {
    CHECK(CoInitializeEx(nullptr, COINIT_MULTITHREADED), "CoInitializeEx");
    CHECK(MFStartup(MF_VERSION), "MFStartup");
    ComPtr<IMFAttributes> readerAttrs;
    MFCreateAttributes(&readerAttrs, 1);
    readerAttrs->SetUINT32(MF_SOURCE_READER_ENABLE_VIDEO_PROCESSING, 1);
    ComPtr<IMFSourceReader> reader;
    CHECK(MFCreateSourceReaderFromURL(fs::path(path).wstring().c_str(), readerAttrs.Get(), &reader), "MFCreateSourceReaderFromURL");
    ComPtr<IMFMediaType> want;
    MFCreateMediaType(&want);
    want->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    want->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_RGB32);
    CHECK(reader->SetCurrentMediaType(static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM), nullptr, want.Get()), "decoder selection");
    ComPtr<IMFMediaType> got;
    reader->GetCurrentMediaType(static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM), &got);
    UINT32 w = 0, h = 0;
    MFGetAttributeSize(got.Get(), MF_MT_FRAME_SIZE, &w, &h);
    size_t frames = 0;
    LONGLONG lastTime = 0;
    for (;;) {
        DWORD flags = 0;
        ComPtr<IMFSample> sample;
        LONGLONG stamp = 0;
        CHECK(reader->ReadSample(static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM), 0, nullptr, &flags, &stamp, &sample), "ReadSample");
        if (flags & MF_SOURCE_READERF_ENDOFSTREAM) break;
        if (sample) {
            ++frames;
            lastTime = stamp;
        }
    }
    MFShutdown();
    std::printf("{\"result\":\"ok\",\"frames\":%zu,\"width\":%u,\"height\":%u,\"last_s\":%.3f}\n", frames, w, h, static_cast<double>(lastTime) / 1.0e7);
    return frames > 0 ? 0 : 1;
}

int main(int argc, char** argv) {
    if (argc == 3 && std::string(argv[1]) == "--verify") return verify(argv[2]);
    std::vector<std::string> positional;
    unsigned fps = 60, kbps = 0;
    std::string prefix = "frame-";
    for (int i = 1; i < argc; ++i) {
        std::string a = argv[i];
        if (a == "--fps" && i + 1 < argc) fps = static_cast<unsigned>(std::atoi(argv[++i]));
        else if (a == "--kbps" && i + 1 < argc) kbps = static_cast<unsigned>(std::atoi(argv[++i]));
        else if (a == "--prefix" && i + 1 < argc) prefix = argv[++i];
        else positional.push_back(a);
    }
    if (positional.size() != 2 || fps == 0) return fail("usage: nova_mp4 <frames-dir> <out.mp4> [--fps N] [--kbps N] [--prefix frame-]");
    std::vector<fs::path> files;
    for (const auto& e : fs::directory_iterator(positional[0])) {
        const std::string name = e.path().filename().string();
        if (e.is_regular_file() && e.path().extension() == ".png" && name.rfind(prefix, 0) == 0) files.push_back(e.path());
    }
    std::sort(files.begin(), files.end());
    if (files.empty()) return fail("no PNG frames with the prefix '" + prefix + "' in " + positional[0]);
    auto first = nova::readPng(files[0]);
    if (!first) return fail("cannot read " + files[0].string());
    const UINT32 width = (first.value().width + 1) & ~1u, height = (first.value().height + 1) & ~1u;
    if (kbps == 0) kbps = std::max<unsigned>(4000, static_cast<unsigned>(static_cast<double>(width) * height * fps * 0.12 / 1000.0));

    CHECK(CoInitializeEx(nullptr, COINIT_MULTITHREADED), "CoInitializeEx");
    CHECK(MFStartup(MF_VERSION), "MFStartup");
    ComPtr<IMFAttributes> attrs;
    MFCreateAttributes(&attrs, 2);
    attrs->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1);
    attrs->SetUINT32(MF_SINK_WRITER_DISABLE_THROTTLING, 1);
    fs::create_directories(fs::path(positional[1]).parent_path());
    ComPtr<IMFSinkWriter> writer;
    CHECK(MFCreateSinkWriterFromURL(fs::path(positional[1]).wstring().c_str(), nullptr, attrs.Get(), &writer), "MFCreateSinkWriterFromURL");

    ComPtr<IMFMediaType> out;
    MFCreateMediaType(&out);
    out->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    out->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
    out->SetUINT32(MF_MT_AVG_BITRATE, kbps * 1000);
    out->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    out->SetUINT32(MF_MT_MPEG2_PROFILE, 100);   // High
    MFSetAttributeSize(out.Get(), MF_MT_FRAME_SIZE, width, height);
    MFSetAttributeRatio(out.Get(), MF_MT_FRAME_RATE, fps, 1);
    MFSetAttributeRatio(out.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
    DWORD stream = 0;
    CHECK(writer->AddStream(out.Get(), &stream), "AddStream (H.264 encoder)");

    // RGB32 is stored bottom-up unless the stride is negative: use a negative default stride-free layout by flipping rows ourselves (top-down rows, positive stride).
    ComPtr<IMFMediaType> in;
    MFCreateMediaType(&in);
    in->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    in->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_RGB32);
    in->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    in->SetUINT32(MF_MT_DEFAULT_STRIDE, static_cast<UINT32>(-static_cast<int>(width * 4)));
    MFSetAttributeSize(in.Get(), MF_MT_FRAME_SIZE, width, height);
    MFSetAttributeRatio(in.Get(), MF_MT_FRAME_RATE, fps, 1);
    MFSetAttributeRatio(in.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
    CHECK(writer->SetInputMediaType(stream, in.Get(), nullptr), "SetInputMediaType");
    CHECK(writer->BeginWriting(), "BeginWriting");

    const LONGLONG duration = 10'000'000LL / fps;
    LONGLONG time = 0;
    for (const fs::path& file : files) {
        auto read = nova::readPng(file);
        if (!read) return fail("cannot read " + file.string());
        const nova::Image& img = read.value();
        ComPtr<IMFMediaBuffer> buffer;
        const DWORD bytes = width * height * 4;
        CHECK(MFCreateMemoryBuffer(bytes, &buffer), "MFCreateMemoryBuffer");
        BYTE* dst = nullptr;
        buffer->Lock(&dst, nullptr, nullptr);
        for (UINT32 y = 0; y < height; ++y) {
            const UINT32 sy = std::min<UINT32>(y, img.height - 1);
            // Negative stride means the first row in memory is the bottom row of the picture.
            BYTE* row = dst + static_cast<size_t>(height - 1 - y) * width * 4;
            for (UINT32 x = 0; x < width; ++x) {
                const UINT32 sx = std::min<UINT32>(x, img.width - 1);
                const uint8_t* p = &img.rgba[(static_cast<size_t>(sy) * img.width + sx) * 4];
                row[x * 4 + 0] = p[2];
                row[x * 4 + 1] = p[1];
                row[x * 4 + 2] = p[0];
                row[x * 4 + 3] = 255;
            }
        }
        buffer->Unlock();
        buffer->SetCurrentLength(bytes);
        ComPtr<IMFSample> sample;
        MFCreateSample(&sample);
        sample->AddBuffer(buffer.Get());
        sample->SetSampleTime(time);
        sample->SetSampleDuration(duration);
        CHECK(writer->WriteSample(stream, sample.Get()), "WriteSample");
        time += duration;
    }
    CHECK(writer->Finalize(), "Finalize");
    MFShutdown();
    std::error_code ec;
    std::printf("{\"result\":\"ok\",\"frames\":%zu,\"width\":%u,\"height\":%u,\"fps\":%u,\"kbps\":%u,\"bytes\":%llu}\n", files.size(), width, height, fps, kbps,
                static_cast<unsigned long long>(fs::file_size(positional[1], ec)));
    return 0;
}
