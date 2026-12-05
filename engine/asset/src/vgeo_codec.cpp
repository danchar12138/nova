#include "vgeo_codec.h"

#include <windows.h>

#include <dstorage.h>
#include <wrl/client.h>

#include <mutex>

namespace nova::asset {
namespace {

using Microsoft::WRL::ComPtr;
using CreateCodecFn = HRESULT(WINAPI*)(DSTORAGE_COMPRESSION_FORMAT, UINT32, REFIID, void**);

CreateCodecFn createCodecFunction() {
    static CreateCodecFn fn = [] {
        HMODULE dll = LoadLibraryW(L"dstorage.dll");
        return dll ? reinterpret_cast<CreateCodecFn>(GetProcAddress(dll, "DStorageCreateCompressionCodec")) : nullptr;
    }();
    return fn;
}

/// One GDeflate codec per thread (the codec objects keep scratch state).
IDStorageCompressionCodec* codec() {
    thread_local ComPtr<IDStorageCompressionCodec> instance;
    thread_local bool tried = false;
    if (!tried) {
        tried = true;
        if (CreateCodecFn fn = createCodecFunction()) {
            if (FAILED(fn(DSTORAGE_COMPRESSION_FORMAT_GDEFLATE, 1, IID_PPV_ARGS(instance.GetAddressOf())))) instance.Reset();
        }
    }
    return instance.Get();
}

}  // namespace

bool vgCodecAvailable() { return createCodecFunction() != nullptr; }

bool vgCompressPage(const std::vector<uint8_t>& raw, std::vector<uint8_t>& out) {
    IDStorageCompressionCodec* c = codec();
    if (!c || raw.empty()) return false;
    out.resize(c->CompressBufferBound(raw.size()));
    size_t written = 0;
    if (FAILED(c->CompressBuffer(raw.data(), raw.size(), DSTORAGE_COMPRESSION_DEFAULT, out.data(), out.size(), &written)) || written >= raw.size()) {
        out.clear();
        return false;   // incompressible: the caller stores it raw
    }
    out.resize(written);
    return true;
}

bool vgDecompressPage(const std::vector<uint8_t>& stored, uint8_t* dst, uint32_t rawBytes) {
    IDStorageCompressionCodec* c = codec();
    if (!c) return false;
    size_t produced = 0;
    return SUCCEEDED(c->DecompressBuffer(stored.data(), stored.size(), dst, rawBytes, &produced)) && produced == rawBytes;
}

}  // namespace nova::asset
