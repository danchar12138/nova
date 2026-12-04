#pragma once

// GPU adapter enumeration and selection (PLAN sections 2.2, 2.3 and 12.4). The same physical GPU can enumerate twice
// with different LUIDs on hybrid laptops (see docs/architecture/pitfalls.md): duplicates are marked and never selected.

#include <cstdint>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova::platform {

struct AdapterInfo {
    uint32_t index = 0;          // position in DXGI high-performance enumeration order
    std::string name;
    uint32_t vendorId = 0;
    uint32_t deviceId = 0;
    uint64_t dedicatedVramMB = 0;
    int64_t luidHigh = 0;
    uint32_t luidLow = 0;
    bool software = false;       // WARP or another software rasteriser
    bool integrated = false;     // unified memory architecture
    bool duplicate = false;      // second enumeration of a GPU already listed
    bool probed = false;         // capabilities below have been queried (done lazily, see probeAdapter)
    bool d3d12 = false;          // a D3D12 device could be created
    int featureLevel = 0;        // highest supported D3D_FEATURE_LEVEL (0xc200 = 12_2)
    int shaderModel = 0;         // highest supported shader model (0x66 = 6.6)
    std::vector<std::string> missingRequired;  // PLAN section 2.2 required capabilities that are not met

    bool meetsRequirements() const { return probed && d3d12 && !software && missingRequired.empty(); }
};

/// All adapters in DXGI high-performance order. Capabilities are NOT probed (creating a D3D12 device per adapter takes
/// hundreds of milliseconds): pass probeAll for tools such as `nova doctor`, otherwise selectAdapter probes on demand.
std::vector<AdapterInfo> enumerateAdapters(bool probeAll = false);

/// Creates a D3D12 device on the adapter to fill in its capabilities. Software adapters are marked as unsupported
/// without being probed. Safe to call repeatedly.
void probeAdapter(AdapterInfo& adapter);

enum class AdapterPreference { Auto, Discrete, Integrated, Index };

struct AdapterRequest {
    AdapterPreference preference = AdapterPreference::Auto;
    uint32_t index = 0;  // used when preference == Index
};

/// Parses "auto", "discrete", "integrated" or a decimal index.
Result<AdapterRequest> parseAdapterRequest(const std::string& text);

/// Picks an adapter. Auto and Discrete choose the first non-duplicate hardware adapter that meets PLAN section 2.2.
/// If the request resolves to an adapter that does not meet the requirements, returns NV-ENV-0001 listing what is
/// missing: the engine refuses to run on unsupported GPUs (PLAN section 2.2).
Result<AdapterInfo> selectAdapter(std::vector<AdapterInfo>& adapters, const AdapterRequest& request);

}  // namespace nova::platform
