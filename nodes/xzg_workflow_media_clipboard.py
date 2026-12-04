from comfy_api.latest import io


class XiaozhuguangWorkflowMediaClipboard(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="XiaozhuguangWorkflowMediaClipboard",
            display_name="小珠光工作流媒体复制",
            category="小珠光/工具",
            is_deprecated=True,
        )

    @classmethod
    def execute(cls):
        return io.NodeOutput()
