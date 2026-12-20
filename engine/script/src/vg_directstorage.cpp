#include "vg_directstorage.h"

#include <windows.h>

#include <d3d12.h>
#include <dstorage.h>
#include <wrl/client.h>

#include <deque>
#include <mutex>

#include "nova/core/log.h"

namespace nova::script::api {
namespace {

using Microsoft::WRL::ComPtr;
using GetFactoryFn = HRESULT(WINAPI*)(REFIID, void**);

constexpr uint32_t kStatusSlots = 4096;

ComPtr<IDStorageFactory> factory() {
    static std::once_flag once;
    static ComPtr<IDStorageFactory> instance;
    std::call_once(once, [] {
        HMODULE dll = LoadLibraryW(L"dstorage.dll");
        if (!dll) return;
        auto get = reinterpret_cast<GetFactoryFn>(GetProcAddress(dll, "DStorageGetFactory"));
        if (!get || FAILED(get(IID_PPV_ARGS(instance.GetAddressOf())))) {
            instance.Reset();
            return;
        }
        instance->SetStagingBufferSize(256u * 1024u * 1024u);
    });
    return instance;
}

}  // namespace

struct VgDirect::Impl {
    ComPtr<IDStorageFactory> factory;
    ComPtr<IDStorageQueue> queue;
    ComPtr<IDStorageFile> file;
    ComPtr<ID3D12Fence> fence;
    ComPtr<IDStorageStatusArray> status;
    uint64_t signalled = 0;
    std::vector<uint32_t> open;   // tags of the requests queued since the last submit
    struct Batch {
        uint64_t value;
        std::vector<uint32_t> tags;
    };
    std::deque<Batch> batches;
    uint32_t inflight = 0;
};

VgDirect::VgDirect() : impl_(std::make_unique<Impl>()) {}
VgDirect::~VgDirect() {
    // Requests still in flight write into the pool: wait for them before the queue goes away.
    Impl& i = *impl_;
    if (i.fence && i.signalled > 0 && i.fence->GetCompletedValue() < i.signalled) {
        HANDLE e = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        if (e && SUCCEEDED(i.fence->SetEventOnCompletion(i.signalled, e))) WaitForSingleObject(e, 10000);
        if (e) CloseHandle(e);
    }
}

std::unique_ptr<VgDirect> VgDirect::create(ID3D12Device* device, const std::filesystem::path& path) {
    if (!device) return nullptr;
    ComPtr<IDStorageFactory> f = factory();
    if (!f) return nullptr;
    std::unique_ptr<VgDirect> d(new VgDirect());
    Impl& i = *d->impl_;
    i.factory = f;
    if (FAILED(f->OpenFile(path.c_str(), IID_PPV_ARGS(i.file.GetAddressOf())))) return nullptr;
    DSTORAGE_QUEUE_DESC qd{};
    qd.SourceType = DSTORAGE_REQUEST_SOURCE_FILE;
    qd.Capacity = DSTORAGE_MAX_QUEUE_CAPACITY;
    qd.Priority = DSTORAGE_PRIORITY_NORMAL;
    qd.Name = "nova virtual geometry";
    qd.Device = device;
    if (FAILED(f->CreateQueue(&qd, IID_PPV_ARGS(i.queue.GetAddressOf())))) return nullptr;
    if (FAILED(f->CreateStatusArray(kStatusSlots, qd.Name, IID_PPV_ARGS(i.status.GetAddressOf())))) return nullptr;
    if (FAILED(device->CreateFence(0, D3D12_FENCE_FLAG_NONE, IID_PPV_ARGS(i.fence.GetAddressOf())))) return nullptr;
    return d;
}

bool VgDirect::enqueue(const asset::VgPageEntry& entry, ID3D12Resource* pool, uint64_t destOffset, uint32_t tag) {
    Impl& i = *impl_;
    if (i.batches.size() >= kStatusSlots || i.inflight + i.open.size() >= 8000) return false;
    DSTORAGE_REQUEST r{};
    r.Options.SourceType = DSTORAGE_REQUEST_SOURCE_FILE;
    r.Options.DestinationType = DSTORAGE_REQUEST_DESTINATION_BUFFER;
    r.Source.File.Source = i.file.Get();
    r.Source.File.Offset = entry.fileOffset;
    r.Source.File.Size = entry.storedBytes;
    r.Destination.Buffer.Resource = pool;
    r.Destination.Buffer.Offset = destOffset;
    if (entry.codec == 1) {
        r.Options.CompressionFormat = DSTORAGE_COMPRESSION_FORMAT_GDEFLATE;
        r.Destination.Buffer.Size = entry.rawBytes;
        r.UncompressedSize = entry.rawBytes;
    } else {
        r.Options.CompressionFormat = DSTORAGE_COMPRESSION_FORMAT_NONE;
        r.Destination.Buffer.Size = entry.storedBytes;
        r.UncompressedSize = entry.storedBytes;
    }
    i.queue->EnqueueRequest(&r);
    i.open.push_back(tag);
    return true;
}

void VgDirect::submit() {
    Impl& i = *impl_;
    if (i.open.empty()) return;
    const uint64_t value = ++i.signalled;
    i.queue->EnqueueStatus(i.status.Get(), static_cast<uint32_t>(value % kStatusSlots));
    i.queue->EnqueueSignal(i.fence.Get(), value);
    i.queue->Submit();
    i.inflight += static_cast<uint32_t>(i.open.size());
    i.batches.push_back({value, std::move(i.open)});
    i.open.clear();
}

void VgDirect::poll(std::vector<Done>& done) {
    Impl& i = *impl_;
    if (i.batches.empty()) return;
    const uint64_t completed = i.fence->GetCompletedValue();
    while (!i.batches.empty() && i.batches.front().value <= completed) {
        // A queue-wide error record cannot attribute a failure to one of several completed batches.
        const HRESULT hr = i.status->GetHResult(static_cast<uint32_t>(i.batches.front().value % kStatusSlots));
        if (hr == E_PENDING) break;
        const bool ok = SUCCEEDED(hr);
        if (!ok) {
            DSTORAGE_ERROR_RECORD record{};
            i.queue->RetrieveErrorRecord(&record);
            log::warn(err::IO_1, "asset", "DirectStorage batch failed: 0x{:08x}", static_cast<uint32_t>(hr));
        }
        for (uint32_t tag : i.batches.front().tags) done.push_back({tag, ok});
        i.inflight -= static_cast<uint32_t>(i.batches.front().tags.size());
        i.batches.pop_front();
    }
}

uint32_t VgDirect::inflight() const { return impl_->inflight + static_cast<uint32_t>(impl_->open.size()); }

}  // namespace nova::script::api
