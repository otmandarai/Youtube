"""High-contrast portrait covers assembled from the clip's own frames."""
from __future__ import annotations

import random
import re
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFont, ImageOps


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


def _brush(draw: ImageDraw.ImageDraw, box: tuple[int, int, int, int], color: str, seed: int) -> None:
    left, top, right, bottom = box
    rng = random.Random(seed)
    step = max(15, (right - left) // 26)
    top_edge = [(x, top + rng.randint(-16, 16)) for x in range(left, right + step, step)]
    bottom_edge = [(x, bottom + rng.randint(-17, 17)) for x in range(right, left - step, -step)]
    draw.polygon(top_edge + bottom_edge, fill=color)
    for y in (top + 10, bottom - 10):
        draw.line((left - 12, y, right + 14, y + rng.randint(-9, 9)), fill=color,
                  width=max(4, (bottom - top) // 22))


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
        # Keep the same canvas for every Reel. The portraits and words change.
        canvas = Image.new("RGBA", size, "#101325")
        split_faces, face_centre = False, None
        panel_top, panel_bottom = int(height * 0.16), int(height * 0.68)
        panel_width = width // len(usable)
        for index, path in enumerate(usable):
            with Image.open(path) as image:
                portrait = image.convert("RGB")
                panel = ImageOps.fit(portrait, (panel_width, panel_bottom - panel_top),
                                     method=Image.Resampling.LANCZOS, centering=_portrait_center(portrait))
            panel = ImageEnhance.Contrast(panel).enhance(1.13)
            panel = ImageEnhance.Color(panel).enhance(1.10)
            canvas.paste(panel, (index * panel_width, panel_top))
        split_faces = len(usable) == 2
        face_centre = (0.80, 0.29) if len(usable) == 2 else None
    else:
        source, split_faces, face_centre = _best_frame(video, frame_at=frame_at)
        face_centre = face_hint or face_centre
        canvas = ImageOps.fit(source, size, method=Image.Resampling.LANCZOS)
        canvas = ImageEnhance.Color(canvas).enhance(1.16)
        canvas = ImageEnhance.Contrast(canvas).enhance(1.13)
        canvas = ImageEnhance.Brightness(canvas).enhance(0.80).convert("RGBA")
    overlay = Image.new("RGBA", size, (0, 0, 0, 0))
    shade = ImageDraw.Draw(overlay)
    shade.rectangle((0, int(height * 0.61), width, height), fill=(0, 0, 0, 92))
    canvas = Image.alpha_composite(canvas, overlay)
    draw = ImageDraw.Draw(canvas)
    if face_centre:
        right = face_centre[0] >= 0.5
        start_x = int(width * (0.98 if right else 0.02))
        elbow_x = int(width * (0.93 if right else 0.07))
        tip_x = int(width * max(0.1, min(0.9, face_centre[0] + (0.08 if right else -0.08))))
        tip_y = int(height * max(0.30, min(0.46, face_centre[1] + 0.07)))
        arrow = [(start_x, int(height * 0.20)),
                 (elbow_x, int(height * 0.27)), (tip_x, tip_y)]
        draw.line(arrow, fill="#FFFFFF", width=max(16, width // 35), joint="curve")
        draw.line(arrow, fill="#D9080C", width=max(10, width // 55), joint="curve")
        direction = -1 if right else 1
        draw.polygon([(tip_x - direction * int(width * 0.025), tip_y - int(height * 0.014)),
                      (tip_x - direction * int(width * 0.015), tip_y + int(height * 0.031)),
                      (tip_x + direction * int(width * 0.035), tip_y + int(height * 0.014))],
                     fill="#D9080C")
    if split_faces:
        centre = width // 2
        bolt = [(centre, int(height * 0.16)), (centre - int(width * 0.025), int(height * 0.31)),
                (centre + int(width * 0.022), int(height * 0.37)),
                (centre - int(width * 0.018), int(height * 0.52)),
                (centre, int(height * 0.67))]
        for color, thickness in (("#B90900", 27), ("#FFB000", 16), ("#FFF07A", 7)):
            draw.line(bolt, fill=color, width=max(3, round(thickness * width / 1080)), joint="curve")
        draw.text((centre, int(height * 0.44)), "VS", font=_font(max(50, width // 5)),
                  fill="#FFE525", stroke_width=max(6, width // 100),
                  stroke_fill="#C30000", anchor="mm")
    clean_title = " ".join(re.sub(r"#(?=[\w\u0600-\u06ff])", "", title or "").split())
    clean_title = clean_title[:75].rsplit(" ", 1)[0] if len(clean_title) > 75 else clean_title
    arabic = bool(re.search(r"[\u0600-\u06ff]", clean_title))
    clean_hook = "هل تعلم" if arabic else "Did you know?"
    hook_prefix = clean_hook.rstrip(" .…")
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
    top_box = (margin, int(height * 0.018), width - margin, int(height * 0.155))
    first_box = (margin, int(height * 0.655), width - margin, int(height * 0.755))
    second_box = (margin, int(height * 0.755), width - margin, int(height * 0.88))
    subtitle_box = (margin, int(height * 0.89), width - margin, int(height * 0.975))
    _brush(draw, top_box, "#FFD21A", 241)
    _brush(draw, first_box, "#090909", 242)
    _brush(draw, second_box, "#D80C10", 243)
    _brush(draw, subtitle_box, "#FFD21A", 244)
    scale = min(width / 1080, height / 1920)
    hook_box = (int(width * 0.25), top_box[1], top_box[2], top_box[3]) if arabic else top_box
    _text_block(draw, clean_hook, hook_box, "#090909", "#FFE86A", int(180 * scale))
    if arabic:
        draw.text((int(width * 0.17), int(height * 0.09)), _display("؟"), font=_font(int(225 * scale)),
                  fill="#CF030A", stroke_width=max(5, int(8 * scale)), stroke_fill="#FFFFFF", anchor="mm")
    _text_block(draw, first, first_box, "#FFFFFF", "#050505", int(132 * scale))
    _text_block(draw, second, second_box, "#FFE725", "#080808", int(145 * scale))
    _text_block(draw, clean_subtitle[:55], subtitle_box, "#090909", "#FFE86A", int(88 * scale))
    canvas.convert("RGB").save(out, "JPEG", quality=92, subsampling=0, optimize=True)
