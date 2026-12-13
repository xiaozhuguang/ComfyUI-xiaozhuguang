"""Exercise the installed hooks without importing ComfyUI or loading models."""
import asyncio
import logging
import runpy
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import patch


class LoopPrivacyTest(unittest.TestCase):
    def test_loop_reports(self):
        events = []
        saved = []
        handler = logging.Handler()
        handler.emit = lambda record: events.append(("file", record.msg))
        root = logging.getLogger()
        root.addHandler(handler)
        self.addCleanup(root.removeHandler, handler)

        class SaveImage:
            def save_images(self, images, filename_prefix, prompt, extra_pnginfo):
                saved.append((prompt, extra_pnginfo))
        binary = NS(PREVIEW_IMAGE_WITH_METADATA=1, UNENCODED_PREVIEW_IMAGE=2)

        class Server:
            def send_sync(self, event, data, sid=None):
                events.append((event, data))

        class Log:
            def write(self, data):
                events.append(("log", data))

        async def execute(server, graph, caches, node):
            Log().write(node)
            handler.handle(logging.makeLogRecord({"msg": node}))
            SaveImage().save_images([], prompt=node, extra_pnginfo=node)
            server.send_sync(2, ("PNG", object(), 512))
            server.send_sync("executed", {"node": node})
            server.send_sync("progress", {"node": node, "detail": node})
            server.send_sync(1, (None, {"node_id": node}))
            server.send_sync(2, ("PNG", object(), 512))
            # ComfyUI reports the outer loop end as the real node.
            return "failure", {"node_id": "end", "exception_message": node}, Exception()

        class Executor:
            def add_message(self, run, event, data, broadcast):
                events.append((event, data))

            async def execute_async(self, prompt):
                for node in parents:
                    _, error, _ = await execution.execute(Server(), graph, None, node)
                    self.add_message(None, "execution_error", error, False)
                Server().send_sync("execution_cached", {"nodes": list(parents)})
                Server().send_sync("progress_state", {"nodes": dict(parents)})
                return NS(history_result={key: dict(parents) for key in ("outputs", "meta")})

        execution = NS(PromptExecutor=Executor, execute=execute, nodes=NS(SaveImage=SaveImage))
        modules = {"execution": execution, "app.logger": NS(LogInterceptor=Log),
                   "server": NS(PromptServer=Server, BinaryEventTypes=binary)}
        privacy = runpy.run_path(str(Path(__file__).resolve().parents[1] /
                                     "_xzg_tool" / "execution_privacy.py"))
        with patch.dict(sys.modules, modules):
            privacy["install"]({"Encrypted"})
        clone = "end.1.0.2"
        ordinary = "end.1.0.3"
        parents = {"box.0.0.a": "box", clone: "end", clone + ".0.0.b": clone,
                   "nested": clone + ".0.0.b", ordinary: "end"}
        graph = NS(get_parent_node_id=parents.get,
                   get_display_node_id=lambda n: "box" if n == clone else "end")
        prompt = {"box": {"class_type": "Encrypted"}, "end": {"class_type": "Loop"}}
        async def run_checked(data):
            result = await Executor().execute_async(data)
            self.assertIsNone(privacy["_dynamic_prompt"].get())
            self.assertFalse(privacy["_protected_nodes"].get())
            return result

        result = asyncio.run(run_checked(prompt))
        for entries in result.history_result.values():
            self.assertEqual(list(entries), [ordinary])
        self.assertEqual(list(events[-1][1]["nodes"]), [ordinary])
        self.assertEqual(events[-2][1]["nodes"], [ordinary])
        self.assertEqual(saved, [(None, None)] * 4 + [(ordinary, ordinary)])
        self.assertEqual(sum(k == 2 for k, _ in events), 2)
        self.assertEqual([d["detail"] for k, d in events if k == "progress" and "detail" in d],
                         [ordinary])
        for kind in ("log", "file", "executed", 1):
            self.assertEqual(sum(k == kind for k, _ in events), 1)
        self.assertEqual([d["node"] for k, d in events if k == "progress"],
                         ["box"] * 4 + [ordinary])
        errors = [d for k, d in events if k == "execution_error"]
        self.assertEqual([d["node_id"] for d in errors], ["box"] * 4 + ["end"])
        self.assertTrue(all(d["current_inputs"] == {} for d in errors[:-1]))
        self.assertEqual(errors[-1]["exception_message"], ordinary)
        events.clear()
        result = asyncio.run(run_checked({"end": prompt["end"]}))
        self.assertEqual(result.history_result["meta"], parents)


if __name__ == "__main__":
    unittest.main()
