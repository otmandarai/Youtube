import unittest
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

try:
    from app.selector import _format_title_with_hashtags, _inline_hashtag_keywords
except ModuleNotFoundError as exc:
    if exc.name not in {"pydantic", "numpy", "yt_dlp", "dotenv"}:
        raise
    _missing_dependency = str(exc)
else:
    _missing_dependency = None


@unittest.skipIf(_missing_dependency, f"Clipsmith dependencies are not installed: {_missing_dependency}")
class InlineHashtagTests(unittest.TestCase):
    def test_arabic_keywords_stay_inside_sentence(self):
        title = "الطالب الذي خرج على عباد الله طهروا ضرب بخمس سنوات"
        result = _format_title_with_hashtags(title, ["خرج", "عباد_الله", "ضرب", "سنوات"])
        self.assertNotIn("\n", result)
        self.assertIn("#خرج", result)
        self.assertIn("#عباد #الله", result)
        self.assertIn("#ضرب", result)
        self.assertIn("#سنوات", result)
        self.assertTrue(result.startswith("الطالب الذي"))

    def test_existing_hashtags_are_not_doubled(self):
        text = "لماذا #العلم مهم في حياة الشباب؟"
        result = _inline_hashtag_keywords(text, ["العلم", "الشباب"])
        self.assertEqual(result.count("#العلم"), 1)
        self.assertIn("#الشباب", result)


if __name__ == "__main__":
    unittest.main()
