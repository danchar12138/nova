#include "dxil_layout.h"

#include <windows.h>

#include <d3d12shader.h>
#include <dxcapi.h>
#include <wrl/client.h>

#include <nlohmann/json.hpp>

namespace nova::gpu {
namespace {

using Microsoft::WRL::ComPtr;
using nlohmann::json;

bool hasNarrowMatrix(const json& node) {
    const auto& kind = node.at("kind");
    if (kind == "struct") {
        for (const auto& field : node.at("fields")) {
            if (hasNarrowMatrix(field)) return true;
        }
    } else if (kind == "array") {
        return hasNarrowMatrix(node.at("element"));
    } else if (kind == "matrix") {
        const auto& scalar = node.at("scalar");
        return scalar == "half" || scalar == "int16" || scalar == "uint16";
    }
    return false;
}

// Field identifiers are mangled by code generation. Walk the ordered structure, preserving the public Slang names.
bool resolveMembers(json& node, ID3D12ShaderReflectionType* type, bool inArray = false) {
    D3D12_SHADER_TYPE_DESC desc{};
    if (!type || FAILED(type->GetDesc(&desc))) return false;
    if (node["kind"] == "array") {
        // DXIL describes the array and its element with a single type descriptor.
        if (inArray || node["count"] != desc.Elements) return false;
        auto& element = node["element"];
        if (desc.Elements == 0 || !resolveMembers(element, type, true)) return false;
        // A corrected member offset can also move the next structure to a later 16-byte register.
        const auto size = element.at("size").get<size_t>();
        const auto stride = (size + 15) / 16 * 16;
        node["stride"] = stride;
        node["size"] = stride * (desc.Elements - 1) + size;
        return true;
    }
    if (!inArray && desc.Elements != 0) return false;
    if (node["kind"] != "struct") return desc.Members == 0;
    auto& fields = node["fields"];
    if (desc.Members != fields.size()) return false;
    size_t end = 0;
    for (UINT i = 0; i < desc.Members; ++i) {
        auto* member = type->GetMemberTypeByIndex(i);
        D3D12_SHADER_TYPE_DESC child{};
        if (!member || FAILED(member->GetDesc(&child)) || !resolveMembers(fields[i], member)) return false;
        if (child.Offset < end) return false;
        fields[i]["offset"] = child.Offset;
        end = child.Offset + fields[i].at("size").get<size_t>();
    }
    node["size"] = end;
    return true;
}

}  // namespace

bool resolveDxilOffsets(json& params, const std::vector<CompiledEntryPoint>& entries) {
    if (!hasNarrowMatrix(params)) return true;
    // DXC can reserve more space than Slang reports for the final vector of a half matrix (ADR 0132).
    // Use the same compiler DLL already used for Slang's DXIL output, never a load-time dependency.
    static const auto create = [] {
        HMODULE dll = LoadLibraryExW(L"dxcompiler.dll", nullptr, LOAD_LIBRARY_SEARCH_APPLICATION_DIR);
        return dll ? reinterpret_cast<DxcCreateInstanceProc>(GetProcAddress(dll, "DxcCreateInstance")) : nullptr;
    }();
    ComPtr<IDxcUtils> utils;
    if (!create || FAILED(create(CLSID_DxcUtils, IID_PPV_ARGS(&utils)))) return false;
    bool found = false;
    for (const auto& entry : entries) {
        DxcBuffer data{entry.dxil.data(), entry.dxil.size(), 0};
        ComPtr<ID3D12ShaderReflection> shader;
        if (FAILED(utils->CreateReflection(&data, IID_PPV_ARGS(&shader)))) return false;
        D3D12_SHADER_DESC desc{};
        if (FAILED(shader->GetDesc(&desc))) return false;
        for (UINT i = 0; i < desc.BoundResources; ++i) {
            D3D12_SHADER_INPUT_BIND_DESC bind{};
            if (FAILED(shader->GetResourceBindingDesc(i, &bind))) return false;
            if (bind.Type != D3D_SIT_CBUFFER || bind.BindPoint != 0 || bind.Space != 0) continue;
            auto* buffer = shader->GetConstantBufferByName(bind.Name);
            D3D12_SHADER_BUFFER_DESC block{};
            if (!buffer || FAILED(buffer->GetDesc(&block)) || block.Variables != 1) return false;
            auto* variable = buffer->GetVariableByIndex(0);
            D3D12_SHADER_VARIABLE_DESC var{};
            if (!variable || FAILED(variable->GetDesc(&var)) || var.StartOffset != 0) return false;
            auto resolved = params;
            if (!resolveMembers(resolved, variable->GetType()) || resolved["size"] > var.Size) return false;
            resolved["size"] = var.Size;
            if (found && resolved != params) return false;
            params = std::move(resolved);
            found = true;
        }
    }
    return found;
}

}  // namespace nova::gpu
