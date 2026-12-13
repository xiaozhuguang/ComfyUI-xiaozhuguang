import runpy
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch


def install(executor):
    mm = SimpleNamespace(EXTRA_RESERVED_VRAM=400, unload_all_models=Mock(), soft_empty_cache=Mock())
    server = SimpleNamespace(routes=SimpleNamespace(get=lambda path: lambda f: f), send_sync=Mock())
    modules = {
        "aiohttp": SimpleNamespace(web=Mock()),
        "server": SimpleNamespace(PromptServer=SimpleNamespace(instance=server)),
        "execution": SimpleNamespace(PromptExecutor=executor),
        "comfy": SimpleNamespace(model_management=mm),
    }
    with patch.dict(sys.modules, modules):
        runpy.run_path(str(Path(__file__).resolve().parents[1] / "nodes/xzg_vram.py"))
    return mm


class VramCompatibility(unittest.IsolatedAsyncioTestCase):
    def test_unknown_executor_is_untouched(self):
        class Executor:
            async def execute_async(self, request):
                return request

        original = Executor.execute_async
        with self.assertLogs(level="WARNING"):
            install(Executor)
        self.assertIs(Executor.execute_async, original)

    async def test_partial_and_concurrent_jobs_never_unload_shared_models(self):
        class Executor:
            runs = []

            async def execute_async(self, prompt, prompt_id, extra_data, execute_outputs):
                return prompt_id

        mm = install(Executor)
        executor = Executor()
        extra = {"xzg_vram_settings": {"clean_gpu_before": True, "clean_gpu_after": True},
                 "xzg_partial_execution": True}
        data = {"extra_pnginfo": {"workflow": {"extra": extra}}}
        self.assertEqual(await executor.execute_async({}, "partial", data, []), "partial")
        extra["xzg_partial_execution"] = False
        executor.runs = [object()]
        self.assertEqual(await executor.execute_async({}, "busy", data, []), "busy")
        mm.unload_all_models.assert_not_called()
        executor.runs = []
        self.assertEqual(await executor.execute_async({}, "full", data, []), "full")
        self.assertEqual(mm.unload_all_models.call_count, 2)
