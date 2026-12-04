// nova_gpu_probe: enumerates DXGI adapters and reports the D3D12 capabilities that PLAN section 2.2
// requires or uses. Prints a single JSON document to stdout. Used by `nova doctor`; never shows a dialog.
//
// Values are numeric tiers as defined by the D3D12 headers (for example raytracing tier 11 = DXR 1.1,
// sampler feedback tier 90 = 0.9). A value of -1 means "could not be queried" (older runtime or driver).

#include <d3d12.h>
#include <dxgi1_6.h>
#include <wrl/client.h>

#include <cstdio>
#include <string>
#include <vector>

using Microsoft::WRL::ComPtr;

namespace {

std::string jsonEscapeWide(const wchar_t* text) {
    int needed = WideCharToMultiByte(CP_UTF8, 0, text, -1, nullptr, 0, nullptr, nullptr);
    std::string utf8(needed > 0 ? static_cast<size_t>(needed - 1) : 0, '\0');
    if (needed > 1) {
        WideCharToMultiByte(CP_UTF8, 0, text, -1, utf8.data(), needed, nullptr, nullptr);
    }
    std::string out;
    for (char c : utf8) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (static_cast<unsigned char>(c) < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned>(c));
                    out += buf;
                } else {
                    out += c;
                }
        }
    }
    return out;
}

template <typename T>
bool queryFeature(ID3D12Device* device, D3D12_FEATURE feature, T& data) {
    data = {};
    return SUCCEEDED(device->CheckFeatureSupport(feature, &data, sizeof(T)));
}

void appendInt(std::string& json, const char* key, long long value, bool comma = true) {
    char buf[96];
    std::snprintf(buf, sizeof(buf), "\"%s\":%lld%s", key, value, comma ? "," : "");
    json += buf;
}

void appendBool(std::string& json, const char* key, bool value, bool comma = true) {
    json += std::string("\"") + key + "\":" + (value ? "true" : "false") + (comma ? "," : "");
}

std::string probeHdr(IDXGIAdapter1* adapter) {
    // Reports HDR10 (PQ) capability of the displays attached to this adapter.
    std::string json = "[";
    bool first = true;
    ComPtr<IDXGIOutput> output;
    for (UINT i = 0; adapter->EnumOutputs(i, &output) != DXGI_ERROR_NOT_FOUND; ++i) {
        ComPtr<IDXGIOutput6> output6;
        if (SUCCEEDED(output.As(&output6))) {
            DXGI_OUTPUT_DESC1 desc{};
            if (SUCCEEDED(output6->GetDesc1(&desc))) {
                if (!first) json += ",";
                first = false;
                json += "{";
                json += "\"name\":\"" + jsonEscapeWide(desc.DeviceName) + "\",";
                appendBool(json, "hdr10", desc.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020);
                char buf[160];
                std::snprintf(buf, sizeof(buf), "\"max_luminance_nits\":%.1f,\"min_luminance_nits\":%.4f",
                              static_cast<double>(desc.MaxLuminance), static_cast<double>(desc.MinLuminance));
                json += buf;
                json += "}";
            }
        }
        output.Reset();
    }
    return json + "]";
}

std::string probeAdapter(IDXGIAdapter1* adapter, UINT index) {
    DXGI_ADAPTER_DESC1 desc{};
    adapter->GetDesc1(&desc);

    std::string json = "{";
    appendInt(json, "index", index);
    json += "\"name\":\"" + jsonEscapeWide(desc.Description) + "\",";
    appendInt(json, "vendor_id", desc.VendorId);
    appendInt(json, "device_id", desc.DeviceId);
    appendInt(json, "dedicated_vram_mb", static_cast<long long>(desc.DedicatedVideoMemory / (1024 * 1024)));
    appendInt(json, "shared_system_mb", static_cast<long long>(desc.SharedSystemMemory / (1024 * 1024)));
    appendBool(json, "software", (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) != 0);
    {
        char luid[48];
        std::snprintf(luid, sizeof(luid), "\"luid\":\"%08lx-%08lx\",", static_cast<unsigned long>(desc.AdapterLuid.HighPart),
                      static_cast<unsigned long>(desc.AdapterLuid.LowPart));
        json += luid;
    }

    LARGE_INTEGER umd{};
    if (SUCCEEDED(adapter->CheckInterfaceSupport(__uuidof(IDXGIDevice), &umd))) {
        char buf[96];
        std::snprintf(buf, sizeof(buf), "\"driver_version\":\"%u.%u.%u.%u\",",
                      static_cast<unsigned>(HIWORD(umd.HighPart)), static_cast<unsigned>(LOWORD(umd.HighPart)),
                      static_cast<unsigned>(HIWORD(umd.LowPart)), static_cast<unsigned>(LOWORD(umd.LowPart)));
        json += buf;
    }

    ComPtr<ID3D12Device> device;
    HRESULT hr = D3D12CreateDevice(adapter, D3D_FEATURE_LEVEL_11_0, IID_PPV_ARGS(&device));
    appendBool(json, "d3d12", SUCCEEDED(hr));
    if (FAILED(hr)) {
        json += "\"hdr\":" + probeHdr(adapter) + "}";
        return json;
    }

    json += "\"caps\":{";

    // Feature level: highest of the requested list.
    {
        const D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_12_2, D3D_FEATURE_LEVEL_12_1, D3D_FEATURE_LEVEL_12_0,
                                            D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0};
        D3D12_FEATURE_DATA_FEATURE_LEVELS fl{};
        fl.NumFeatureLevels = static_cast<UINT>(sizeof(levels) / sizeof(levels[0]));
        fl.pFeatureLevelsRequested = levels;
        long long maxFl = -1;
        if (SUCCEEDED(device->CheckFeatureSupport(D3D12_FEATURE_FEATURE_LEVELS, &fl, sizeof(fl)))) {
            maxFl = static_cast<long long>(fl.MaxSupportedFeatureLevel);
        }
        appendInt(json, "feature_level", maxFl);  // 0xc200 = 12_2
    }

    // Highest supported shader model (0x66 = 6.6).
    {
        long long best = -1;
        for (int sm = D3D_HIGHEST_SHADER_MODEL; sm >= D3D_SHADER_MODEL_6_0; --sm) {
            D3D12_FEATURE_DATA_SHADER_MODEL data{};
            data.HighestShaderModel = static_cast<D3D_SHADER_MODEL>(sm);
            if (SUCCEEDED(device->CheckFeatureSupport(D3D12_FEATURE_SHADER_MODEL, &data, sizeof(data)))) {
                best = static_cast<long long>(data.HighestShaderModel);
                break;
            }
        }
        appendInt(json, "shader_model", best);
    }

    {
        D3D12_FEATURE_DATA_D3D12_OPTIONS o{};
        bool ok = queryFeature(device.Get(), D3D12_FEATURE_D3D12_OPTIONS, o);
        appendInt(json, "resource_binding_tier", ok ? static_cast<long long>(o.ResourceBindingTier) : -1);
    }
    {
        D3D12_FEATURE_DATA_D3D12_OPTIONS5 o{};
        bool ok = queryFeature(device.Get(), D3D12_FEATURE_D3D12_OPTIONS5, o);
        appendInt(json, "raytracing_tier", ok ? static_cast<long long>(o.RaytracingTier) : -1);  // 10, 11, 12
    }
    {
        D3D12_FEATURE_DATA_D3D12_OPTIONS6 o{};
        bool ok = queryFeature(device.Get(), D3D12_FEATURE_D3D12_OPTIONS6, o);
        appendInt(json, "vrs_tier", ok ? static_cast<long long>(o.VariableShadingRateTier) : -1);
    }
    {
        D3D12_FEATURE_DATA_D3D12_OPTIONS7 o{};
        bool ok = queryFeature(device.Get(), D3D12_FEATURE_D3D12_OPTIONS7, o);
        appendInt(json, "mesh_shader_tier", ok ? static_cast<long long>(o.MeshShaderTier) : -1);
        appendInt(json, "sampler_feedback_tier", ok ? static_cast<long long>(o.SamplerFeedbackTier) : -1);
    }
    {
        D3D12_FEATURE_DATA_D3D12_OPTIONS12 o{};
        bool ok = queryFeature(device.Get(), D3D12_FEATURE_D3D12_OPTIONS12, o);
        appendInt(json, "enhanced_barriers", ok ? (o.EnhancedBarriersSupported ? 1 : 0) : -1);
    }
    {
        D3D12_FEATURE_DATA_D3D12_OPTIONS21 o{};
        bool ok = queryFeature(device.Get(), D3D12_FEATURE_D3D12_OPTIONS21, o);
        appendInt(json, "work_graphs_tier", ok ? static_cast<long long>(o.WorkGraphsTier) : -1);  // 10 = 1.0
    }
    {
        D3D12_FEATURE_DATA_ARCHITECTURE1 a{};
        a.NodeIndex = 0;
        bool ok = SUCCEEDED(device->CheckFeatureSupport(D3D12_FEATURE_ARCHITECTURE1, &a, sizeof(a)));
        appendInt(json, "uma", ok ? (a.UMA ? 1 : 0) : -1);
    }
    // Cooperative vectors have no queryable feature in the SDK this project builds with: reported as unknown.
    appendInt(json, "cooperative_vectors", -1, false);
    json += "},";
    json += "\"hdr\":" + probeHdr(adapter) + "}";
    return json;
}

}  // namespace

int main() {
    // Never show a dialog from this tool (PLAN D9).
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);

    ComPtr<IDXGIFactory6> factory;
    if (FAILED(CreateDXGIFactory2(0, IID_PPV_ARGS(&factory)))) {
        std::printf("{\"error\":\"CreateDXGIFactory2 failed\",\"adapters\":[]}\n");
        return 1;
    }

    std::string json = "{\"adapters\":[";
    bool first = true;
    ComPtr<IDXGIAdapter1> adapter;
    // High-performance order: the discrete GPU comes first on hybrid laptops.
    for (UINT i = 0; factory->EnumAdapterByGpuPreference(i, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE,
                                                        IID_PPV_ARGS(&adapter)) != DXGI_ERROR_NOT_FOUND;
         ++i) {
        if (!first) json += ",";
        first = false;
        json += probeAdapter(adapter.Get(), i);
        adapter.Reset();
    }
    json += "]}";
    std::printf("%s\n", json.c_str());
    return 0;
}
