#include "nova/platform/adapter.h"

#include <d3d12.h>
#include <dxgi1_6.h>
#include <wrl/client.h>

#include <algorithm>
#include <charconv>
#include <format>

namespace nova::platform {
namespace {

using Microsoft::WRL::ComPtr;

std::string narrow(const wchar_t* text) {
    int needed = WideCharToMultiByte(CP_UTF8, 0, text, -1, nullptr, 0, nullptr, nullptr);
    if (needed <= 1) {
        return {};
    }
    std::string out(static_cast<size_t>(needed - 1), '\0');
    WideCharToMultiByte(CP_UTF8, 0, text, -1, out.data(), needed, nullptr, nullptr);
    return out;
}

template <class T>
bool query(ID3D12Device* device, D3D12_FEATURE feature, T& data) {
    data = {};
    return SUCCEEDED(device->CheckFeatureSupport(feature, &data, sizeof(T)));
}

void probeCapabilities(IDXGIAdapter1* adapter, AdapterInfo& info) {
    info.probed = true;
    ComPtr<ID3D12Device> device;
    if (FAILED(D3D12CreateDevice(adapter, D3D_FEATURE_LEVEL_11_0, IID_PPV_ARGS(&device)))) {
        info.d3d12 = false;
        info.missingRequired.push_back("D3D12 device creation");
        return;
    }
    info.d3d12 = true;

    const D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_12_2, D3D_FEATURE_LEVEL_12_1, D3D_FEATURE_LEVEL_12_0,
                                        D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0};
    D3D12_FEATURE_DATA_FEATURE_LEVELS fl{};
    fl.NumFeatureLevels = static_cast<UINT>(std::size(levels));
    fl.pFeatureLevelsRequested = levels;
    if (SUCCEEDED(device->CheckFeatureSupport(D3D12_FEATURE_FEATURE_LEVELS, &fl, sizeof(fl)))) {
        info.featureLevel = static_cast<int>(fl.MaxSupportedFeatureLevel);
    }
    for (int sm = D3D_HIGHEST_SHADER_MODEL; sm >= D3D_SHADER_MODEL_6_0; --sm) {
        D3D12_FEATURE_DATA_SHADER_MODEL data{};
        data.HighestShaderModel = static_cast<D3D_SHADER_MODEL>(sm);
        if (SUCCEEDED(device->CheckFeatureSupport(D3D12_FEATURE_SHADER_MODEL, &data, sizeof(data)))) {
            info.shaderModel = static_cast<int>(data.HighestShaderModel);
            break;
        }
    }
    D3D12_FEATURE_DATA_ARCHITECTURE1 arch{};
    arch.NodeIndex = 0;
    if (SUCCEEDED(device->CheckFeatureSupport(D3D12_FEATURE_ARCHITECTURE1, &arch, sizeof(arch)))) {
        info.integrated = arch.UMA == TRUE && !info.software;
    }

    // PLAN section 2.2 required capabilities.
    if (info.featureLevel < D3D_FEATURE_LEVEL_12_2) info.missingRequired.push_back("Feature Level 12_2");
    if (info.shaderModel < D3D_SHADER_MODEL_6_6) info.missingRequired.push_back("Shader Model 6.6");
    D3D12_FEATURE_DATA_D3D12_OPTIONS o0;
    if (!query(device.Get(), D3D12_FEATURE_D3D12_OPTIONS, o0) || o0.ResourceBindingTier < D3D12_RESOURCE_BINDING_TIER_3)
        info.missingRequired.push_back("Resource Binding Tier 3");
    D3D12_FEATURE_DATA_D3D12_OPTIONS5 o5;
    if (!query(device.Get(), D3D12_FEATURE_D3D12_OPTIONS5, o5) || o5.RaytracingTier < D3D12_RAYTRACING_TIER_1_1)
        info.missingRequired.push_back("DXR 1.1");
    D3D12_FEATURE_DATA_D3D12_OPTIONS6 o6;
    if (!query(device.Get(), D3D12_FEATURE_D3D12_OPTIONS6, o6) || o6.VariableShadingRateTier < D3D12_VARIABLE_SHADING_RATE_TIER_2)
        info.missingRequired.push_back("Variable Rate Shading Tier 2");
    D3D12_FEATURE_DATA_D3D12_OPTIONS7 o7;
    if (!query(device.Get(), D3D12_FEATURE_D3D12_OPTIONS7, o7)) {
        info.missingRequired.push_back("Mesh Shader Tier 1");
        info.missingRequired.push_back("Sampler Feedback 0.9");
    } else {
        if (o7.MeshShaderTier < D3D12_MESH_SHADER_TIER_1) info.missingRequired.push_back("Mesh Shader Tier 1");
        if (o7.SamplerFeedbackTier < D3D12_SAMPLER_FEEDBACK_TIER_0_9) info.missingRequired.push_back("Sampler Feedback 0.9");
    }
}

}  // namespace

std::vector<AdapterInfo> enumerateAdapters(bool probeAll) {
    std::vector<AdapterInfo> result;
    ComPtr<IDXGIFactory6> factory;
    if (FAILED(CreateDXGIFactory2(0, IID_PPV_ARGS(&factory)))) {
        return result;
    }
    ComPtr<IDXGIAdapter1> adapter;
    for (UINT i = 0; factory->EnumAdapterByGpuPreference(i, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE,
                                                        IID_PPV_ARGS(&adapter)) != DXGI_ERROR_NOT_FOUND;
         ++i) {
        DXGI_ADAPTER_DESC1 desc{};
        adapter->GetDesc1(&desc);
        AdapterInfo info;
        info.index = i;
        info.name = narrow(desc.Description);
        info.vendorId = desc.VendorId;
        info.deviceId = desc.DeviceId;
        info.dedicatedVramMB = desc.DedicatedVideoMemory / (1024 * 1024);
        info.luidHigh = desc.AdapterLuid.HighPart;
        info.luidLow = desc.AdapterLuid.LowPart;
        info.software = (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) != 0;
        for (const AdapterInfo& earlier : result) {
            if (earlier.vendorId == info.vendorId && earlier.deviceId == info.deviceId && earlier.name == info.name) {
                info.duplicate = true;
            }
        }
        if (probeAll && !info.software) {
            probeCapabilities(adapter.Get(), info);
        }
        result.push_back(std::move(info));
        adapter.Reset();
    }
    return result;
}

void probeAdapter(AdapterInfo& info) {
    if (info.probed) {
        return;
    }
    if (info.software) {
        info.probed = true;
        info.missingRequired.push_back("hardware GPU");
        return;
    }
    ComPtr<IDXGIFactory6> factory;
    ComPtr<IDXGIAdapter1> adapter;
    LUID luid{info.luidLow, static_cast<LONG>(info.luidHigh)};
    if (FAILED(CreateDXGIFactory2(0, IID_PPV_ARGS(&factory))) || FAILED(factory->EnumAdapterByLuid(luid, IID_PPV_ARGS(&adapter)))) {
        info.probed = true;
        info.missingRequired.push_back("adapter is no longer present");
        return;
    }
    probeCapabilities(adapter.Get(), info);
}

Result<AdapterRequest> parseAdapterRequest(const std::string& text) {
    AdapterRequest request;
    if (text == "auto" || text.empty()) {
        request.preference = AdapterPreference::Auto;
    } else if (text == "discrete") {
        request.preference = AdapterPreference::Discrete;
    } else if (text == "integrated") {
        request.preference = AdapterPreference::Integrated;
    } else {
        uint32_t index = 0;
        auto [end, ec] = std::from_chars(text.data(), text.data() + text.size(), index);
        if (ec != std::errc() || end != text.data() + text.size()) {
            return makeError(err::APP_1, "adapter must be auto, discrete, integrated or an index, got '" + text + "'");
        }
        request.preference = AdapterPreference::Index;
        request.index = index;
    }
    return request;
}

Result<AdapterInfo> selectAdapter(std::vector<AdapterInfo>& adapters, const AdapterRequest& request) {
    AdapterInfo* chosen = nullptr;
    auto eligible = [&](AdapterInfo& a) {
        return !a.duplicate && !a.software && (request.preference != AdapterPreference::Discrete || !a.integrated);
    };
    switch (request.preference) {
        case AdapterPreference::Auto:
        case AdapterPreference::Discrete: {
            // Probe in preference order and stop at the first adapter that qualifies: later adapters are never touched.
            // `integrated` is only known after probing, so Discrete probes each candidate before excluding it.
            AdapterInfo* firstReal = nullptr;
            for (AdapterInfo& a : adapters) {
                if (a.duplicate || a.software) continue;
                probeAdapter(a);
                if (!eligible(a)) continue;
                if (!firstReal) firstReal = &a;
                if (a.meetsRequirements()) {
                    chosen = &a;
                    break;
                }
            }
            if (!chosen) chosen = firstReal;  // nothing qualifies: report against the best candidate
            break;
        }
        case AdapterPreference::Integrated:
            for (AdapterInfo& a : adapters) {
                if (a.duplicate || a.software) continue;
                probeAdapter(a);
                if (a.integrated) {
                    chosen = &a;
                    break;
                }
            }
            break;
        case AdapterPreference::Index:
            for (AdapterInfo& a : adapters) {
                if (a.index == request.index) {
                    chosen = &a;
                    probeAdapter(a);
                    break;
                }
            }
            break;
    }
    if (!chosen) {
        return makeError(err::ENV_1, "no matching GPU adapter was found");
    }
    probeAdapter(*chosen);
    if (!chosen->meetsRequirements()) {
        std::string missing;
        for (const std::string& m : chosen->missingRequired) {
            missing += (missing.empty() ? "" : ", ") + m;
        }
        return makeError(err::ENV_1, std::format("adapter {} '{}' does not meet the minimum requirements (PLAN 2.2); missing: {}",
                                                chosen->index, chosen->name, missing));
    }
    return *chosen;
}

}  // namespace nova::platform
