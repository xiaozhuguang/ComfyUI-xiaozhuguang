import sys, types, unittest
from pathlib import Path
from unittest.mock import patch
try:
    import torch
    with patch.object(sys, "path", [str(Path(__file__).resolve().parents[3]), *sys.path]):
        from comfy.latent_formats import Wan21, Wan22
        from comfy_execution.utils import CurrentNodeContext
except ModuleNotFoundError as exc:
    raise unittest.SkipTest("Requires ComfyUI and PyTorch") from exc


class WanPreviewTest(unittest.TestCase):
    def test_preview(self):
        events = []
        ns = types.SimpleNamespace
        server = ns(client_id="test", send_sync=lambda name, data, sid: events.append(data))
        core = ns(prepare_callback=lambda *args: "original")
        custom = ns(prepare_callback=lambda *args: "original")
        sampler = type("Sampler", (), {"__module__": "wan.nodes_sampler"})
        modules = {
            "nodes": ns(NODE_CLASS_MAPPINGS={"WanAnimatePlus Sampler": sampler}),
            "latent_preview": core, "wan.latent_preview": custom,
        }
        path = Path(__file__).resolve().parents[1] / "xzg_live_video_compare.py"
        source = path.read_text("utf8")
        # Isolate ComfyUI server and model loading while exercising real tensor and JPEG paths.
        source = source[:source.index("import folder_paths")] + source[source.index("MAX_PREVIEW_FRAMES ="):]
        scope = dict(PromptServer=ns(instance=server), comfy=ns(utils=ns(
            ProgressBar=lambda steps: ns(update_absolute=lambda *args: None))))
        exec(compile(source, str(path), "exec"), scope)
        correct = scope["_correct_wan_start"]
        frame = torch.linspace(.1, .9, 32).view(32, 1, 1).expand(32, 32, 3)
        clip = torch.stack([frame * .7 + .18, frame, frame])
        fixed = correct(clip)
        torch.testing.assert_close(fixed[0], frame)
        torch.testing.assert_close(fixed[1:], clip[1:])
        cut = torch.stack([clip[0].flip(0), frame, frame])
        self.assertIs(correct(cut), cut)
        # A video decoder also has the two keys used to detect flat TAESD.
        weights = dict.fromkeys(("decoder.1.weight", "decoder.3.conv.0.weight",
                                 "decoder.7.conv.weight", "decoder.22.bias"))
        def decode_batch(x):
            self.assertEqual(tuple(x.shape), (2, 16, 1, 4, 4))
            return x[:, :3].movedim(1, -1)
        vae = ns(throw_exception_if_invalid=lambda: None, latent_channels=16, latent_dim=3,
                 first_stage_model=ns(), decode=decode_batch)
        with patch.dict(scope, folder_paths=ns(get_full_path=lambda *args: "lighttaew2_1"),
                        comfy=ns(utils=ns(load_torch_file=lambda path: weights)), VAE=lambda sd: vae):
            decode = scope["load_preview_decoder"](Wan21(), "lighttaew2_1")
            self.assertEqual(decode(torch.zeros(2, 16, 4, 4)).shape, (2, 4, 4, 3))
        window = scope["_wan_preview_window"]
        self.assertEqual(window({}), (0, 0, 0))
        self.assertEqual(window(dict(has_ref=True)), (1, 0, 0))
        self.assertEqual(window(dict(has_ref=True, wananim_decode_ref_latents=2)), (2, 0, 0))
        loop = dict(loop_ref_latents=2, start=80, refert_num=1, image_embeds={})
        self.assertEqual(window(loop), (2, 80, 1))
        loop["image_embeds"]["start_ref_image"] = object()
        self.assertEqual(window(loop), (2, 79, 1))
        node = scope["XZGWanLiveVideoCompare"]()
        model = ns(model_options={}, clone=lambda: ns(model_options={}))
        with patch.dict(sys.modules, modules):
            for fmt, module in [(Wan21, core), (Wan22, custom)]:
                if fmt is Wan22:
                    modules_map = modules["nodes"].NODE_CLASS_MAPPINGS
                    modules_map["WanAnimatePlus Samplerv2"] = modules_map.pop("WanAnimatePlus Sampler")
                patched, fallback = node.attach(model, 24, unique_id="42", tiny_vae="none")["result"]
                self.assertIsNotNone(patched)
                self.assertIs(fallback, patched)
                patched.model = ns(latent_format=fmt)
                self.assertEqual(module.prepare_callback(model, 2), "original")
                callback = module.prepare_callback(patched, 2)
                events.clear()
                for step in range(2):
                    callback(step, torch.randn(3, fmt.latent_channels, 8, 8), None, 2)
                del callback
                final = next(e for e in events if e["step"] == 2)
                self.assertEqual(final["node_id"], "42")
                self.assertEqual([f["time"] for f in final["frames"]], [0, 4/24, 8/24])
                self.assertTrue(final["deltas"])
                events.clear()
                run = dict(__name__="wan.nodes_sampler", callback=module.prepare_callback(patched, 1),
                           latent=torch.randn(5, fmt.latent_channels, 8, 8), wananim_decode_ref_latents=2)
                exec("callback(0, latent, None, 1)", run)
                self.assertEqual([f["time"] for f in events[-1]["frames"]], [0, 4/24, 8/24])
                events.clear()
                run.update(callback=module.prepare_callback(patched, 1), loop_ref_latents=2,
                           start=80, refert_num=1, image_embeds={})
                exec("callback(0, latent, None, 1)", run)
                self.assertEqual([round(f["time"] * 24) for f in events[-1]["frames"]], [84, 88])

            high, low = node.attach(model, 24, unique_id="42", tiny_vae="none", model_low=model)["result"]
            self.assertIsNot(high, low)
            self.assertFalse(model.model_options)

            def sample(branch, prompt, count):
                events.clear()
                branch.model = ns(latent_format=Wan21)
                with CurrentNodeContext(prompt, str(id(branch)), 0):
                    callback = core.prepare_callback(branch, count)
                    for step in range(count):
                        callback(step, torch.randn(3, 16, 8, 8), None, count)
                    del callback
                return max(events, key=lambda e: e["step"])

            first = sample(high, "a", 2)
            second = sample(low, "a", 3)
            self.assertEqual((first["stage"], second["stage"]), ("high", "low"))
            self.assertEqual(first["run_id"], second["run_id"])
            self.assertEqual((second["step"], second["total"], second["stage_offset"]), (5, 5, 2))
            self.assertEqual(list(dict(second["deltas"])), [2, 3, 4, 5])
            self.assertEqual(list(dict(second["timings"])), [1, 2, 3, 4, 5])
            old = sample(high, "b", 2)
            fresh = sample(low, "c", 1)
            self.assertNotEqual(old["run_id"], fresh["run_id"])
            self.assertEqual(fresh["step"], 1)
