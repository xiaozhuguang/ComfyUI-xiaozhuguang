# -*- coding: utf-8 -*-
"""
小珠光视频遮罩手工跟踪。

节点：
  - VideoManualMaskTracker        小珠光视频遮罩手工跟踪（仅手工跟踪模式：
    视窗内逐轨道打关键帧（矩形/多边形），帧间线性插值生成逐帧遮罩）
"""
from .manual_mask_tracking import NODE_CLASS_MAPPINGS, NODE_DISPLAY_NAME_MAPPINGS

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS"]
