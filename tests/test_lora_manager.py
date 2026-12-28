"""Exercise real metadata/files/archive behavior without loading GPU libraries."""
import importlib.util
import ast
import asyncio
import contextlib
import io
import json
from pathlib import Path
import sys
import shutil
import uuid
import types
import unittest
from unittest.mock import patch
import zipfile

from PIL import Image


class Routes:
    def get(self, path):
        return lambda fn: fn

    post = get


class LoraManagerTests(unittest.TestCase):
    def setUp(self):
        self.base = Path(__file__).resolve().parent / ("lora-test-" + uuid.uuid4().hex)
        self.base.mkdir()
        self.addCleanup(shutil.rmtree, self.base)
        self.models = self.base / "loras"
        self.models.mkdir()
        fp = types.ModuleType("folder_paths")
        fp.get_public_user_directory = lambda user: str(self.base / "user" / user) if not user.startswith("__") else None
        fp.get_user_directory = lambda: str(self.base / "user")
        fp.get_folder_paths = lambda kind: [str(self.models)]
        fp.folder_names_and_paths = {"loras": ([str(self.models)], {".safetensors"})}
        comfy = types.ModuleType("comfy")
        comfy.sd = types.ModuleType("comfy.sd")
        comfy.utils = types.ModuleType("comfy.utils")
        self.loaded = []
        comfy.utils.load_torch_file = lambda path, **kwargs: self.loaded.append(path) or {}
        comfy.sd.load_lora_for_models = lambda model, clip, weights, sm, sc: (model + sm, clip)
        server = types.ModuleType("server")
        server.PromptServer = types.SimpleNamespace(instance=types.SimpleNamespace(routes=Routes()))
        modules = {"folder_paths": fp, "comfy": comfy, "comfy.sd": comfy.sd, "comfy.utils": comfy.utils, "server": server}
        with patch.dict(sys.modules, modules):
            spec = importlib.util.spec_from_file_location("lora_manager_test", Path(__file__).resolve().parents[1] / "nodes/xzg_lora_manager.py")
            self.m = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(self.m)
        (self.models / "测试长名称.safetensors").write_bytes(b"test")
        self.item = self.m.scan("default")["items"][0]

    def test_wan_loader_outputs_unmerged_loras(self):
        node = self.m.XiaozhuguangWanLoraManager()
        self.assertEqual(set(node.INPUT_TYPES()["required"]), {"loras", "library_user"})
        self.assertNotIn("optional", node.INPUT_TYPES())
        self.assertEqual(node.RETURN_TYPES, ("WANVIDLORA",))
        loras = json.dumps([{"id": self.item["id"], "strength_model": -0.7}])
        (selected,) = node.load(loras=loras)
        self.assertEqual(selected, [{
            "path": str((self.models / self.item["path"]).resolve()),
            "strength": -0.7,
            "name": Path(self.item["path"]).stem,
            "blocks": {},
            "layer_filter": "",
            "low_mem_load": False,
            "merge_loras": False,
        }])
        self.assertEqual(node.load(), (None,))
        self.assertEqual(self.loaded, [])

    def test_missing_file_removes_metadata_and_thumbnail(self):
        data = self.m.read_library("default")
        data["items"][self.item["id"]].update(notes="自己的备注", tags="人物,写实", thumbnail=True)
        self.m.write_library("default", data)
        image_dir = self.m.library_dir("default") / "thumbnails"
        image_dir.mkdir()
        thumbnail = image_dir / (self.item["id"] + ".png")
        thumbnail.write_bytes(b"preview")
        self.assertEqual(self.m.scan("default")["items"][0]["notes"], "自己的备注")
        self.assertTrue(thumbnail.exists())
        (self.models / self.item["path"]).unlink()
        self.assertEqual(self.m.scan("default")["items"], [])
        self.assertEqual(self.m.read_library("default")["items"], {})
        self.assertFalse(thumbnail.exists())

    def test_delete_thumbnail_preserves_models_and_metadata(self):
        other_model = self.models / "other.safetensors"
        other_model.write_bytes(b"other")
        other = next(item for item in self.m.scan("default")["items"] if item["path"] == other_model.name)
        key = self.item["id"]
        data = self.m.read_library("default")
        metadata = {"notes": "保留备注", "tags": "测试", "triggers": "trigger", "favorite": True, "strength_model": 0.7}
        data["items"][key].update(metadata, thumbnail=True)
        data["items"][other["id"]]["thumbnail"] = True
        self.m.write_library("default", data)
        directory = self.m.library_dir("default") / "thumbnails"
        directory.mkdir()
        thumbnail = directory / (key + ".png")
        other_thumbnail = directory / (other["id"] + ".png")
        thumbnail.write_bytes(b"preview")
        other_thumbnail.write_bytes(b"other preview")

        request = types.SimpleNamespace(match_info={"id": key})
        with patch.object(self.m, "request_user", return_value="default"):
            for _ in range(2):
                self.assertEqual(asyncio.run(self.m.delete_thumbnail(request)).status, 200)

        self.assertFalse(thumbnail.exists())
        self.assertEqual(other_thumbnail.read_bytes(), b"other preview")
        self.assertEqual((self.models / self.item["path"]).read_bytes(), b"test")
        saved = self.m.read_library("default")["items"]
        self.assertEqual(saved[key], {"root": self.item["root"], "path": self.item["path"], **metadata})
        self.assertTrue(saved[other["id"]]["thumbnail"])

    def test_missing_thumbnail_clears_only_thumbnail_flag(self):
        key = self.item["id"]
        request = types.SimpleNamespace(match_info={"id": key})
        for scan_first in (True, False):
            with self.subTest(scan_first=scan_first):
                data = self.m.read_library("default")
                data["items"][key].update(notes="自己的备注", thumbnail=True)
                self.m.write_library("default", data)
                if scan_first:
                    self.assertNotIn("thumbnail", self.m.scan("default")["items"][0])
                else:
                    with patch.object(self.m, "request_user", return_value="default"):
                        with self.assertRaises(self.m.web.HTTPNotFound):
                            asyncio.run(self.m.get_thumbnail(request))
                item = self.m.read_library("default")["items"][key]
                self.assertNotIn("thumbnail", item)
                self.assertEqual(item["notes"], "自己的备注")

    def test_move_folder_keeps_id_and_loader_resolves_new_path(self):
        (self.models / "人物").mkdir()
        self.m.file_operation("default", {"action": "move", "root": str(self.models), "path": self.item["path"], "target": "人物/测试长名称.safetensors"})
        self.m.file_operation("default", {"action": "move", "root": str(self.models), "path": "人物", "target": "角色"})
        items = self.m.scan("default")["items"]
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["id"], self.item["id"])
        result = self.m.XiaozhuguangLoraManager().load(0, json.dumps([{"id": self.item["id"], "strength_model": .7}]))
        self.assertEqual(result, (.7,))
        self.assertIn("角色", self.loaded[0])

    def test_loader_applies_model_only(self):
        with patch.object(self.m.comfy.sd, "load_lora_for_models", return_value=("model-out", "clip-out")) as load:
            result = self.m.XiaozhuguangLoraManager().load("model", json.dumps([
                {"id": self.item["id"], "strength_model": .6, "strength_clip": .2}
            ]))
            self.assertEqual(result, ("model-out",))
            self.assertIsNone(load.call_args.args[1])
            self.assertEqual(load.call_args.args[-2:], (.6, 0))
            self.assertEqual(self.m.XiaozhuguangLoraManager.RETURN_TYPES, ("MODEL",))

    def test_stale_id_uses_unique_saved_path_and_reports_missing_or_ambiguous_file(self):
        node = self.m.XiaozhuguangLoraManager()
        path = self.item["path"]
        selection = {"id": "stale-id", "path": path, "strength_model": .7}
        self.assertEqual(node.load(0, json.dumps([selection])), (.7,))
        fingerprint = node.IS_CHANGED(loras=json.dumps([selection]))
        self.assertEqual(fingerprint[0][:2], (str(self.models / path), .7))

        second_root = self.base / "other-loras"
        second_root.mkdir()
        (second_root / path).write_bytes(b"other")
        with patch.object(self.m, "roots", return_value=[str(self.models), str(second_root)]):
            with self.assertRaisesRegex(ValueError, "多个 LoRA 根目录"):
                node.load(0, json.dumps([selection]))
            selection["root"] = str(self.models)
            self.assertEqual(node.load(0, json.dumps([selection])), (.7,))
            (self.models / path).unlink()
            with self.assertRaisesRegex(ValueError, "LoRA 文件不存在"):
                node.load(0, json.dumps([selection]))
        selection["enabled"] = False
        self.assertEqual(node.load(0, json.dumps([selection])), (0,))

    def test_path_selection_loads_and_fingerprints_without_metadata_library(self):
        node = self.m.XiaozhuguangLoraManager()
        path = self.item["path"]
        selection = json.dumps([{"root": str(self.models), "path": path, "strength_model": .6}])
        with patch.object(self.m, "read_library", side_effect=AssertionError("unexpected library read")):
            self.assertEqual(node.load(0, selection), (.6,))
            self.assertEqual(node.IS_CHANGED(loras=selection)[0][:2], (str(self.models / path), .6))

    def test_cache_fingerprint_tracks_only_active_lora_files(self):
        node = self.m.XiaozhuguangLoraManager
        active = self.models / self.item["path"]
        inactive = self.models / "inactive.safetensors"
        inactive.write_bytes(b"inactive")
        inactive_id = next(item["id"] for item in self.m.scan("default")["items"] if item["path"] == inactive.name)
        selections = json.dumps([{"id": self.item["id"]}, {"id": inactive_id, "enabled": False}])

        original = node.IS_CHANGED(loras=selections)
        inactive.write_bytes(b"changed inactive file")
        self.assertEqual(node.IS_CHANGED(loras=selections), original)
        active.write_bytes(b"changed active file")
        replaced = node.IS_CHANGED(loras=selections)
        self.assertNotEqual(replaced, original)
        self.assertEqual(node.IS_CHANGED(loras=selections), replaced)

        self.m.file_operation("default", {
            "action": "move", "root": str(self.models), "path": active.name, "target": "moved.safetensors",
        })
        self.assertNotEqual(node.IS_CHANGED(loras=selections), replaced)

    def test_conflict_and_escape_leave_files_untouched(self):
        (self.models / "other.safetensors").write_bytes(b"other")
        for target in ("../escape.safetensors", "other.safetensors"):
            with self.assertRaises(ValueError):
                self.m.file_operation("default", {"action": "move", "root": str(self.models), "path": self.item["path"], "target": target})
        self.assertTrue((self.models / self.item["path"]).exists())
        self.assertEqual((self.models / "other.safetensors").read_bytes(), b"other")

    def test_archive_roundtrip_with_thumbnail(self):
        output = io.BytesIO()
        Image.new("RGB", (32, 20), "red").save(output, "PNG")
        root = self.m.library_dir("default")
        (root / "thumbnails").mkdir()
        (root / "thumbnails" / (self.item["id"] + ".png")).write_bytes(output.getvalue())
        data = self.m.read_library("default")
        data["items"][self.item["id"]].update(notes="保留我", thumbnail=True)
        self.m.write_library("default", data)
        archive = self.m.export_library("default")
        with zipfile.ZipFile(io.BytesIO(archive)) as z:
            self.assertEqual(len(z.namelist()), 2)
            self.assertFalse(any(x.endswith("safetensors") for x in z.namelist()))
        self.m.import_library("default", archive, replace=True)
        self.assertIn(self.item["id"], self.m.read_library("default")["items"])
        self.m.import_library("other-user", archive)
        imported = self.m.scan("other-user")["items"][0]
        self.assertEqual(imported["notes"], "保留我")
        self.assertTrue((self.m.library_dir("other-user") / "thumbnails" / (imported["id"] + ".png")).exists())

    def test_bad_import_does_not_replace_library(self):
        original = self.m.read_library("default")
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w") as archive:
            archive.writestr("library.json", json.dumps({"version": 1, "items": {"abc": {"root": str(self.models), "path": "../escape", "notes": "bad"}}}))
        with self.assertRaises(ValueError):
            self.m.import_library("default", output.getvalue(), replace=True)
        self.assertEqual(self.m.read_library("default"), original)

    def test_external_rename_cleans_old_record(self):
        old = self.models / self.item["path"]
        old.rename(self.models / "renamed.safetensors")
        items = self.m.scan("default")["items"]
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["path"], "renamed.safetensors")
        self.assertNotEqual(items[0]["id"], self.item["id"])

    def test_open_directory_uses_registered_model_parent(self):
        with patch.object(self.m.os, "startfile", create=True) as launch:
            self.m.open_directory("default", self.item["id"])
            launch.assert_called_once_with(str(self.models))
            launch.reset_mock()
            data = self.m.read_library("default")
            data["items"][self.item["id"]]["path"] = "../outside.safetensors"
            self.m.write_library("default", data)
            with self.assertRaises(ValueError):
                self.m.open_directory("default", self.item["id"])
            launch.assert_not_called()

    def test_clear_maintenance_preserves_models_and_record_ids(self):
        data = self.m.read_library("default")
        data["items"][self.item["id"]].update(notes="备注", tags="美女", triggers="trigger", favorite=True, thumbnail=True, strength_model=.5)
        self.m.write_library("default", data)
        directory = self.m.library_dir("default") / "thumbnails"
        directory.mkdir()
        (directory / (self.item["id"] + ".png")).write_bytes(b"preview")
        self.assertEqual(self.m.clear_maintenance("default"), 1)
        record = self.m.read_library("default")["items"][self.item["id"]]
        self.assertEqual(record, {"root": str(self.models), "path": self.item["path"]})
        self.assertEqual(list(directory.iterdir()), [])
        self.assertEqual((self.models / self.item["path"]).read_bytes(), b"test")
        self.assertEqual(self.m.scan("default")["items"][0]["id"], self.item["id"])

    def test_triggers_and_clear_http_handlers(self):
        async def run():
            self.m.PromptServer.instance.user_manager = types.SimpleNamespace(get_request_user_id=lambda request: "default")
            data = self.m.read_library("default")
            data["items"][self.item["id"]]["triggers"] = "美女, FLUX"
            self.m.write_library("default", data)
            response = await self.m.get_triggers(types.SimpleNamespace(match_info={"id": self.item["id"]}))
            self.assertEqual(response.status, 200)
            self.assertEqual(json.loads(response.text)["triggers"], "美女, FLUX")
            async def cancel():
                return {"confirm": False}
            response = await self.m.clear_all_maintenance(types.SimpleNamespace(json=cancel))
            self.assertEqual(response.status, 400)
            self.assertEqual(self.m.read_library("default")["items"][self.item["id"]]["triggers"], "美女, FLUX")
            async def confirm():
                return {"confirm": True}
            response = await self.m.clear_all_maintenance(types.SimpleNamespace(json=confirm))
            self.assertEqual(response.status, 200)
            self.assertNotIn("triggers", self.m.read_library("default")["items"][self.item["id"]])
        asyncio.run(run())

    def archive_functions(self):
        source = Path(__file__).resolve().parents[1] / "nodes/xzg_image_loader.py"
        tree = ast.parse(source.read_text(encoding="utf-8"))
        names = {"_media_build_archive", "_media_archive_config", "_media_read_archive"}
        tree.body = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in names]
        namespace = {"__package__": "nodes", "zipfile": zipfile, "json": json, "os": __import__("os"),
                     "MEDIA_ARCHIVE_LIBRARIES": (), "MEDIA_ARCHIVE_MAX_BYTES": 20 * 1024**3,
                     "MEDIA_CONFIG_MAX_BYTES": 100 * 1024**2,
                     "LAUNCHER_ARCHIVE_PREFIX": "launcher_appearance/",
                     "_media_library_dir": lambda: str(self.base / "media"),
                     "tempfile": types.SimpleNamespace(TemporaryDirectory=self.staging_directory)}
        exec(compile(tree, str(source), "exec"), namespace)
        return namespace

    @contextlib.contextmanager
    def staging_directory(self, **kwargs):
        path = self.base / ("stage-" + uuid.uuid4().hex)
        path.mkdir()
        try:
            yield str(path)
        finally:
            shutil.rmtree(path)

    def test_unified_archive_selected_roundtrip_and_unchecked(self):
        f = self.archive_functions()
        config = {"format": "xiaozhuguang-config", "version": 11, "loraLibrary": {}}
        path = self.base / "unified.zip"
        data = self.m.read_library("default")
        data["items"][self.item["id"]]["notes"] = "统一备份"
        self.m.write_library("default", data)
        with patch.dict(sys.modules, {"nodes.xzg_lora_manager": self.m}):
            f["_media_build_archive"](str(path), config, "default")
            with zipfile.ZipFile(path) as archive:
                self.assertEqual(set(archive.namelist()), {"config.json", "lora_library.zip"})
            data["items"][self.item["id"]]["notes"] = "导出后的备注"
            self.m.write_library("default", data)
            checked = f["_media_read_archive"](str(path), False, "other-user")
            self.assertEqual(checked["loraLibrary"]["count"], 1)
            self.assertEqual(self.m.read_library("other-user"), data)
            with self.assertRaises(ValueError):
                f["_media_read_archive"](str(path), {"loraLibrary": False}, "other-user")
            self.assertEqual(self.m.read_library("other-user"), data)
            result = f["_media_read_archive"](str(path), {"loraLibrary": True}, "other-user")
            self.assertEqual(result["restoredLoras"], 1)
            self.assertEqual(self.m.read_library("other-user")["items"][self.item["id"]]["notes"], "统一备份")
            f["_media_build_archive"](str(path), {"format": "xiaozhuguang-config", "version": 11}, "default")
            with zipfile.ZipFile(path) as archive:
                self.assertEqual(archive.namelist(), ["config.json"])


if __name__ == "__main__":
    unittest.main()
