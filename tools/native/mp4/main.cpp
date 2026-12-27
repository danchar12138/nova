// nova_mp4: encodes a PNG sequence as an H.264 mp4 with the Windows Media Foundation encoder (no ffmpeg needed).
//   nova_mp4 <frames-dir> <out.mp4> [--fps N] [--kbps N] [--prefix frame-] [--audio mix.wav]
//   nova_mp4 --verify <video.mp4> [--timeline|--markers]   video and PCM times (100 ns); markers also read the first
//   RGB32 green byte
//   nova_mp4 <frames-dir> <silent.mp4> --follow N    one 'F' on stdin per complete numeric PNG
//   nova_mp4 . <silent.mp4> --raw N    repeated little-endian uint32 width,height + RGBA8 from stdin
//   nova_mp4 --mux <silent.mp4> <out.mp4> --audio mix.wav [--fps N]    copy compressed video
// Append --progress for cumulative video and PCM frame counts on stderr.
// The frames are the PNG files of the folder whose names start with the prefix (default "frame-"), in numeric suffix
// order, then name order. Odd sizes are padded by one pixel (H.264 needs even sizes). The default bitrate is about 0.12
// bits per pixel and frame, at least 4 Mbit/s. Prints one JSON line; exit code 0 on success.
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <windows.h>
#include <wrl/client.h>

#include <algorithm>
#include <charconv>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <deque>
#include <filesystem>
#include <format>
#include <future>
#include <string>
#include <string_view>
#include <vector>

#include "nova/core/image_io.h"

using Microsoft::WRL::ComPtr;
namespace fs = std::filesystem;

namespace {

// Optional stderr telemetry. Counters describe accepted samples, never attempted work or wall time.
class MediaProgress {
public:
    explicit MediaProgress(bool enabled) : enabled_(enabled) {}
    void report(uint64_t frames, uint64_t pcmFrames, bool final = false) {
        if (!enabled_)
            return;
        const auto now = std::chrono::steady_clock::now();
        if (!final && now < next_)
            return;
        next_ = now + std::chrono::milliseconds(250);
        std::fprintf(stderr, "frame=%llu\npcm_frames=%llu\n", static_cast<unsigned long long>(frames),
                     static_cast<unsigned long long>(pcmFrames));
        std::fflush(stderr);
    }

private:
    bool enabled_;
    std::chrono::steady_clock::time_point next_{};
};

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

constexpr DWORD audioId = static_cast<DWORD>(MF_SOURCE_READER_FIRST_AUDIO_STREAM);
constexpr DWORD videoId = static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM);

HRESULT audioType(IMFMediaType* type, bool compressed) {
    HRESULT hr = type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
    if (SUCCEEDED(hr))
        hr = type->SetGUID(MF_MT_SUBTYPE, compressed ? MFAudioFormat_AAC : MFAudioFormat_PCM);
    if (SUCCEEDED(hr))
        hr = type->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
    if (SUCCEEDED(hr))
        hr = type->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, 48000);
    if (SUCCEEDED(hr))
        hr = type->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, 2);
    if (SUCCEEDED(hr) && compressed)
        hr = type->SetUINT32(MF_MT_AUDIO_AVG_BYTES_PER_SECOND, 16000);
    if (SUCCEEDED(hr) && compressed)
        hr = type->SetUINT32(MF_MT_AAC_PAYLOAD_TYPE, 0);
    return hr;
}

HRESULT videoColor(IMFMediaType* type) {
    HRESULT hr = type->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
    if (SUCCEEDED(hr))
        hr = type->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
    if (SUCCEEDED(hr))
        hr = type->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);
    if (SUCCEEDED(hr))
        hr = type->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
    return hr;
}

// The system RGB converter may choose 601 or 709 based on dimensions, independently of H.264 signaling.
// Convert the original nonlinear SDR values explicitly. NV12 has top-down Y and interleaved half-resolution UV.
void writeNv12(const nova::Image& image, BYTE* dst, UINT32 width, UINT32 height) {
    const auto luma = [](const BYTE* p) {
        return static_cast<BYTE>(16 + ((11966 * p[0] + 40254 * p[1] + 4064 * p[2] + 32768) >> 16));
    };
    BYTE* uv = dst + width * height;
    for (UINT32 y = 0; y < height; y += 2) {
        const auto* top = image.rgba.data() + y * image.width * 4;
        const auto* bottom = y + 1 < image.height ? top + image.width * 4 : top;
        BYTE* row = dst + y * width;
        for (UINT32 x = 0; x < width; x += 2) {
            const auto* a = top + x * 4;
            const auto* c = bottom + x * 4;
            const auto* b = x + 1 < image.width ? a + 4 : a;
            const auto* d = x + 1 < image.width ? c + 4 : c;
            row[x] = luma(a);
            row[x + 1] = luma(b);
            row[width + x] = luma(c);
            row[width + x + 1] = luma(d);
            // Average a 2x2 footprint before rounding limited-range BT.709 chroma (Q16 coefficients).
            const int r = a[0] + b[0] + c[0] + d[0];
            const int g = a[1] + b[1] + c[1] + d[1];
            const int blue = a[2] + b[2] + c[2] + d[2];
            constexpr int bias = (128 << 18) + (1 << 17);
            *uv++ = static_cast<BYTE>((bias - 6596 * r - 22188 * g + 28784 * blue) >> 18);
            *uv++ = static_cast<BYTE>((bias + 28784 * r - 26145 * g - 2639 * blue) >> 18);
        }
    }
}

std::vector<fs::path> frameFiles(const fs::path& folder, const std::string& prefix) {
    std::vector<fs::path> files;
    for (const auto& e : fs::directory_iterator(folder)) {
        const std::string name = e.path().filename().string();
        if (e.is_regular_file() && e.path().extension() == ".png" && name.rfind(prefix, 0) == 0)
            files.push_back(e.path());
    }
    // %04d specifies a minimum width. Lexical order moves frame-10000 ahead of frame-9999.
    // Compare decimal suffixes without integer conversion; other names retain lexical order after numbered frames.
    const auto number = [&prefix](std::string_view stem) {
        const auto digits = stem.substr(prefix.size());
        if (digits.empty() || digits.find_first_not_of("0123456789") != std::string_view::npos)
            return std::string_view{};
        const auto firstDigit = digits.find_first_not_of('0');
        return digits.substr(firstDigit == std::string_view::npos ? digits.size() - 1 : firstDigit);
    };
    std::sort(files.begin(), files.end(), [&](const fs::path& a, const fs::path& b) {
        const auto left = a.stem().string(), right = b.stem().string();
        const auto x = number(left), y = number(right);
        if (x.empty() != y.empty())
            return !x.empty();
        if (x.size() != y.size())
            return x.size() < y.size();
        return x != y ? x < y : left < right;
    });
    return files;
}

}  // namespace

int verify(const std::string& path, bool timeline, bool markers, MediaProgress& progress) {
    CHECK(CoInitializeEx(nullptr, COINIT_MULTITHREADED), "CoInitializeEx");
    CHECK(MFStartup(MF_VERSION), "MFStartup");
    ComPtr<IMFAttributes> readerAttrs;
    CHECK(MFCreateAttributes(&readerAttrs, 1), "reader attributes");
    if (markers)
        CHECK(readerAttrs->SetUINT32(MF_SOURCE_READER_ENABLE_VIDEO_PROCESSING, 1), "enable RGB marker conversion");
    ComPtr<IMFSourceReader> reader;
    CHECK(MFCreateSourceReaderFromURL(fs::path(path).wstring().c_str(), readerAttrs.Get(), &reader), "MFCreateSourceReaderFromURL");
    ComPtr<IMFMediaType> encoded;
    CHECK(reader->GetNativeMediaType(videoId, 0, &encoded), "encoded video type");
    const UINT32 matrix = MFGetAttributeUINT32(encoded.Get(), MF_MT_YUV_MATRIX, 0);
    ComPtr<IMFMediaType> want;
    CHECK(MFCreateMediaType(&want), "video type");
    want->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    // Decoding to NV12 still visits every frame. Only marker inspection needs RGB conversion.
    want->SetGUID(MF_MT_SUBTYPE, markers ? MFVideoFormat_RGB32 : MFVideoFormat_NV12);
    CHECK(reader->SetCurrentMediaType(static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM), nullptr, want.Get()), "decoder selection");
    ComPtr<IMFMediaType> got;
    CHECK(reader->GetCurrentMediaType(videoId, &got), "decoded video type");
    UINT32 w = 0, h = 0;
    CHECK(MFGetAttributeSize(got.Get(), MF_MT_FRAME_SIZE, &w, &h), "decoded video dimensions");
    if (!w || !h || w * 4ull * h > MAXDWORD)
        return fail("invalid decoded video dimensions");
    ComPtr<IMFMediaType> nativeAudio;
    const HRESULT audioStatus = reader->GetNativeMediaType(audioId, 0, &nativeAudio);
    if (audioStatus != MF_E_INVALIDSTREAMNUMBER)
        CHECK(audioStatus, "query audio stream");
    UINT32 audioRate = 0, channels = 0;
    if (nativeAudio) {
        ComPtr<IMFMediaType> pcm, decoded;
        CHECK(MFCreateMediaType(&pcm), "PCM type");
        CHECK(audioType(pcm.Get(), false), "PCM format");
        CHECK(reader->SetCurrentMediaType(audioId, nullptr, pcm.Get()), "decode audio to PCM");
        CHECK(reader->GetCurrentMediaType(audioId, &decoded), "decoded audio type");
        CHECK(decoded->GetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, &audioRate), "audio rate");
        CHECK(decoded->GetUINT32(MF_MT_AUDIO_NUM_CHANNELS, &channels), "audio channels");
        if (!channels || !audioRate)
            return fail("invalid decoded audio format");
    }
    size_t frames = 0;
    uint64_t pcmFrames = 0;
    int peak = 0;
    struct AudioWindow {
        LONGLONG stamp;
        int left;
        int right;
        int similarity[2]{};
    };
    std::vector<AudioWindow> windows;
    std::vector<LONGLONG> videoTimes;
    std::vector<unsigned> videoGreen;
    LONGLONG lastTime = 0, videoStart = 0, videoEnd = 0, audioStart = 0, audioEnd = 0;
    // Read in presentation order so the reader doesn't queue an entire stream while decoding the other.
    bool videoDone = false, audioDone = !nativeAudio;
    while (!videoDone || !audioDone) {
        const bool readAudio = videoDone || (!audioDone && audioEnd < videoEnd);
        DWORD flags = 0;
        ComPtr<IMFSample> sample;
        LONGLONG stamp = 0;
        CHECK(reader->ReadSample(readAudio ? audioId : videoId, 0, nullptr, &flags, &stamp, &sample), "ReadSample");
        if (flags & MF_SOURCE_READERF_ERROR)
            return fail("media decoder error");
        if (flags & MF_SOURCE_READERF_ENDOFSTREAM)
            (readAudio ? audioDone : videoDone) = true;
        if (!sample)
            continue;
        LONGLONG duration = 0;
        CHECK(sample->GetSampleDuration(&duration), "decoded duration");
        if (readAudio) {
            if (!pcmFrames)
                audioStart = stamp;
            audioEnd = stamp + duration;
            ComPtr<IMFMediaBuffer> buffer;
            CHECK(sample->ConvertToContiguousBuffer(&buffer), "decoded audio buffer");
            BYTE* bytes = nullptr;
            DWORD size = 0;
            CHECK(buffer->Lock(&bytes, nullptr, &size), "audio lock");
            const auto* pcm = reinterpret_cast<const int16_t*>(bytes);
            const size_t count = size / sizeof(int16_t);
            if (timeline && channels == 2) {
                // Keep decoder timestamps, including AAC priming. Never accumulate a rounded frame duration.
                for (size_t start = 0; start < count / 2; start += 800) {
                    const size_t end = std::min(start + 800, count / 2);
                    AudioWindow window{stamp + static_cast<LONGLONG>(start + end) * 5'000'000 / audioRate, 0, 0};
                    for (size_t i = start; i < end; ++i) {
                        window.left = std::max(window.left, std::abs(static_cast<int>(pcm[i * 2])));
                        window.right = std::max(window.right, std::abs(static_cast<int>(pcm[i * 2 + 1])));
                    }
                    peak = std::max(peak, std::max(window.left, window.right));
                    // 40 samples at 48 kHz. Compare shape independently of gain and AAC priming.
                    for (size_t channel = 0; channel < 2; ++channel) {
                        int64_t product = 0, energy = 0;
                        for (size_t i = start + 40; i < end; ++i) {
                            const int64_t a = pcm[i * 2 + channel], b = pcm[(i - 40) * 2 + channel];
                            product += a * b;
                            energy += a * a + b * b;
                        }
                        // Short or quiet blocks carry no reliable shape evidence. 1001 marks unknown.
                        window.similarity[channel] =
                            end - start >= 400 && energy >= 2LL * 512 * 512 * static_cast<int64_t>(end - start - 40)
                                ? static_cast<int>(
                                      std::lround(2000.0 * static_cast<double>(product) / static_cast<double>(energy)))
                                : 1001;
                    }
                    windows.push_back(window);
                }
            } else {
                for (size_t i = 0; i < count; ++i) peak = std::max(peak, std::abs(static_cast<int>(pcm[i])));
            }
            CHECK(buffer->Unlock(), "audio unlock");
            pcmFrames += size / sizeof(int16_t) / channels;
        } else {
            DWORD length = 0;
            CHECK(sample->GetTotalLength(&length), "decoded video length");
            if (length < (markers ? w * 4ull * h : w * 3ull * h / 2))
                return fail("short decoded video sample");
            if (!frames)
                videoStart = stamp;
            if (timeline)
                videoTimes.push_back(stamp);
            if (markers) {
                // A single decoded RGB32 marker for controlled sequence tests, not an image-quality metric.
                ComPtr<IMFMediaBuffer> buffer;
                CHECK(sample->GetBufferByIndex(0, &buffer), "decoded video buffer");
                BYTE* bytes = nullptr;
                DWORD size = 0;
                CHECK(buffer->Lock(&bytes, nullptr, &size), "video lock");
                const unsigned green = size >= 4 ? bytes[1] : 0;
                CHECK(buffer->Unlock(), "video unlock");
                if (size < 4)
                    return fail("short decoded video buffer");
                videoGreen.push_back(green);
            }
            ++frames;
            lastTime = stamp;
            videoEnd = stamp + duration;
        }
        progress.report(frames, pcmFrames);
    }
    progress.report(frames, pcmFrames, true);
    MFShutdown();
    const double videoDuration = static_cast<double>(videoEnd - videoStart) / 1e7;
    const double audioDuration = static_cast<double>(audioEnd - audioStart) / 1e7;
    std::printf(R"({"result":"ok","frames":%zu,"width":%u,"height":%u,"last_s":%.6f,"video_duration_s":%.6f,)"
                R"("has_audio":%s,"audio_pcm_frames":%llu,"audio_rate":%u,"audio_channels":%u,"audio_peak":%.6f,)"
                R"("audio_duration_s":%.6f,"av_delta_s":%.6f,"av_start_delta_s":%.6f)",
                frames, w, h, static_cast<double>(lastTime) / 1e7, videoDuration, pcmFrames ? "true" : "false",
                static_cast<unsigned long long>(pcmFrames), audioRate, channels, peak / 32768.0, audioDuration,
                audioDuration - videoDuration, static_cast<double>(audioStart - videoStart) / 1e7);
    std::printf(R"(,"video_matrix":"%s")", matrix == MFVideoTransferMatrix_BT709   ? "bt709"
                                           : matrix == MFVideoTransferMatrix_BT601 ? "bt601"
                                                                                   : "unknown");
    if (timeline) {
        std::printf(",\"video_pts_100ns\":[");
        for (size_t i = 0; i < videoTimes.size(); ++i) std::printf("%s%lld", i ? "," : "", videoTimes[i] - videoStart);
        if (markers)
            std::printf("],\"video_green8\":[");
        for (size_t i = 0; i < videoGreen.size(); ++i) std::printf("%s%u", i ? "," : "", videoGreen[i]);
        std::printf("],\"pcm_windows\":[");
        for (size_t i = 0; i < windows.size(); ++i) {
            const auto& window = windows[i];
            std::printf("%s[%lld,%d,%d]", i ? "," : "", window.stamp - videoStart, window.left, window.right);
        }
        std::printf("],\"pcm_shape\":[");
        for (size_t i = 0; i < windows.size(); ++i) {
            const auto& shape = windows[i];
            std::printf("%s[%d,%d]", i ? "," : "", shape.similarity[0], shape.similarity[1]);
        }
        std::printf("]");
    }
    std::printf("}\n");
    return frames > 0 ? 0 : 1;
}

int main(int argc, char** argv) {
    const bool telemetry = argc > 1 && std::string_view(argv[argc - 1]) == "--progress";
    if (telemetry)
        --argc;
    MediaProgress progress(telemetry);
    if ((argc == 3 || (argc == 4 && (std::string(argv[3]) == "--timeline" || std::string(argv[3]) == "--markers"))) &&
        std::string(argv[1]) == "--verify")
        return verify(argv[2], argc == 4, argc == 4 && std::string(argv[3]) == "--markers", progress);
    std::vector<std::string> positional;
    unsigned fps = 60, kbps = 0, follow = 0;
    bool mux = false, raw = false;
    std::string prefix = "frame-", audioPath;
    for (int i = 1; i < argc; ++i) {
        std::string a = argv[i];
        if (a == "--fps" && i + 1 < argc) fps = static_cast<unsigned>(std::atoi(argv[++i]));
        else if (a == "--kbps" && i + 1 < argc) kbps = static_cast<unsigned>(std::atoi(argv[++i]));
        else if (a == "--prefix" && i + 1 < argc) prefix = argv[++i];
        else if (a == "--audio" && i + 1 < argc)
            audioPath = argv[++i];
        else if (a == "--mux")
            mux = true;
        else if ((a == "--follow" || a == "--raw") && i + 1 < argc) {
            raw = a == "--raw";
            const std::string_view count(argv[++i]);
            const auto parsed = std::from_chars(count.data(), count.data() + count.size(), follow);
            if (parsed.ec != std::errc{} || parsed.ptr != count.data() + count.size() || !follow)
                return fail("expected positive frame count");
        } else
            positional.push_back(a);
    }
    if (positional.size() != 2 || fps == 0)
        return fail(
            "usage: nova_mp4 <frames-dir> <out.mp4> [--fps N] [--kbps N] [--prefix frame-] [--audio mix.wav | --follow "
            "N] or --mux <video.mp4> <out.mp4> --audio mix.wav [--fps N]");
    if ((mux && (follow || audioPath.empty())) || (follow && !audioPath.empty()))
        return fail("follow encodes video only, mux needs an audio track");
    CHECK(CoInitializeEx(nullptr, COINIT_MULTITHREADED), "CoInitializeEx");
    CHECK(MFStartup(MF_VERSION), "MFStartup");
    DWORD stream = 0;
    ComPtr<IMFSourceReader> video;
    ComPtr<IMFMediaType> compressed;
    UINT32 width = 0, height = 0;
    std::vector<fs::path> files;
    nova::Image img;
    auto readRaw = [&]() {
        auto receive = [](void* data, size_t bytes) {
            size_t offset = 0;
            while (offset < bytes) {
                DWORD n = 0;
                if (!ReadFile(GetStdHandle(STD_INPUT_HANDLE), static_cast<BYTE*>(data) + offset,
                              static_cast<DWORD>(bytes - offset), &n, nullptr) ||
                    n == 0)
                    return false;
                offset += n;
            }
            return true;
        };
        uint32_t size[2]{};
        if (!receive(size, sizeof(size)) || !size[0] || !size[1] || size[0] > 16384 || size[1] > 16384 ||
            (img.width && (size[0] != img.width || size[1] != img.height)))
            return false;
        img.width = size[0];
        img.height = size[1];
        img.rgba.resize(img.width * img.height * 4ull);
        return receive(img.rgba.data(), img.rgba.size());
    };
    auto filename = [&](size_t index) {
        return follow ? fs::path(positional[0]) / std::format("{}{:04}.png", prefix, index + 1) : files[index];
    };
    if (mux) {
        CHECK(MFCreateSourceReaderFromURL(fs::path(positional[0]).wstring().c_str(), nullptr, &video),
              "open encoded video");
        CHECK(video->GetNativeMediaType(videoId, 0, &compressed), "compressed video type");
        GUID codec{};
        CHECK(compressed->GetGUID(MF_MT_SUBTYPE, &codec), "video codec");
        if (codec != MFVideoFormat_H264)
            return fail("mux needs H.264 video");
        CHECK(MFGetAttributeSize(compressed.Get(), MF_MT_FRAME_SIZE, &width, &height), "video size");
        CHECK(video->SetCurrentMediaType(videoId, nullptr, compressed.Get()), "read compressed video");
    } else {
        if (raw) {
            if (!readRaw())
                return fail("invalid first RGBA frame");
        } else {
            if (!follow)
                files = frameFiles(positional[0], prefix);
            if (follow ? std::getchar() != 'F' : files.empty())
                return fail("no complete PNG frames");
            auto first = nova::readPng(filename(0));
            if (!first)
                return fail("cannot read first frame");
            img = first.takeValue();
        }
        width = (img.width + 1) & ~1u;
        height = (img.height + 1) & ~1u;
        if (width * 4ull * height > MAXDWORD)
            return fail("video frame exceeds the media buffer size limit");
        if (kbps == 0)
            kbps = std::max<unsigned>(4000,
                                      static_cast<unsigned>(static_cast<double>(width) * height * fps * 0.12 / 1000.0));
    }
    const fs::path destination(positional[1]);
    std::error_code same;
    if ((mux && fs::equivalent(positional[0], destination, same)) ||
        (!audioPath.empty() && fs::equivalent(audioPath, destination, same)))
        return fail("output must differ from input tracks");
    ComPtr<IMFAttributes> attrs;
    CHECK(MFCreateAttributes(&attrs, 2), "writer attributes");
    attrs->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1);
    attrs->SetUINT32(MF_SINK_WRITER_DISABLE_THROTTLING, 1);
    const auto parent = fs::path(positional[1]).parent_path();
    if (!parent.empty())
        fs::create_directories(parent);
    ComPtr<IMFSinkWriter> writer;
    CHECK(MFCreateSinkWriterFromURL(fs::path(positional[1]).wstring().c_str(), nullptr, attrs.Get(), &writer), "MFCreateSinkWriterFromURL");

    if (mux) {
        CHECK(writer->AddStream(compressed.Get(), &stream), "add compressed video");
        CHECK(writer->SetInputMediaType(stream, compressed.Get(), nullptr), "copy compressed video");
    } else {
        ComPtr<IMFMediaType> out;
        MFCreateMediaType(&out);
        out->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
        out->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
        out->SetUINT32(MF_MT_AVG_BITRATE, kbps * 1000);
        CHECK(videoColor(out.Get()), "encoded video color");
        out->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
        out->SetUINT32(MF_MT_MPEG2_PROFILE, 100);  // High
        MFSetAttributeSize(out.Get(), MF_MT_FRAME_SIZE, width, height);
        MFSetAttributeRatio(out.Get(), MF_MT_FRAME_RATE, fps, 1);
        MFSetAttributeRatio(out.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
        CHECK(writer->AddStream(out.Get(), &stream), "AddStream (H.264 encoder)");

        ComPtr<IMFMediaType> in;
        MFCreateMediaType(&in);
        in->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
        in->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
        CHECK(videoColor(in.Get()), "input video color");
        in->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
        in->SetUINT32(MF_MT_DEFAULT_STRIDE, width);
        MFSetAttributeSize(in.Get(), MF_MT_FRAME_SIZE, width, height);
        MFSetAttributeRatio(in.Get(), MF_MT_FRAME_RATE, fps, 1);
        MFSetAttributeRatio(in.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
        CHECK(writer->SetInputMediaType(stream, in.Get(), nullptr), "SetInputMediaType");
    }
    DWORD audioStream = 0;
    ComPtr<IMFSourceReader> audio;
    if (!audioPath.empty()) {
        CHECK(MFCreateSourceReaderFromURL(fs::path(audioPath).wstring().c_str(), nullptr, &audio), "open mix");
        ComPtr<IMFMediaType> pcm, aac;
        CHECK(MFCreateMediaType(&pcm), "create PCM type");
        CHECK(MFCreateMediaType(&aac), "create AAC type");
        CHECK(audioType(pcm.Get(), false), "PCM format");
        CHECK(audioType(aac.Get(), true), "AAC format");
        CHECK(audio->SetCurrentMediaType(audioId, nullptr, pcm.Get()), "read stereo 48 kHz PCM");
        CHECK(writer->AddStream(aac.Get(), &audioStream), "add AAC stream");
        CHECK(writer->SetInputMediaType(audioStream, pcm.Get(), nullptr), "PCM to AAC");
    }
    CHECK(writer->BeginWriting(), "BeginWriting");

    const UINT32 sourceWidth = img.width, sourceHeight = img.height;
    const size_t total = follow ? follow : files.size();
    // Bound decoded RGBA storage independently of clip length. A closed pipe cancels the pending sequence.
    const size_t ahead = (mux || raw) ? 0 : std::clamp<size_t>((96ull << 20) / (width * 4ull * height), 1, 4);
    std::deque<std::future<nova::Result<nova::Image>>> pending;
    size_t scheduled = 1;
    LONGLONG frame = 0, pcmFrames = 0;
    for (;;) {
        ComPtr<IMFSample> sample;
        bool finished = false;
        if (mux) {
            DWORD flags = 0;
            CHECK(video->ReadSample(videoId, 0, nullptr, &flags, nullptr, &sample), "read H.264 sample");
            if (flags & (MF_SOURCE_READERF_ERROR | MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED))
                return fail("compressed video changed or unreadable");
            finished = (flags & MF_SOURCE_READERF_ENDOFSTREAM) != 0;
            if (sample)
                ++frame;
        } else {
            if (raw && frame != 0) {
                if (!readRaw())
                    return fail("incomplete or resized RGBA frame");
            } else if (frame != 0) {
                auto read = pending.front().get();
                pending.pop_front();
                if (!read)
                    return fail("cannot read " + filename(static_cast<size_t>(frame)).filename().string());
                img = read.takeValue();
            }
            if (img.width != sourceWidth || img.height != sourceHeight)
                return fail("frame dimensions changed at " + filename(static_cast<size_t>(frame)).filename().string());
            while (scheduled < total && pending.size() < ahead) {
                if (follow && std::getchar() != 'F')
                    return fail("capture stopped before all frames arrived");
                pending.push_back(std::async(std::launch::async, nova::readPng, filename(scheduled++)));
            }
            const LONGLONG time = frame * 10'000'000LL / fps;
            const LONGLONG next = ++frame * 10'000'000LL / fps;
            ComPtr<IMFMediaBuffer> buffer;
            const DWORD bytes = width * height * 3 / 2;
            CHECK(MFCreateMemoryBuffer(bytes, &buffer), "MFCreateMemoryBuffer");
            BYTE* dst = nullptr;
            CHECK(buffer->Lock(&dst, nullptr, nullptr), "lock video input");
            writeNv12(img, dst, width, height);
            CHECK(buffer->Unlock(), "unlock video input");
            CHECK(buffer->SetCurrentLength(bytes), "video input length");
            CHECK(MFCreateSample(&sample), "create video sample");
            CHECK(sample->AddBuffer(buffer.Get()), "attach video input");
            CHECK(sample->SetSampleTime(time), "video timestamp");
            CHECK(sample->SetSampleDuration(next - time), "video duration");
            finished = static_cast<size_t>(frame) == total;
        }
        if (sample)
            CHECK(writer->WriteSample(stream, sample.Get()), "WriteSample");
        progress.report(static_cast<uint64_t>(frame), static_cast<uint64_t>(pcmFrames));
        while (audio && (pcmFrames * fps < frame * 48000 || finished)) {
            DWORD flags = 0;
            ComPtr<IMFSample> block;
            CHECK(audio->ReadSample(audioId, 0, nullptr, &flags, nullptr, &block), "read PCM");
            if (flags & MF_SOURCE_READERF_ERROR)
                return fail("PCM read failed");
            if (flags & MF_SOURCE_READERF_ENDOFSTREAM)
                audio.Reset();
            if (!block)
                continue;
            DWORD size = 0;
            CHECK(block->GetTotalLength(&size), "PCM size");
            if (size % 4)
                return fail("partial stereo PCM frame");
            const LONGLONG start = pcmFrames * 10'000'000LL / 48000;
            pcmFrames += size / 4;
            CHECK(block->SetSampleTime(start), "PCM timestamp");
            CHECK(block->SetSampleDuration(pcmFrames * 10'000'000LL / 48000 - start), "PCM duration");
            CHECK(writer->WriteSample(audioStream, block.Get()), "write AAC");
            progress.report(static_cast<uint64_t>(frame), static_cast<uint64_t>(pcmFrames));
        }
        if (finished)
            break;
    }
    if (!audioPath.empty() && pcmFrames * fps != frame * 48000)
        return fail("mix length differs from frame sequence");
    progress.report(static_cast<uint64_t>(frame), static_cast<uint64_t>(pcmFrames), true);
    CHECK(writer->Finalize(), "Finalize");
    MFShutdown();
    std::error_code ec;
    std::printf("{\"result\":\"ok\",\"frames\":%zu,\"width\":%u,\"height\":%u,\"fps\":%u,\"kbps\":%u,\"bytes\":%llu}\n",
                static_cast<size_t>(frame), width, height, fps, kbps,
                static_cast<unsigned long long>(fs::file_size(positional[1], ec)));
    return 0;
}
