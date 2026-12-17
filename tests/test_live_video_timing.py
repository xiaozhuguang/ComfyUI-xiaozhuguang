import ast
import unittest
from pathlib import Path


# Load the timing helper without initializing ComfyUI or a GPU.
source = Path(__file__).resolve().parents[1] / "xzg_live_video_compare.py"
tree = ast.parse(source.read_text(encoding="utf-8"))
tree.body = [node for node in tree.body if isinstance(node, ast.FunctionDef)
             and node.name == "output_frame"]
exec(compile(tree, str(source), "exec"))


class LiveVideoTiming(unittest.TestCase):
    def test_h3_causal_endpoints(self):
        for name in ("MiniMaxH3Video", "MiniMaxH3AV"):
            fmt = type(name, (), {"temporal_downscale_ratio": 4})()
            self.assertEqual([output_frame(i, fmt) for i in range(12)],
                             [0, 4, 8, 12, 16, 17, 21, 25, 29, 33, 34, 38])
            self.assertEqual(output_frame(71, fmt) + 1, 243)

    def test_regular_stride(self):
        fmt = type("Video", (), {"temporal_downscale_ratio": 4})()
        self.assertEqual(output_frame(5, fmt), 20)
