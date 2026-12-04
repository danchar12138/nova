#include <windows.h>

#include <string>
#include <vector>

#include "nova/app/run.h"

// Use the discrete GPU on hybrid-graphics laptops (PLAN section 12.4).
extern "C" {
__declspec(dllexport) extern const DWORD NvOptimusEnablement = 0x00000001;
__declspec(dllexport) extern const int AmdPowerXpressRequestHighPerformance = 1;

// D3D12 Agility SDK: load D3D12Core.dll / d3d12SDKLayers.dll from the D3D12 folder next to the executable.
// The version must match the downloaded package (third_party/downloads.json: 1.621.0 -> 621).
__declspec(dllexport) extern const UINT D3D12SDKVersion = 621;
__declspec(dllexport) extern const char* D3D12SDKPath = ".\\D3D12\\";
}

int main(int argc, char** argv) {
    std::vector<std::string> args(argv + 1, argv + argc);
    return nova::app::runCommandLine(args);
}
