import importlib.util
import json
from pathlib import Path
import sys
import threading
import types
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

NODES = Path(__file__).resolve().parents[1] / "nodes"
package = types.ModuleType("xzg_api_translate_test")
package.__path__ = [str(NODES)]
folder_paths = types.ModuleType("folder_paths")
folder_paths.models_dir = str(Path(__file__).resolve().parents[1] / ".test_models")
spec = importlib.util.spec_from_file_location("xzg_api_translate_test.xzg_api_translate", NODES / "xzg_api_translate.py")
m = importlib.util.module_from_spec(spec)
with patch.dict(sys.modules, {package.__name__: package, "folder_paths": folder_paths}):
    spec.loader.exec_module(m)


class TranslationTest(unittest.TestCase):
    def test_local_node_model_first_and_no_api(self):
        node = m.XiaozhuguangLocalTranslate()
        fields = node.INPUT_TYPES()["required"]
        self.assertEqual(list(fields), ["gguf_model", "text", "seed", "gguf_style", "gguf_target", "gguf_unload"])
        model = fields["gguf_model"][1]["default"]
        with patch.object(m, "HyMT2Translator") as factory, patch.object(m.requests, "post") as post:
            factory.return_value.translate.return_value = ("你好",)
            self.assertEqual(getattr(node, node.FUNCTION)(model, "Hello", 0, "Default", "Chinese", True), ("你好",))
            post.assert_not_called()

    def test_gguf_style_label_is_not_sent_as_source(self):
        translator = m.HyMT2Translator()
        translator.model = "local"
        translator.llm = types.SimpleNamespace(create_chat_completion=None)
        with patch.object(translator.llm, "create_chat_completion") as chat:
            chat.return_value = {"choices": [{"message": {"content": "日落"}}]}
            for style in ("Default", "AI Prompt / Visual Tags", "Formal Business"):
                translator.translate("local", style, "Auto", "sunset", False)
                prompt = chat.call_args.kwargs["messages"][0]["content"]
                self.assertNotIn(style, prompt)
                self.assertTrue(prompt.endswith("\n\nsunset"))
                if style == "Default":
                    self.assertEqual(prompt, "Translate the following text into Chinese. Return only the translation.\n\nsunset")
                elif style == "AI Prompt / Visual Tags":
                    self.assertIn("image tags", prompt)

    def test_same_resolved_inputs_reuse_translation_and_seed_refreshes(self):
        node = m.XiaozhuguangAPITranslate()
        with patch.object(m.requests, "post") as post:
            response = post.return_value.__enter__.return_value
            response.ok = True
            response.json.return_value = {"choices": [{"message": {"content": "你好"}}]}
            inputs = ("Hello", "https://example.com/v1", "key", "model", "简体中文")
            self.assertEqual(node.translate(*inputs), ("你好",))
            self.assertEqual(node.translate(*inputs), ("你好",))
            self.assertEqual(post.call_count, 1)
            node.translate(*inputs, seed=1)
            self.assertEqual(post.call_count, 2)
            node.translate("Goodbye", *inputs[1:])
            node.translate(*inputs, instructions="Keep names")
            node.translate(*inputs[:4], "English")
            self.assertEqual(post.call_count, 5)

    def test_failed_translation_is_retried(self):
        node = m.XiaozhuguangAPITranslate()
        with patch.object(m.requests, "post") as post:
            response = post.return_value.__enter__.return_value
            response.ok = False
            response.status_code = 429
            inputs = ("Hello", "https://example.com/v1", "key", "model", "English")
            with self.assertRaises(RuntimeError):
                node.translate(*inputs)
            response.ok = True
            response.json.return_value = {"choices": [{"message": {"content": "Hello"}}]}
            self.assertEqual(node.translate(*inputs), ("Hello",))
            self.assertEqual(post.call_count, 2)

    def test_gguf_delegates_to_local_translator(self):
        class Translator:
            def __init__(self):
                self.calls = []

            def translate(self, **kwargs):
                self.calls.append(kwargs)
                return ("こんにちは",)

        translator = Translator()
        node = m.XiaozhuguangAPITranslate()
        with patch.object(m, "gguf_inputs", return_value={
                    "gguf_model": (["Hy-MT2.gguf"], {"default": "Hy-MT2.gguf"}),
                    "gguf_style": (["Default"], {"default": "Default"}),
                    "gguf_target": (["Auto", "Japanese"], {"default": "Auto"}),
                    "gguf_unload": ("BOOLEAN", {"default": False}),
                }), \
                patch.object(m, "HyMT2Translator", return_value=translator) as factory, \
                patch.object(m.requests, "post") as post:
            inputs = node.INPUT_TYPES()
            self.assertTrue(inputs["required"]["api_url"][1]["socketless"])
            self.assertFalse(inputs["required"]["text"][1].get("socketless"))
            self.assertEqual(inputs["optional"]["gguf_model"][0], ["Hy-MT2.gguf"])
            result = node.translate("Hello", "", "", "", "English", provider=m.GGUF_PROVIDER,
                                    gguf_target="Japanese", gguf_unload=True)
            self.assertEqual(result, ("こんにちは",))
            self.assertEqual(node.translate("Hello", "", "", "", "English", provider=m.GGUF_PROVIDER,
                                            gguf_target="Japanese", gguf_unload=True), result)
            factory.assert_called_once_with()
            self.assertEqual(translator.calls, [dict(model="Hy-MT2.gguf", translate_style="Default",
                                                     translate_to="Japanese", text="Hello", unload_after_run=True)])
            with self.assertRaises(ValueError):
                node.translate("Hello", "", "", "", "English", provider=m.GGUF_PROVIDER,
                               gguf_model="../other.gguf")
            post.assert_not_called()

    def test_provider_presets_and_model_override(self):
        node = m.XiaozhuguangAPITranslate()
        for provider, (address, default_model) in m.PROVIDERS.items():
            if address is None:
                continue
            for model in ("", "my-model"):
                with self.subTest(provider=provider, model=model), patch.object(m.requests, "post") as post:
                    response = post.return_value.__enter__.return_value
                    response.ok = True
                    response.json.return_value = {"choices": [{"message": {"content": "你好"}}]}
                    self.assertEqual(node.translate("Hello", "ignored", "key", model, "简体中文", provider=provider)[0], "你好")
                    self.assertEqual(post.call_args.args[0], address + "/chat/completions")
                    self.assertEqual(post.call_args.kwargs["json"]["model"], model or default_model)

    def test_mixed_language_over_http(self):
        received = {}

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                received.update(path=self.path, auth=self.headers.get("Authorization"),
                                body=json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = json.dumps({"choices": [{"message": {"content": "保留《作品名》的角色。"},
                                              "finish_reason": "stop"}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            original = "Keep the character from《作品名》.\nKeep paragraphs."
            result = m.XiaozhuguangAPITranslate().translate(
                original, f"http://127.0.0.1:{server.server_port}/v1/", "test-key", "test-model", "简体中文")
            self.assertEqual(result, ("保留《作品名》的角色。",))
            self.assertEqual(received["path"], "/v1/chat/completions")
            self.assertEqual(received["auth"], "Bearer test-key")
            self.assertEqual(received["body"]["messages"][1]["content"], original)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_empty_input_no_request(self):
        with patch.object(m.requests, "post") as post:
            self.assertEqual(m.XiaozhuguangAPITranslate().translate("", "", "", "", "English"), ("",))
            post.assert_not_called()

    def test_failures_do_not_return_original_or_expose_key(self):
        node = m.XiaozhuguangAPITranslate()
        for status, data in [(401, {}), (200, {}), (200, {"choices": [{"message": {"content": "partial"}, "finish_reason": "length"}]})]:
            with self.subTest(status=status, data=data), patch.object(m.requests, "post") as post:
                response = post.return_value.__enter__.return_value
                response.ok = status == 200
                response.status_code = status
                response.json.return_value = data
                with self.assertRaises(RuntimeError) as error:
                    node.translate("Hello 中文", "https://example.com/v1", "secret-key", "model", "简体中文")
                self.assertNotIn("secret-key", str(error.exception))


if __name__ == "__main__":
    unittest.main()
