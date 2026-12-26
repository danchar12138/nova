#pragma once

// Native API of the L1 GPU layer as seen by scripts. Every declaration marked `// @fn` becomes a function on the
// `native` object (see engine/bindings/generated/nova-native.d.ts) through tools/bindgen. `///` lines become JSDoc. Implementations live in
// src/api_gpu.cpp. BufferTransfer lets the callee validate a whole ArrayBuffer before taking ownership.

#include <cstdint>
#include <span>
#include <string>
#include <vector>

#include "nova/core/result.h"
#include "nova/gpu/gpu.h"

namespace nova::script {
struct BufferTransfer;
}

namespace nova::script::api {

// @fn
/// Creates a GPU buffer. Storage buffers get bindless descriptor indices in the result.
Result<gpu::ResourceInfo> gpuCreateBuffer(const gpu::BufferDesc& desc);

// @fn
/// Creates a texture. `srvIndex` / `uavIndex` are the heap indices shaders use through DescriptorHandle fields.
Result<gpu::ResourceInfo> gpuCreateTexture(const gpu::TextureDesc& desc);

// @fn
/// Creates a sampler. `srvIndex` is its index in the sampler heap.
Result<gpu::ResourceInfo> gpuCreateSampler(const gpu::SamplerDesc& desc);

// @fn
/// True when the GPU supports DXR 1.1 (acceleration structures and inline ray queries).
bool gpuRayTracingSupported();

// @fn
/// Creates a BLAS (from `AccelInput` vertex and index buffers) or a TLAS; `srvIndex` is the heap index shaders use.
Result<gpu::ResourceInfo> gpuCreateAccelStruct(const gpu::AccelStructDesc& desc);

// @fn
/// Records the build of a BLAS (`tlas` = the BLAS id, no instances) or the rebuild of a TLAS from instances.
Result<void> gpuBuildAccelStruct(uint64_t as, const gpu::TlasBuildArgs& instances);

// @fn
/// Compiles a Slang compute entry point and creates the pipeline. `layoutJson` describes the parameter block.
Result<gpu::PipelineInfo> gpuCreateComputePipeline(const gpu::ComputePipelineDesc& desc);

// @fn
/// Compiles a Slang vertex+pixel or mesh+pixel pipeline.
Result<gpu::PipelineInfo> gpuCreateGraphicsPipeline(const gpu::GraphicsPipelineDesc& desc);

// @fn
/// Current layout of a pipeline; differs from the creation result after a shader hot reload changed its parameters.
Result<gpu::PipelineInfo> gpuPipelineInfo(uint64_t id);

// @fn
/// Number of successful shader hot reloads of a pipeline (0 for a stale id); compare it to know when to re-read gpuPipelineInfo.
uint32_t gpuPipelineVersion(uint64_t id);

// @fn
/// Releases a GPU object once the GPU has finished every frame that may still use it.
Result<void> gpuDestroy(uint64_t id);

// @fn
/// True while the id refers to a live GPU object.
bool gpuValid(uint64_t id);

// @fn
/// Keeps (or stops keeping) a resource alive across script hot reloads.
Result<void> gpuSetPersistent(uint64_t id, bool persistent);

// @fn
/// Video memory use and budget of the adapter (what the OS currently lets this process use).
Result<gpu::VideoMemory> gpuVideoMemory();

// @fn
/// Starts a new hot-reload generation and returns its number.
uint32_t gpuBeginGeneration();

// @fn
/// Destroys every non-persistent resource created before the given generation.
void gpuReleaseBefore(uint32_t generation);

// @fn
/// Queues a buffer upload for the next frame. `offset` is in bytes.
Result<void> gpuWriteBuffer(uint64_t buffer, uint64_t offset, std::span<const uint8_t> data);

// @fn
/// Queues a texture upload. `rowPitch` is in bytes (0 = tightly packed).
Result<void> gpuWriteTexture(uint64_t texture, uint32_t mip, uint32_t layer, uint32_t rowPitch, std::span<const uint8_t> data);

// @fn
/// Clears a color texture to (r, g, b, a) or a depth texture to `depth`.
Result<void> gpuClearTexture(uint64_t texture, float r, float g, float b, float a, float depth);

// @fn
/// Records a compute dispatch. `params` is the packed parameter block (at most 128 bytes). `reads` / `writes` list the
/// resources the shader reaches through bindless handles so barriers can be placed.
Result<void> gpuDispatch(uint64_t pipeline, std::span<const uint8_t> params, uint32_t x, uint32_t y, uint32_t z,
                         const std::vector<uint64_t>& reads, const std::vector<uint64_t>& writes);

// @fn
/// Records a compute dispatch whose group counts (3 x uint32) are read from `indirectBuffer` at `indirectOffset` (a buffer with
/// the Indirect usage that a shader wrote).
Result<void> gpuDispatchIndirect(uint64_t pipeline, std::span<const uint8_t> params, uint64_t indirectBuffer, uint64_t indirectOffset,
                                 const std::vector<uint64_t>& reads, const std::vector<uint64_t>& writes);

// @fn
/// Records a draw (vertex path: `vertexCount`; mesh path: `groupsX/Y/Z`).
Result<void> gpuDraw(const gpu::DrawArgs& args, std::span<const uint8_t> params);

// @fn
/// Copies bytes between buffers.
Result<void> gpuCopyBuffer(uint64_t src, uint64_t dst, uint64_t srcOffset, uint64_t dstOffset, uint64_t size);

// @fn
/// Copies a whole texture to another texture of the same size and format.
Result<void> gpuCopyTexture(uint64_t src, uint64_t dst);

// @fn
/// Sets the device-wide idle buffer readback limit in bytes. Zero drains and disables retention. Returns the old limit.
Result<double> gpuSetReadbackCacheLimit(double bytes);

// @fn
/// Starts reading `size` bytes of a buffer back to the CPU. Returns a ticket; results arrive via gpuPollReadbacks.
Result<double> gpuReadBuffer(uint64_t buffer, uint64_t offset, uint64_t size);

// @fn
/// Transfers an entire fixed ArrayBuffer into a queued read. Validation precedes detachment. Poll for the new owner.
Result<double> gpuReadBufferReusing(uint64_t buffer, uint64_t offset, BufferTransfer storage);

// @fn
/// Starts reading a texture back to the CPU. Returns a ticket.
Result<double> gpuReadTexture(uint64_t texture);

// @fn
/// Collects finished readbacks (two frames of latency).
std::vector<gpu::ReadbackResult> gpuPollReadbacks();

// @fn
/// Shows a texture in the window: copies it over the whole render target at the end of the frame.
Result<void> gpuPresent(uint64_t texture);

// @fn
/// Starts a named pass: GPU time from here to the next pass (or the end of the frame) is reported under `name` by ctl perf.
void gpuPassBegin(std::string name);

// @fn
/// Starts a marker interval with a display name and an opaque, dimensionless timing key. Duration is in milliseconds.
/// Allocate graph identities through the public gpu.timing.allocate service. Empty keys retain unassigned legacy timing.
void gpuPassBeginTagged(std::string name, std::string timingKey);

// @fn
/// Runs a native handler (registered by the application, e.g. "streamline.frame") at this point of the frame.
/// `textures` are passed through as NVRHI textures (0 = none); `values` is handler specific.
Result<void> gpuNative(const gpu::NativeArgs& args);

// @fn
/// Calls a synchronous native service (for example "upscaler") with a JSON request and returns its JSON reply. Services run on the game thread.
Result<std::string> gpuService(const std::string& name, const std::string& requestJson);

}  // namespace nova::script::api
