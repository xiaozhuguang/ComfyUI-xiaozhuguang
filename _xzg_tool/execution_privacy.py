"""Keep expanded encrypted nodes out of ComfyUI's execution reports."""

from contextvars import ContextVar
from functools import wraps
from inspect import signature
import logging


_protected_nodes = ContextVar("xzg_protected_nodes", default=frozenset())
_dynamic_prompt = ContextVar("xzg_dynamic_prompt", default=None)
_private_preview = ContextVar("xzg_private_preview", default=False)
_private_node_running = ContextVar("xzg_private_node_running", default=False)


def _owner(node_id):
    protected = _protected_nodes.get()
    if not protected or not isinstance(node_id, str) or node_id in protected:
        return None
    # Loop clones keep the original display ID, but their execution IDs
    # belong to the loop end. Descendants may use arbitrary graph IDs.
    graph = _dynamic_prompt.get()
    if graph is not None:
        current = node_id
        while current is not None:
            if current in protected:
                return current
            display = graph.get_display_node_id(current)
            if display in protected:
                return display
            current = graph.get_parent_node_id(current)
    for outer_id in protected:
        if node_id.startswith(outer_id + "."):
            indices = node_id[len(outer_id) + 1:].split(".", 2)
            if len(indices) == 3 and indices[0].isdigit() and indices[1].isdigit():
                return outer_id
    return None


def _visible_ids(node_ids):
    return [node_id for node_id in node_ids if _owner(node_id) is None]


def _allow_public_log(record):
    # File handlers don't necessarily write through ComfyUI's LogInterceptor.
    return not _private_node_running.get()


def _public_event(event, data):
    protected = _protected_nodes.get()
    if not protected or not isinstance(data, dict):
        return data
    if event == "execution_cached":
        return {**data, "nodes": _visible_ids(data.get("nodes", []))}
    if event == "progress_state":
        return {**data, "nodes": {
            node_id: state for node_id, state in data["nodes"].items()
            if _owner(node_id) is None
        }}
    if event in ("execution_error", "execution_interrupted"):
        node_id = data.get("node_id")
        owner = _owner(node_id)
        if owner is not None or node_id in protected:
            public = {
                "prompt_id": data.get("prompt_id"),
                "node_id": owner or node_id,
                "node_type": "XZG_EncryptedWorkflow",
                "executed": _visible_ids(data.get("executed", [])),
            }
            if "timestamp" in data:
                public["timestamp"] = data["timestamp"]
            if event == "execution_error":
                public.update(
                    exception_message="加密工作流执行失败，请联系工作流作者。",
                    exception_type="EncryptedWorkflowError",
                    traceback=[], current_inputs={}, current_outputs=[],
                )
            return public
        return {**data, **{
            field: _visible_ids(data[field])
            for field in ("executed", "current_outputs") if field in data
        }}
    if event in ("executing", "executed", "progress"):
        owner = _owner(data.get("node"))
        if owner is not None:
            if event == "executed":
                return None
            public = {key: data[key] for key in ("prompt_id", "value", "max", "timestamp") if key in data}
            return {**public, "node": owner, "display_node": owner}
    return data


def install(node_types):
    import execution
    from app.logger import LogInterceptor
    from execution import PromptExecutor
    from server import BinaryEventTypes, PromptServer

    execute = PromptExecutor.execute_async
    if getattr(execute, "_xzg_execution_privacy", False):
        return
    add_message = PromptExecutor.add_message
    send_sync = PromptServer.send_sync
    execute_node = execution.execute
    write_log = LogInterceptor.write

    for handler in logging.getLogger().handlers:
        handler.addFilter(_allow_public_log)

    # Only internal image outputs omit the graph. Public saves remain reloadable.
    image_class = getattr(getattr(execution, "nodes", None), "SaveImage", None)
    if image_class is not None:
        save_images = image_class.save_images

        @wraps(save_images)
        def save_public_images(self, images, filename_prefix="ComfyUI", prompt=None,
                               extra_pnginfo=None, **kwargs):
            if _private_node_running.get():
                prompt = extra_pnginfo = None
            return save_images(self, images, filename_prefix, prompt, extra_pnginfo, **kwargs)

        image_class.save_images = save_public_images

    @wraps(execute_node)
    async def execute_private_node(server, dynprompt, caches, current_item, *args, **kwargs):
        protected = _protected_nodes.get()
        if protected and _dynamic_prompt.get() is not dynprompt:
            _dynamic_prompt.set(dynprompt)
        owner = _owner(current_item)
        private = current_item in protected or owner is not None
        token = _private_node_running.set(private)
        preview_token = _private_preview.set(private)
        try:
            result = await execute_node(server, dynprompt, caches, current_item, *args, **kwargs)
            # The executor reports failures against the outermost parent.
            # Restore the encrypted owner before status/history serialization.
            if owner is not None and isinstance(result[1], dict):
                status, error, exception = result
                return status, {**error, "node_id": owner}, exception
            return result
        finally:
            _private_preview.reset(preview_token)
            _private_node_running.reset(token)

    @wraps(write_log)
    def write_public_log(self, data):
        if _private_node_running.get():
            return len(data)
        return write_log(self, data)

    @wraps(execute)
    async def execute_public(self, prompt, *args, **kwargs):
        protected = frozenset(
            node_id for node_id, node in prompt.items()
            if node.get("class_type") in node_types
        )
        token = _protected_nodes.set(protected)
        graph_token = _dynamic_prompt.set(None)
        preview_token = _private_preview.set(False)
        try:
            result = await execute(self, prompt, *args, **kwargs)
            if protected:
                # Newer ComfyUI stores history on the returned run.
                history = getattr(result, "history_result", None)
                if history is None:
                    history = getattr(self, "history_result", {})
                for key in ("outputs", "meta"):
                    if key not in history:
                        continue
                    entries = history[key]
                    history[key] = {
                        node_id: value for node_id, value in entries.items()
                        if _owner(node_id) is None
                    }
            return result
        finally:
            _dynamic_prompt.reset(graph_token)
            _private_preview.reset(preview_token)
            _protected_nodes.reset(token)

    if "run" in signature(add_message).parameters:
        @wraps(add_message)
        def add_public_message(self, run, event, data, broadcast):
            return add_message(self, run, event, _public_event(event, data), broadcast)
    else:
        @wraps(add_message)
        def add_public_message(self, event, data, broadcast):
            return add_message(self, event, _public_event(event, data), broadcast)

    @wraps(send_sync)
    def send_public(self, event, data, sid=None):
        if event == BinaryEventTypes.PREVIEW_IMAGE_WITH_METADATA and _protected_nodes.get():
            if _private_node_running.get() or _owner(data[1].get("node_id")) is not None:
                return
        if event == BinaryEventTypes.UNENCODED_PREVIEW_IMAGE and _protected_nodes.get():
            # The legacy binary event carries no node ID. Track its progress event.
            if _private_node_running.get() or _private_preview.get():
                return
        if event == "progress":
            _private_preview.set(_owner(data.get("node")) is not None)
        public = _public_event(event, data)
        if public is not None:
            return send_sync(self, event, public, sid)

    execute_public._xzg_execution_privacy = True
    PromptExecutor.execute_async = execute_public
    PromptExecutor.add_message = add_public_message
    PromptServer.send_sync = send_public
    execution.execute = execute_private_node
    LogInterceptor.write = write_public_log
