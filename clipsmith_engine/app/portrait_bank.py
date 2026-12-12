"""Find reusable speaker portraits before rendering a source video's Reels.

This is an appearance grouping within one source video, not a named identity
database. Each job gets its own portraits and a new source is analysed afresh.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

import cv2
import numpy as np
from PIL import Image


@dataclass
class _Person:
    signature: np.ndarray
    crop: Image.Image
    quality: float
    clips: set[int] = field(default_factory=set)
    path: Path | None = None


def _signature(face: np.ndarray) -> np.ndarray:
    # Colour and low-frequency facial structure give a cheap, local appearance
    # signature. It only needs to group repeated shots in the same recording.
    resized = cv2.resize(face, (48, 48), interpolation=cv2.INTER_AREA)
    hsv = cv2.cvtColor(resized, cv2.COLOR_BGR2HSV)
    hist = cv2.calcHist([hsv], [0, 1], None, [12, 8], [0, 180, 0, 256]).flatten()
    hist /= max(float(hist.sum()), 1.0)
    gray = cv2.equalizeHist(cv2.cvtColor(resized, cv2.COLOR_BGR2GRAY))
    shape = cv2.resize(gray, (12, 12), interpolation=cv2.INTER_AREA).astype(np.float32) / 255
    return np.concatenate((hist * 2.5, shape.flatten() / 12))


def _distance(a: np.ndarray, b: np.ndarray) -> float:
    return float(np.linalg.norm(a - b))


def _crop_portrait(frame: np.ndarray, face: tuple[int, int, int, int]) -> Image.Image:
    x, y, w, h = face
    height, width = frame.shape[:2]
    crop_w, crop_h = int(w * 2.25), int(h * 2.85)
    left = max(0, min(width - crop_w, int(x + w / 2 - crop_w / 2)))
    top = max(0, min(height - crop_h, int(y - h * 0.45)))
    piece = frame[top:min(height, top + crop_h), left:min(width, left + crop_w)]
    return Image.fromarray(cv2.cvtColor(piece, cv2.COLOR_BGR2RGB))


def _analyse_samples(samples: list[tuple[Path, float, int]], out_dir: Path) -> list[list[Path]]:
    if not samples:
        return []
    out_dir.mkdir(parents=True, exist_ok=True)
    detector = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
    people: list[_Person] = []
    cooccurrences: list[tuple[int, int, int]] = []
    clip_count = max(index for _, _, index in samples) + 1
    opened: dict[Path, cv2.VideoCapture] = {}
    try:
        for video, second, clip_index in samples:
            capture = opened.get(video)
            if capture is None:
                capture = cv2.VideoCapture(str(video))
                opened[video] = capture
            if not capture.isOpened():
                continue
            capture.set(cv2.CAP_PROP_POS_MSEC, max(0, second) * 1000)
            ok, frame = capture.read()
            if not ok:
                continue
            height, width = frame.shape[:2]
            scale = min(1.0, 640 / width)
            small = cv2.resize(frame, (round(width * scale), round(height * scale)), interpolation=cv2.INTER_AREA)
            gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
            found = detector.detectMultiScale(gray, scaleFactor=1.12, minNeighbors=5,
                                              minSize=(max(28, round(38 * scale)),) * 2)
            frame_people: list[int] = []
            accepted_boxes: list[tuple[int, int, int, int]] = []
            for sx, sy, sw, sh in sorted(found, key=lambda f: f[2] * f[3], reverse=True):
                if len(accepted_boxes) == 2:
                    break
                if accepted_boxes and sw * sh < accepted_boxes[0][2] * accepted_boxes[0][3] * 0.25:
                    continue
                # Haar can return two overlapping boxes for the same face.
                if any(abs((sx + sw / 2) - (bx + bw / 2)) < max(sw, bw) * 0.65
                       and abs((sy + sh / 2) - (by + bh / 2)) < max(sh, bh) * 0.65
                       for bx, by, bw, bh in accepted_boxes):
                    continue
                accepted_boxes.append((sx, sy, sw, sh))
                x, y, w, h = (round(v / scale) for v in (sx, sy, sw, sh))
                face = frame[y:y+h, x:x+w]
                if face.size == 0:
                    continue
                signature = _signature(face)
                sharpness = min(float(cv2.Laplacian(cv2.cvtColor(face, cv2.COLOR_BGR2GRAY),
                                                    cv2.CV_64F).var()), 300) / 300
                # A complete, comfortably sized face is more useful on a
                # cover than a tiny but razor-sharp face at a frame edge.
                quality = 4 * (w * h) / (width * height) + sharpness * 0.03
                crop = _crop_portrait(frame, (x, y, w, h))
                match = min(range(len(people)), key=lambda i: _distance(signature, people[i].signature),
                            default=None)
                if match in frame_people or match is None or _distance(signature, people[match].signature) > 0.42:
                    people.append(_Person(signature, crop, quality, {clip_index}))
                    frame_people.append(len(people) - 1)
                else:
                    person = people[match]
                    person.clips.add(clip_index)
                    frame_people.append(match)
                    if quality > person.quality:
                        person.crop, person.quality = crop, quality
                        person.signature = signature
            if len(frame_people) == 2:
                cooccurrences.append((clip_index, frame_people[0], frame_people[1]))
    finally:
        for capture in opened.values():
            capture.release()

    ranked = sorted(range(len(people)), key=lambda i: (-people[i].quality, -len(people[i].clips)))
    selections: list[list[int]] = []
    for clip_index in range(clip_count):
        if cooccurrences:
            _, first, second = min(
                cooccurrences,
                key=lambda item: (abs(item[0] - clip_index), -(people[item[1]].quality + people[item[2]].quality)),
            )
            chosen = [first, second]
        else:
            present = [i for i in ranked if clip_index in people[i].clips]
            chosen = (present or ranked)[:1]
        selections.append(chosen)

    needed = sorted({i for selected in selections for i in selected},
                    key=lambda i: (-people[i].quality, -len(people[i].clips)))
    for index, person_id in enumerate(needed, 1):
        person = people[person_id]
        person.path = out_dir / f"person_{index:02d}.jpg"
        person.crop.save(person.path, "JPEG", quality=93, optimize=True)
    return [[people[i].path for i in selected if people[i].path] for selected in selections]


def analyse_portraits(video: Path, ranges: list[tuple[float, float]], out_dir: Path) -> list[list[Path]]:
    samples = []
    for index, (start, end) in enumerate(ranges):
        length = max(0, end - start)
        for fraction in (0.12, 0.32, 0.55, 0.78):
            samples.append((video, start + length * fraction, index))
    return _analyse_samples(samples, out_dir)


def analyse_existing_clips(videos: list[Path], out_dir: Path) -> list[list[Path]]:
    """Backfill portraits when an old job no longer has its large source file."""
    samples = [(video, second, index) for index, video in enumerate(videos)
               for second in (2.0, 5.0, 8.0, 11.0)]
    return _analyse_samples(samples, out_dir)
