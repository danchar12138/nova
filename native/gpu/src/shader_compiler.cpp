#include "nova/gpu/shader_compiler.h"

#include <slang-com-ptr.h>
#include <slang.h>

#include <fstream>
#include <nlohmann/json.hpp>
#include <sstream>

#include "dxil_layout.h"
#include "nova/core/log.h"

namespace nova::gpu {
namespace {

using nlohmann::json;
namespace fs = std::filesystem;

const char* scalarName(slang::TypeReflection::ScalarType type) {
    switch (type) {
        case slang::TypeReflection::Float32: return "float";
        case slang::TypeReflection::Float16: return "half";
        case slang::TypeReflection::Float64: return "double";
        case slang::TypeReflection::Int32: return "int";
        case slang::TypeReflection::UInt32: return "uint";
        case slang::TypeReflection::Int16: return "int16";
        case slang::TypeReflection::UInt16: return "uint16";
        case slang::TypeReflection::Int64: return "int64";
        case slang::TypeReflection::UInt64: return "uint64";
        case slang::TypeReflection::Bool: return "bool";
        case slang::TypeReflection::Int8: return "int8";
        case slang::TypeReflection::UInt8: return "uint8";
        default: return "unknown";
    }
}

json describeType(slang::TypeLayoutReflection* layout) {
    json out;
    const size_t size = layout->getSize(SLANG_PARAMETER_CATEGORY_UNIFORM);
    out["size"] = size;
    switch (layout->getKind()) {
        case slang::TypeReflection::Kind::Struct: {
            out["kind"] = "struct";
            json fields = json::array();
            for (unsigned i = 0; i < layout->getFieldCount(); ++i) {
                slang::VariableLayoutReflection* field = layout->getFieldByIndex(i);
                json f = describeType(field->getTypeLayout());
                f["name"] = field->getName() ? field->getName() : "";
                f["offset"] = field->getOffset(SLANG_PARAMETER_CATEGORY_UNIFORM);
                fields.push_back(std::move(f));
            }
            out["fields"] = std::move(fields);
            break;
        }
        case slang::TypeReflection::Kind::Array:
            out["kind"] = "array";
            out["count"] = layout->getElementCount();
            out["stride"] = layout->getElementStride(SLANG_PARAMETER_CATEGORY_UNIFORM);
            out["element"] = describeType(layout->getElementTypeLayout());
            break;
        case slang::TypeReflection::Kind::Vector:
            out["kind"] = "vector";
            out["count"] = layout->getElementCount();
            out["scalar"] = scalarName(layout->getElementTypeLayout()->getScalarType());
            break;
        case slang::TypeReflection::Kind::Matrix:
            out["kind"] = "matrix";
            // A DXIL constant-buffer matrix occupies one 16-byte register per major vector, except the final tail.
            out["stride"] = 16;
            out["rows"] = layout->getRowCount();
            out["cols"] = layout->getColumnCount();
            out["scalar"] = scalarName(layout->getElementTypeLayout()->getScalarType());
            out["columnMajor"] = layout->getMatrixLayoutMode() == SLANG_MATRIX_LAYOUT_COLUMN_MAJOR;
            break;
        case slang::TypeReflection::Kind::Scalar:
            out["kind"] = "scalar";
            out["scalar"] = scalarName(layout->getScalarType());
            break;
        default: {
            // Resources, samplers and DescriptorHandle<T> are 8-byte {heap index, 0} pairs in the parameter block.
            out["kind"] = "handle";
            const char* name = layout->getType() ? layout->getType()->getName() : nullptr;
            out["type"] = name ? name : "";
            out["slangKind"] = static_cast<int>(layout->getKind());
            break;
        }
    }
    return out;
}

// Finds the constant buffer that carries the shader's parameters (explicit ConstantBuffer or the implicit globals).
json describeParameters(slang::ProgramLayout* program) {
    json out = {{"size", 0}, {"kind", "struct"}, {"fields", json::array()}, {"name", ""}};
    for (unsigned i = 0; i < program->getParameterCount(); ++i) {
        slang::VariableLayoutReflection* param = program->getParameterByIndex(i);
        slang::TypeLayoutReflection* type = param->getTypeLayout();
        if (type->getKind() == slang::TypeReflection::Kind::ConstantBuffer) {
            json described = describeType(type->getElementTypeLayout());
            described["name"] = param->getName() ? param->getName() : "";
            if (described["kind"] != "struct") continue;
            return described;
        }
    }
    if (slang::VariableLayoutReflection* globals = program->getGlobalParamsVarLayout()) {
        slang::TypeLayoutReflection* type = globals->getTypeLayout();
        if (type && type->getKind() == slang::TypeReflection::Kind::ConstantBuffer) type = type->getElementTypeLayout();
        if (type && type->getKind() == slang::TypeReflection::Kind::Struct && type->getSize(SLANG_PARAMETER_CATEGORY_UNIFORM) > 0) {
            json described = describeType(type);
            described["name"] = "$Globals";
            return described;
        }
    }
    return out;
}

SlangStage toSlangStage(ShaderStage stage) {
    switch (stage) {
        case ShaderStage::Compute: return SLANG_STAGE_COMPUTE;
        case ShaderStage::Vertex: return SLANG_STAGE_VERTEX;
        case ShaderStage::Pixel: return SLANG_STAGE_PIXEL;
        case ShaderStage::Mesh: return SLANG_STAGE_MESH;
        case ShaderStage::Amplitude: return SLANG_STAGE_AMPLIFICATION;
    }
    return SLANG_STAGE_COMPUTE;
}

std::string blobText(slang::IBlob* blob) {
    if (!blob || blob->getBufferSize() == 0) return {};
    return std::string(static_cast<const char*>(blob->getBufferPointer()), blob->getBufferSize());
}

}  // namespace

const char* stageName(ShaderStage stage) {
    switch (stage) {
        case ShaderStage::Compute: return "compute";
        case ShaderStage::Vertex: return "vertex";
        case ShaderStage::Pixel: return "pixel";
        case ShaderStage::Mesh: return "mesh";
        case ShaderStage::Amplitude: return "amplification";
    }
    return "compute";
}

struct ShaderCompiler::Impl {
    Slang::ComPtr<slang::IGlobalSession> global;
    std::vector<std::string> searchPathStrings;
};

ShaderCompiler::ShaderCompiler() = default;
ShaderCompiler::~ShaderCompiler() = default;

Result<std::unique_ptr<ShaderCompiler>> ShaderCompiler::create(const std::vector<fs::path>& searchPaths) {
    std::unique_ptr<ShaderCompiler> self(new ShaderCompiler());
    self->impl_ = std::make_unique<Impl>();
    if (SLANG_FAILED(slang::createGlobalSession(self->impl_->global.writeRef()))) {
        return makeError(err::SHADER_1, "cannot create the Slang global session (slang-compiler.dll missing next to nova.exe?)");
    }
    for (const fs::path& p : searchPaths) self->impl_->searchPathStrings.push_back(p.generic_string());
    return self;
}

Result<CompiledProgram> ShaderCompiler::compile(const fs::path& file, const std::vector<EntryPointRequest>& entries,
                                                const std::vector<std::string>& defines) {
    Impl& impl = *impl_;
    std::ifstream in(file, std::ios::binary);
    if (!in) return makeError(err::SHADER_2, "shader file not found: " + file.string());
    std::stringstream buffer;
    buffer << in.rdbuf();
    const std::string source = buffer.str();

    slang::TargetDesc target{};
    target.format = SLANG_DXIL;
    target.profile = impl.global->findProfile("sm_6_6");
    target.flags = 0;

    std::vector<const char*> searchPaths;
    for (const std::string& s : impl.searchPathStrings) searchPaths.push_back(s.c_str());
    // The shader's own directory resolves relative imports.
    const std::string ownDir = file.parent_path().generic_string();
    searchPaths.push_back(ownDir.c_str());

    std::vector<std::string> macroStrings;   // name, value pairs; the descriptors point into this
    macroStrings.reserve(defines.size() * 2);
    std::vector<slang::PreprocessorMacroDesc> macros;
    for (const std::string& define : defines) {
        const size_t eq = define.find('=');
        macroStrings.push_back(define.substr(0, eq));
        macroStrings.push_back(eq == std::string::npos ? "1" : define.substr(eq + 1));
    }
    for (size_t i = 0; i < defines.size(); ++i) macros.push_back({macroStrings[i * 2].c_str(), macroStrings[i * 2 + 1].c_str()});

    slang::SessionDesc desc{};
    desc.preprocessorMacros = macros.data();
    desc.preprocessorMacroCount = static_cast<SlangInt>(macros.size());
    desc.targets = &target;
    desc.targetCount = 1;
    desc.searchPaths = searchPaths.data();
    desc.searchPathCount = static_cast<SlangInt>(searchPaths.size());
    desc.defaultMatrixLayoutMode = SLANG_MATRIX_LAYOUT_COLUMN_MAJOR;

    Slang::ComPtr<slang::ISession> session;
    if (SLANG_FAILED(impl.global->createSession(desc, session.writeRef()))) {
        return makeError(err::SHADER_1, "cannot create a Slang session");
    }

    Slang::ComPtr<slang::IBlob> diagnostics;
    const std::string moduleName = file.stem().string();
    const std::string pathName = file.generic_string();
    slang::IModule* module = session->loadModuleFromSourceString(moduleName.c_str(), pathName.c_str(), source.c_str(), diagnostics.writeRef());
    if (!module) {
        return makeError(err::SHADER_1, blobText(diagnostics.get()).empty() ? "Slang could not load " + pathName : blobText(diagnostics.get()));
    }

    std::vector<slang::IComponentType*> components = {module};
    std::vector<Slang::ComPtr<slang::IEntryPoint>> entryPoints;
    for (const EntryPointRequest& request : entries) {
        Slang::ComPtr<slang::IEntryPoint> entry;
        Slang::ComPtr<slang::IBlob> entryDiag;
        if (SLANG_FAILED(module->findAndCheckEntryPoint(request.name.c_str(), toSlangStage(request.stage), entry.writeRef(), entryDiag.writeRef())) || !entry) {
            std::string text = blobText(entryDiag.get());
            return makeError(err::SHADER_2, std::format("{}: entry point '{}' ({}) not found or invalid{}{}", pathName, request.name,
                                                       stageName(request.stage), text.empty() ? "" : ":\n", text));
        }
        entryPoints.push_back(entry);
        components.push_back(entry.get());
    }

    Slang::ComPtr<slang::IComponentType> composite;
    diagnostics = nullptr;
    if (SLANG_FAILED(session->createCompositeComponentType(components.data(), static_cast<SlangInt>(components.size()), composite.writeRef(), diagnostics.writeRef()))) {
        return makeError(err::SHADER_1, blobText(diagnostics.get()));
    }
    Slang::ComPtr<slang::IComponentType> linked;
    diagnostics = nullptr;
    if (SLANG_FAILED(composite->link(linked.writeRef(), diagnostics.writeRef()))) {
        return makeError(err::SHADER_1, blobText(diagnostics.get()));
    }

    CompiledProgram program;
    program.diagnostics = blobText(diagnostics.get());
    slang::ProgramLayout* layout = linked->getLayout(0);
    for (size_t i = 0; i < entries.size(); ++i) {
        Slang::ComPtr<slang::IBlob> code;
        Slang::ComPtr<slang::IBlob> codeDiag;
        if (SLANG_FAILED(linked->getEntryPointCode(static_cast<SlangInt>(i), 0, code.writeRef(), codeDiag.writeRef())) || !code) {
            std::string text = blobText(codeDiag.get());
            return makeError(err::SHADER_1, text.empty() ? std::format("{}: code generation failed for '{}'", pathName, entries[i].name) : text);
        }
        if (std::string warnings = blobText(codeDiag.get()); !warnings.empty()) program.diagnostics += warnings;
        CompiledEntryPoint compiled;
        compiled.name = entries[i].name;
        compiled.stage = entries[i].stage;
        const auto* bytes = static_cast<const uint8_t*>(code->getBufferPointer());
        compiled.dxil.assign(bytes, bytes + code->getBufferSize());
        if (layout && static_cast<SlangUInt>(i) < layout->getEntryPointCount()) {
            SlangUInt sizes[3] = {1, 1, 1};
            layout->getEntryPointByIndex(i)->getComputeThreadGroupSize(3, sizes);
            for (int k = 0; k < 3; ++k) compiled.threadGroupSize[k] = static_cast<uint32_t>(sizes[k]);
        }
        program.entryPoints.push_back(std::move(compiled));
    }
    if (layout) {
        auto params = describeParameters(layout);
        if (!resolveDxilOffsets(params, program.entryPoints)) {
            return makeError(err::SHADER_1, pathName + ": cannot reconcile native 16-bit matrix parameter offsets with DXIL b0 reflection");
        }
        program.layoutJson = params.dump();
    }

    program.dependencies.push_back(file);
    for (SlangInt32 i = 0; i < module->getDependencyFileCount(); ++i) {
        const char* dep = module->getDependencyFilePath(i);
        if (dep) program.dependencies.push_back(fs::path(dep).lexically_normal());
    }
    return program;
}

}  // namespace nova::gpu
