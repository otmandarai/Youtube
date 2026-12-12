"""Compose Reel covers with the reusable reference design overlay."""
from __future__ import annotations

import re
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont, ImageOps


def _display(text: str) -> str:
    if not re.search(r"[\u0600-\u06ff]", text):
        return text
    try:
        import arabic_reshaper
        from bidi.algorithm import get_display
        return get_display(arabic_reshaper.reshape(text))
    except ImportError:
        return text


def _font(size: int) -> ImageFont.FreeTypeFont:
    for name in ("arialbd.ttf", "tahomabd.ttf", "DejaVuSans-Bold.ttf"):
        path = Path("C:/Windows/Fonts") / name
        try:
            return ImageFont.truetype(str(path) if path.exists() else name, size)
        except OSError:
            continue
    return ImageFont.load_default(size=size)


def _portrait_center(image: Image.Image) -> tuple[float, float]:
    width = 320
    gray = cv2.cvtColor(np.asarray(image.resize((width, round(image.height * width / image.width)))),
                        cv2.COLOR_RGB2GRAY)
    detector = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
    faces = detector.detectMultiScale(gray, scaleFactor=1.12, minNeighbors=5, minSize=(32, 32))
    if not len(faces):
        return 0.5, 0.42
    x, y, w, h = max(faces, key=lambda face: face[2] * face[3])
    return (x + w / 2) / width, max(0.25, min(0.55, (y + h / 2) / gray.shape[0]))


def _best_frame(video: Path, frame_at: float | None = None) -> tuple[Image.Image, bool, tuple[float, float] | None]:
    capture = cv2.VideoCapture(str(video))
    if not capture.isOpened():
        raise RuntimeError("Could not read rendered clip for its cover.")
    fps = capture.get(cv2.CAP_PROP_FPS) or 30
    duration = (capture.get(cv2.CAP_PROP_FRAME_COUNT) or fps) / fps
    detector = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
    best = None
    split_faces = False
    face_centre = None
    best_score = -1.0
    try:
        samples = [frame_at] if frame_at is not None else sorted({
            min(max(0.2, duration * fraction), max(0.2, duration - 0.2))
            for fraction in (0.05, 0.12, 0.22, 0.38, 0.55, 0.72)
        })
        for second in samples:
            capture.set(cv2.CAP_PROP_POS_MSEC, second * 1000)
            ok, frame = capture.read()
            if not ok:
                continue
            small = cv2.resize(frame, (270, 480), interpolation=cv2.INTER_AREA)
            gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
            faces = detector.detectMultiScale(gray, scaleFactor=1.15, minNeighbors=5, minSize=(25, 25))
            face_area = max((w * h for _, _, w, h in faces), default=0)
            sharpness = min(cv2.Laplacian(gray, cv2.CV_64F).var(), 400) / 400
            light = gray.mean() / 255
            score = sharpness + min(face_area / 15000, 2.0) + (0.2 if 0.22 < light < 0.8 else 0)
            if score > best_score:
                best_score, best = score, frame.copy()
                centres = sorted(x + w / 2 for x, _, w, _ in faces)
                split_faces = len(centres) >= 2 and centres[-1] - centres[0] > 55
                if len(faces):
                    x, y, w, h = max(faces, key=lambda face: face[2] * face[3])
                    face_centre = ((x + w / 2) / 270, (y + h / 2) / 480)
                else:
                    face_centre = None
    finally:
        capture.release()
    if best is None:
        raise RuntimeError("No usable frame was found for the cover.")
    return Image.fromarray(cv2.cvtColor(best, cv2.COLOR_BGR2RGB)), split_faces, face_centre


def _fit_lines(draw: ImageDraw.ImageDraw, text: str, width: int, height: int,
               max_size: int, max_lines: int = 2) -> tuple[list[str], ImageFont.FreeTypeFont]:
    words = text.split()
    for size in range(max_size, 34, -4):
        font = _font(size)
        lines: list[str] = []
        current = ""
        for word in words:
            candidate = f"{current} {word}".strip()
            bbox = draw.textbbox((0, 0), _display(candidate), font=font)
            if current and bbox[2] - bbox[0] > width:
                lines.append(current)
                current = word
            else:
                current = candidate
        if current:
            lines.append(current)
        if len(lines) <= max_lines and size * 1.2 * len(lines) <= height:
            return lines, font
    return lines[:max_lines], _font(36)


def _text_block(draw: ImageDraw.ImageDraw, text: str, box: tuple[int, int, int, int],
                fill: str, stroke: str, max_size: int) -> None:
    left, top, right, bottom = box
    lines, font = _fit_lines(draw, text, right - left - 45, bottom - top - 12, max_size)
    line_height = (bottom - top) / max(len(lines), 1)
    for i, line in enumerate(lines):
        y = top + line_height * (i + 0.5)
        draw.text(((left + right) / 2, y), _display(line), font=font, fill=fill,
                  stroke_width=max(2, font.size // 34), stroke_fill=stroke, anchor="mm")


def make_cover(video: Path, out: Path, title: str, hook: str | None,
               size: tuple[int, int] = (1080, 1920), frame_at: float | None = None,
               face_hint: tuple[float, float] | None = None,
               portraits: list[Path] | None = None,
               subtitle: str | None = None) -> None:
    width, height = size
    usable = [path for path in (portraits or [])[:2] if path.is_file()]
    if usable:
        # The original design is a transparent overlay. Only portraits and
        # topic-specific words are drawn underneath/on top of it.
        with Image.open(usable[0]) as image:
            background = ImageOps.fit(image.convert("RGB"), size, method=Image.Resampling.LANCZOS)
        canvas = ImageEnhance.Brightness(background.filter(ImageFilter.GaussianBlur(max(8, width // 40)))).enhance(0.43).convert("RGBA")
        panel_top, panel_bottom = int(height * 0.13), int(height * 0.69)
        ImageDraw.Draw(canvas).rectangle((0, panel_bottom, width, height), fill="#0B1027")
        panel_width = width // len(usable)
        for index, path in enumerate(usable):
            with Image.open(path) as image:
                portrait = image.convert("RGB")
                panel = ImageOps.fit(portrait, (panel_width, panel_bottom - panel_top),
                                     method=Image.Resampling.LANCZOS, centering=_portrait_center(portrait))
            panel = ImageEnhance.Contrast(panel).enhance(1.10)
            panel = ImageEnhance.Color(panel).enhance(1.08)
            canvas.paste(panel, (index * panel_width, panel_top))
    else:
        source, _, _ = _best_frame(video, frame_at=frame_at)
        canvas = ImageOps.fit(source, size, method=Image.Resampling.LANCZOS)
        canvas = ImageEnhance.Color(canvas).enhance(1.10)
        canvas = ImageEnhance.Contrast(canvas).enhance(1.08).convert("RGBA")
    template = Path(__file__).resolve().parent.parent / "assets" / "reel_cover_overlay.png"
    with Image.open(template) as image:
        overlay = image.convert("RGBA").resize(size, Image.Resampling.LANCZOS)
    if len(usable) < 2:
        # A single speaker must not be presented as a debate.
        alpha = overlay.getchannel("A")
        ImageDraw.Draw(alpha).rectangle((int(width * 0.30), int(height * 0.15),
                                         int(width * 0.70), int(height * 0.65)), fill=0)
        overlay.putalpha(alpha)
    canvas = Image.alpha_composite(canvas, overlay)
    logo_path = template.with_name("channel_logo.png")
    with Image.open(logo_path) as image:
        badge_size = round(width * 0.30)
        badge = ImageOps.fit(image.convert("RGBA"), (badge_size, badge_size),
                             method=Image.Resampling.LANCZOS)
    mask_size = badge_size * 4
    badge_mask = Image.new("L", (mask_size, mask_size), 0)
    ImageDraw.Draw(badge_mask).ellipse((0, 0, mask_size - 1, mask_size - 1), fill=255)
    badge.putalpha(badge_mask.resize((badge_size, badge_size), Image.Resampling.LANCZOS))
    canvas.alpha_composite(badge, dest=((width - badge_size) // 2, round(height * 0.005)))
    draw = ImageDraw.Draw(canvas)
    clean_title = " ".join(re.sub(r"#(?=[\w\u0600-\u06ff])", "", title or "").split())
    clean_title = clean_title[:75].rsplit(" ", 1)[0] if len(clean_title) > 75 else clean_title
    arabic = bool(re.search(r"[\u0600-\u06ff]", clean_title))
    hook_prefix = "هل تعلم" if arabic else "Did you know?"
    if hook_prefix and clean_title.startswith(hook_prefix) and len(clean_title) > len(hook_prefix) + 8:
        clean_title = clean_title[len(hook_prefix):].lstrip(" ،,:;.!؟")
    words = clean_title.split()
    split = max(1, (len(words) + 1) // 2)
    if arabic and split > 1 and words[split - 1] in {"لم", "لن", "في", "من", "على", "إلى", "عن", "أن", "إن"}:
        split -= 1
    first, second = " ".join(words[:split]), " ".join(words[split:])
    if not second:
        second = "اكتشف التفاصيل" if arabic else "Discover more"
    clean_subtitle = " ".join(re.sub(r"#(?=[\w\u0600-\u06ff])", "", subtitle or hook or "").split())
    if not clean_subtitle:
        clean_subtitle = " ".join(words[:4])
    margin = int(width * 0.045)
    first_box = (margin, int(height * 0.65), width - margin, int(height * 0.745))
    second_box = (margin, int(height * 0.755), width - margin, int(height * 0.865))
    subtitle_box = (int(width * 0.17), int(height * 0.895), int(width * 0.88), int(height * 0.955))
    scale = min(width / 1080, height / 1920)
    _text_block(draw, first, first_box, "#FFFFFF", "#050505", int(144 * scale))
    _text_block(draw, second, second_box, "#FFE725", "#080808", int(158 * scale))
    _text_block(draw, clean_subtitle[:55], subtitle_box, "#090909", "#FFE86A", int(88 * scale))
    canvas.convert("RGB").save(out, "JPEG", quality=92, subsampling=0, optimize=True)
