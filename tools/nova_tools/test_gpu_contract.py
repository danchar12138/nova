"""GPU contract regressions using the same generated declarations that ship to scripts."""
import re
import unittest

from bindgen.bindgen import GPU_OUT, REPO, gpu_contract
from .cmd_api import lookup


class GpuContractTests(unittest.TestCase):
    header = (REPO / "native/gpu/include/nova/gpu/gpu.h").read_text(encoding="utf-8")
    source = (REPO / "native/gpu/src/gpu.cpp").read_text(encoding="utf-8")

    def test_native_changes_propagate_without_editing_types(self):
        generated, _, _ = gpu_contract(self.header, self.source)
        self.assertEqual(generated, GPU_OUT.read_text(encoding="utf-8"))
        header = self.header.replace("kMaxParamBytes = 128", "kMaxParamBytes = 96")
        source = self.source.replace('"depth32float"', '"testDepth"')
        changed, budget, field = gpu_contract(header, source)
        self.assertIn("MaxGpuParamBytes = 96", changed)
        self.assertIn("96 bytes", budget)
        self.assertIn("testDepth", field)
        self.assertNotIn("depth32float", changed)
        self.assertIn('"testDepth"', changed)

    def test_unknown_or_repeated_table_entries_fail_generation(self):
        for replacement in ('"depth16"', 'UNPARSED'):
            with self.subTest(replacement=replacement), self.assertRaises(SystemExit):
                gpu_contract(self.header, self.source.replace('"depth32float"', replacement))

    def test_public_lookup_exposes_native_formats_and_budget(self):
        sites = ["ComputePipeline.dispatch", "ComputePipeline.dispatchThreads", "ComputePipeline.dispatchIndirect",
                 "GraphicsPipeline.draw", "createComputePipeline", "createGraphicsPipeline"]
        result = lookup(["TextureDesc.format", "GpuTextureFormat", "GpuDepthFormat", "GpuColorFormat",
                         "MaxGpuParamBytes", "ParamValues", *sites])
        self.assertEqual(result["unresolved"], [])
        hits = {row["query"]: row["matches"][0] for row in result["results"]}
        field = hits["TextureDesc.format"]
        self.assertIn("GpuTextureFormat", field["signature"])
        self.assertIn("depth32float", field["doc"])
        self.assertNotIn("d32float", field["doc"])
        formats = re.findall(r'\{"(\w+)",\s*nvrhi::Format::\w+,\s*FormatRole::(\w+)', self.source)
        self.assertTrue(formats)
        for name, role in [("GpuTextureFormat", None), ("GpuColorFormat", "Color"), ("GpuDepthFormat", "Depth")]:
            self.assertEqual(re.findall(r'"(\w+)"', hits[name]["signature"]),
                             [key for key, kind in formats if role is None or kind == role])
        for name in ("MaxGpuParamBytes", "ParamValues"):
            self.assertIn("128 bytes", hits[name]["doc"])
            self.assertIn("DescriptorHandle<StructuredBuffer<T>>", hits[name]["doc"])
        for name in sites:
            self.assertIn("MaxGpuParamBytes", hits[name]["related"], name)
