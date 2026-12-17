import unittest
from unittest.mock import Mock, patch

from nodes import xzg_davinci_bridge as bridge


class AudioPlacementTest(unittest.TestCase):
    def test_playhead_inside_clip_and_at_end(self):
        resolve = Mock()
        project = resolve.GetProjectManager.return_value.GetCurrentProject.return_value
        timeline = project.GetCurrentTimeline.return_value
        pool = project.GetMediaPool.return_value
        timeline.GetSetting.return_value = "23.976"
        timeline.GetTrackCount.return_value = 2
        clip = Mock()
        clip.GetStart.return_value = 93953
        clip.GetEnd.return_value = 94001
        timeline.GetItemListInTrack.side_effect = lambda kind, index: [clip] if index == 1 else []
        with patch.object(bridge, "_connect", return_value=(resolve, None)), patch.object(
            bridge, "_verify_item_on_track", return_value=True
        ):
            for tc, frame, track in [("01:05:15:05", 93965, 2), ("01:05:16:17", 94001, 1)]:
                with self.subTest(tc=tc):
                    timeline.GetCurrentTimecode.return_value = tc
                    result = bridge.action_import_audio({"file_path": __file__})
                    self.assertTrue(result["ok"], result)
                    desc = pool.AppendToTimeline.call_args.args[0][0]
                    self.assertEqual(desc["recordFrame"], frame)
                    self.assertEqual(desc["trackIndex"], track)
                    timeline.SetCurrentTimecode.assert_called_with(tc)

    def test_drop_frame(self):
        self.assertEqual(bridge._audio_record_frame("01:00:00;00", 29.97), 107892)
