"""Stage missing variants from a Drama R2 manifest on the Hub host."""

import hashlib
import json
import os
import re
import sys
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
from tempfile import NamedTemporaryFile

from PIL import Image

MAX_SOURCE_BYTES = 12 * 1024 * 1024
MAX_SOURCE_PIXELS = 6_000_000
MAX_TARGET_PIXELS = 4_000_000
MAX_MANIFEST_BYTES = 512 * 1024
GROUP_SIZES = {"square": 1, "desktop": 1, "verticals": 10}
WEBP_NAMES = ("mobile", "thumbnail", "desktop")
ASSET_SUFFIX = re.compile(r"(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+")


@dataclass(frozen=True)
class Variant:
    name: str
    key: str
    width: int
    height: int
    quality: int

    @property
    def content_type(self):
        return "image/png" if self.name == "open_graph" else "image/webp"


def asset_key(src, directory, extension):
    prefix = f"/assets/{directory}/"
    if (
        not isinstance(src, str)
        or not src.startswith(prefix)
        or not ASSET_SUFFIX.fullmatch(src.removeprefix(prefix))
        or not src.endswith(extension)
    ):
        raise ValueError("Invalid manifest asset path")
    return src.removeprefix("/assets/")


def image_jobs(manifest, trailer_id, directory, group, index):
    if manifest["drama_trailer_id"] != trailer_id:
        raise ValueError("Manifest identity does not match")
    images = manifest["image"][group]
    if len(images) != GROUP_SIZES[group]:
        raise ValueError("Invalid manifest image count")
    image = images[index]
    source = asset_key(image["src"], directory, ".png")
    variants = []
    names = (*WEBP_NAMES, "open_graph") if group == "desktop" else WEBP_NAMES
    seen = {source}
    for name in names:
        variant = image[name]
        width, height, quality = (variant[field] for field in ("width", "height", "quality"))
        if (
            any(type(value) is not int for value in (width, height, quality))
            or not (1 <= width <= 4096 and 1 <= height <= 4096)
            or width * height > MAX_TARGET_PIXELS
            or not 1 <= quality <= 100
        ):
            raise ValueError("Invalid variant dimensions or quality")
        extension = ".png" if name == "open_graph" else ".webp"
        key = asset_key(variant["src"], directory, extension)
        if key in seen:
            raise ValueError("Duplicate asset path")
        seen.add(key)
        variants.append(Variant(name, key, width, height, quality))
    return source, variants


def fit_dimensions(source_width, source_height, max_width, max_height):
    scale = min(max_width / source_width, max_height / source_height)
    return max(1, round(source_width * scale)), max(1, round(source_height * scale))


def encode_variant(image, variant):
    size = fit_dimensions(image.width, image.height, variant.width, variant.height)
    with BytesIO() as output, image.resize(size, Image.Resampling.LANCZOS) as resized:
        if variant.name == "open_graph":
            resized.save(output, "PNG", optimize=True)
        else:
            resized.save(output, "WEBP", quality=variant.quality, method=6)
        return output.getvalue()


def stage_variant(root, variant, image):
    target = root / variant.key
    if target.resolve() != target:
        raise ValueError("A staging path resolves outside its expected location")
    expected_size = fit_dimensions(image.width, image.height, variant.width, variant.height)
    if not target.exists():
        target.parent.mkdir(parents=True, exist_ok=True)
        encoded = encode_variant(image, variant)
        # Publish a complete file so an interrupted encoder cannot leave a truncated asset.
        with NamedTemporaryFile(dir=target.parent, prefix=".hub-", suffix=".tmp", delete=False) as output:
            temporary = Path(output.name)
        try:
            temporary.write_bytes(encoded)
            if not target.exists() and target.resolve() == target:
                temporary.replace(target)
                return "staged"
        finally:
            temporary.unlink(missing_ok=True)
    fmt = "PNG" if variant.name == "open_graph" else "WEBP"
    with Image.open(target, formats=[fmt]) as existing:
        if existing.size != expected_size:
            raise ValueError("An existing staged file has the wrong dimensions")
        existing.load()
    return "already_staged"


def open_source(source):
    original = Image.open(BytesIO(source), formats=["PNG"])
    if original.width * original.height > MAX_SOURCE_PIXELS:
        original.close()
        raise ValueError("Source PNG exceeds the pixel limit")
    return original


def stage_variants(root, source, variants):
    with open_source(source) as original:
        mode = "RGBA" if "A" in original.getbands() or "transparency" in original.info else "RGB"
        with original.convert(mode) as image:
            for variant in variants:
                try:
                    yield {"key": variant.key, "status": stage_variant(root, variant, image)}
                except (OSError, ValueError, Image.DecompressionBombError):
                    yield {"key": variant.key, "status": "failed"}


def source_path(root, directory, key):
    canonical = root / key
    if canonical.is_file():
        return canonical
    # Existing 2569 source folders predate the annual R2 prefix.
    prefix = "drama/life-story-2569/"
    if directory.startswith(prefix):
        legacy = root / "drama" / key.removeprefix(prefix)
        if legacy.is_file():
            return legacy
        if key == f"{prefix}classroom-behind-the-screen/square/s.default.png":
            for square in (canonical.with_name("s.square.png"), legacy.with_name("s.square.png")):
                if square.is_file():
                    return square
    return canonical


def read_source(root, directory, source_key):
    local_source = source_path(root, directory, source_key)
    if not local_source.is_relative_to(root / "drama") or local_source.resolve(strict=True) != local_source:
        raise ValueError("Source PNG resolves outside the Drama directory")
    with local_source.open("rb") as file:
        source = file.read(MAX_SOURCE_BYTES + 1)
    if not 0 < len(source) <= MAX_SOURCE_BYTES:
        raise ValueError("Source PNG is empty or too large")
    return source


def people_image(root, stem):
    if not re.fullmatch(r"[a-z0-9-]+(?: and [a-z0-9-]+)*(?: \([a-z0-9-]+\))*", stem):
        raise ValueError("Invalid people image name")
    source = root / "people" / f"{stem}.png"
    target = source.with_suffix(".webp")
    for path in (source, target):
        if path.resolve() != path:
            raise ValueError("Unexpected people image path")
    source_hash = None
    if source.exists():
        if not source.is_file():
            raise ValueError("Invalid PNG path")
        with source.open("rb") as file:
            png = file.read(MAX_SOURCE_BYTES + 1)
        if not 0 < len(png) <= MAX_SOURCE_BYTES:
            raise ValueError("Invalid PNG size")
        source_hash = hashlib.sha256(png).hexdigest()
        with open_source(png) as original:
            mode = "RGBA" if "A" in original.getbands() or "transparency" in original.info else "RGB"
            with original.convert(mode) as image:
                encoded = encode_variant(image, Variant("reference", target.name, 2048, 2048, 90))
        if not target.exists():
            with NamedTemporaryFile(dir=target.parent, prefix=".hub-", suffix=".tmp", delete=False) as output:
                temporary = Path(output.name)
            try:
                temporary.write_bytes(encoded)
                try:
                    os.link(temporary, target)
                except FileExistsError:
                    pass
            finally:
                temporary.unlink(missing_ok=True)
        if target.resolve() != target or not target.is_file() or (
            target.stat().st_size != len(encoded) or target.read_bytes() != encoded
        ):
            raise ValueError("Existing WebP does not match the PNG")
    if not target.is_file() or not 0 < target.stat().st_size <= MAX_SOURCE_BYTES:
        raise ValueError("Invalid WebP size")
    with Image.open(target, formats=["WEBP"]) as image:
        if image.width * image.height > MAX_SOURCE_PIXELS:
            raise ValueError("WebP exceeds the pixel limit")
        image.load()
    return {"source_hash": source_hash}


def main():
    # The launcher supplies only manifest metadata. Source PNGs are local.
    task = json.loads(sys.stdin.buffer.readline(MAX_MANIFEST_BYTES + 4096))
    root = Path(os.environ["LOCAL_DIRECTORY_PARENT"]).resolve(strict=True)
    if "people" in task:
        print(json.dumps(people_image(root, task["people"])))
        return
    directory = task["directory"]
    trailer = task["trailer"]
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", trailer) or not re.fullmatch(
        rf"drama/life-story-[0-9]+/{trailer}", directory
    ):
        raise ValueError("Invalid trailer directory")
    if task.get("preflight") is True:
        failed = []
        for group, size in GROUP_SIZES.items():
            for index in range(size):
                key, _ = image_jobs(task["manifest"], trailer, directory, group, index)
                try:
                    with open_source(read_source(root, directory, key)) as original:
                        original.load()
                except (OSError, ValueError, Image.DecompressionBombError):
                    failed.append(key)
        print(json.dumps(failed))
        return
    source_key, variants = image_jobs(task["manifest"], trailer, directory, task["group"], task["index"])
    missing = set(task["missing"])
    work = [variant for variant in variants if variant.key in missing]
    if {variant.key for variant in work} != missing:
        raise ValueError("Invalid variant selection")
    print(json.dumps(list(stage_variants(root, read_source(root, directory, source_key), work))))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, IndexError, TypeError, Image.DecompressionBombError):
        sys.exit("Invalid staging request or unreadable base PNG")
