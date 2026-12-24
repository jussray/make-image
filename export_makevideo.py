#!/usr/bin/env python3
"""Export a verified local MakeImage PNG as a portable MakeVideo storyboard.

The receipt proves only matching local file bytes, NOT trusted provenance,
AI inference, asset rights, or approval to publish. Never modifies inputs.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
from io import BytesIO
import json
from pathlib import Path
import re
import sys
import struct
import zlib
from datetime import datetime, timezone
from PIL import Image, ImageOps, UnidentifiedImageError
from demo import sha256

RECEIPT_SCHEMA = "makeimage/local-composite/v1"
STORYBOARD_SCHEMA = "makevideo/storyboard/v1"
SHA_RE = re.compile(r"^[0-9a-f]{64}$")
FORMAT_SIZE = {"16:9": (960, 540), "9:16": (540, 960), "1:1": (720, 720)}
MAX_IMAGE_BYTES = 8 * 1024 * 1024
MAX_RECEIPT_BYTES = 64 * 1024
MAX_IMAGE_CHARS = 105_000


class HandoffError(ValueError):
    """A source or output failed explicit validation."""


def _validate_still_png(data: bytes) -> None:
    """Verify bounded PNG chunk framing/CRC and the critical chunk sequence."""
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise HandoffError("Invalid PNG signature.")
    offset, seen_header, seen_palette, seen_data, data_closed, seen_end = 8, False, False, False, False, False
    depth = color = palette_entries = 0
    seen_transparency = False
    allowed_depths = {0:(1,2,4,8,16), 2:(8,16), 3:(1,2,4,8), 4:(8,16), 6:(8,16)}
    while offset + 12 <= len(data):
        length = struct.unpack_from(">I", data, offset)[0]
        kind = data[offset+4:offset+8]
        end = offset+length+12
        if end > len(data) or not re.fullmatch(rb"[A-Za-z]{4}", kind) or not 65 <= kind[2] <= 90:
            raise HandoffError("Malformed PNG chunk.")
        payload = data[offset+8:end-4]
        observed = struct.unpack_from(">I", data, end-4)[0]
        if zlib.crc32(kind+payload) & 0xffffffff != observed:
            raise HandoffError("PNG chunk CRC mismatch.")
        if kind in (b"acTL",b"fcTL",b"fdAT"):
            raise HandoffError("Expected a single still PNG, not animated PNG.")
        if not seen_header and kind != b"IHDR":
            raise HandoffError("IHDR must be the first PNG chunk.")
        if kind == b"IHDR":
            if seen_header or length != 13:
                raise HandoffError("Duplicate or malformed PNG IHDR.")
            width,height,depth,color,compression,filtering,interlace = struct.unpack(">IIBBBBB",payload)
            if not (0 < width <= 8192 and 0 < height <= 8192 and width*height <= 20_000_000
                    and depth in allowed_depths.get(color,()) and compression == filtering == 0 and interlace in (0,1)):
                raise HandoffError("Unsupported PNG IHDR.")
            seen_header=True
        elif kind == b"PLTE":
            if (seen_palette or seen_data or seen_transparency or color in (0,4) or not 0 < length <= 768 or length % 3
                    or color == 3 and length//3 > 2**depth):
                raise HandoffError("Invalid PNG PLTE ordering or size.")
            seen_palette=True
            palette_entries=length//3
        elif kind == b"tRNS":
            if (seen_transparency or seen_data or color in (4,6)
                or color == 0 and length != 2 or color == 2 and length != 6
                or color == 3 and (not seen_palette or not 0 < length <= palette_entries)):
                raise HandoffError("Invalid PNG transparency chunk.")
            seen_transparency=True
        elif kind == b"IDAT":
            if data_closed or color == 3 and not seen_palette:
                raise HandoffError("Invalid PNG IDAT ordering.")
            seen_data=True
        elif kind == b"IEND":
            if length or not seen_data or end != len(data):
                raise HandoffError("Invalid PNG end or trailing bytes.")
            seen_end=True
            break
        elif 65 <= kind[0] <= 90:
            raise HandoffError("Unknown critical PNG chunk.")
        if seen_data and kind != b"IDAT":
            data_closed=True
        offset=end
    if not seen_header or not seen_data or not seen_end:
        raise HandoffError("Incomplete PNG chunk structure.")


def _receipt(path: Path) -> dict:
    if not path.is_file() or not 0 < path.stat().st_size <= MAX_RECEIPT_BYTES:
        raise HandoffError("MakeImage receipt must be a local JSON file <= 64 KiB.")
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (ValueError, UnicodeError) as exc:
        raise HandoffError("MakeImage receipt is not valid JSON.") from exc
    if not isinstance(value, dict):
        raise HandoffError("MakeImage receipt must be a JSON object.")
    if value.get("schema") != RECEIPT_SCHEMA or value.get("state") != "VERIFIED_LOCAL_RENDER":
        raise HandoffError("Unsupported or unverified MakeImage receipt.")
    output = value.get("output")
    if not isinstance(output, dict) or output.get("format") != "PNG":
        raise HandoffError("MakeImage receipt must identify PNG output.")
    if (type(output.get("width")) is not int or type(output.get("height")) is not int
            or not 0 < output["width"] <= 8192 or not 0 < output["height"] <= 8192
            or output["width"] * output["height"] > 20_000_000):
        raise HandoffError("MakeImage receipt has invalid PNG dimensions.")
    digest = output.get("sha256")
    if not isinstance(digest, str) or not SHA_RE.fullmatch(digest):
        raise HandoffError("MakeImage receipt is missing a valid SHA-256 digest.")
    fingerprint = value.get("continuity_fingerprint")
    if not isinstance(fingerprint, str) or not SHA_RE.fullmatch(fingerprint):
        raise HandoffError("MakeImage receipt lacks a valid continuity fingerprint.")
    cookie = value.get("continuity_cookie")
    if (not isinstance(cookie, dict) or cookie.get("publish_authority") is not False
            or cookie.get("release_authority", False) is not False
            or output.get("ai_inference_verified", False) is not False):
        raise HandoffError("MakeImage receipt must not claim release, publishing, or AI inference authority.")
    if "parent" in cookie and cookie["parent"] != fingerprint[:16]:
        raise HandoffError("MakeImage continuity reference differs from its fingerprint.")
    if output.get("full_decode", True) is not True:
        raise HandoffError("MakeImage receipt explicitly reports incomplete decode.")
    if "pixel_sha256" in output and (not isinstance(output["pixel_sha256"], str)
            or not SHA_RE.fullmatch(output["pixel_sha256"]) or output.get("full_decode") is not True):
        raise HandoffError("MakeImage receipt has invalid decoded pixel proof.")
    if "bytes" in output and (type(output["bytes"]) is not int or output["bytes"] <= 0):
        raise HandoffError("MakeImage receipt has invalid byte count.")
    return value


def export_storyboard(image: Path, receipt: Path, output: Path, *,
                      title: str = "MakeImage scene", aspect: str = "16:9") -> dict:
    if aspect not in FORMAT_SIZE:
        raise HandoffError("Unsupported aspect ratio.")
    if not isinstance(title, str) or not title.strip() or len(title) > 100:
        raise HandoffError("Project title must be 1 to 100 characters.")
    image = image.expanduser().resolve(strict=True)
    receipt = receipt.expanduser().resolve(strict=True)
    output = output.expanduser().resolve()
    if len({image, receipt, output}) != 3:
        raise HandoffError("Input files and output must have distinct paths.")
    if image.suffix.lower() != ".png" or not 0 < image.stat().st_size <= MAX_IMAGE_BYTES:
        raise HandoffError("Image must be a local PNG <= 8 MiB.")
    if output.suffix.lower() != ".json":
        raise HandoffError("Storyboard must be saved as JSON.")
    if output.exists():
        raise HandoffError("Refusing to overwrite an existing storyboard.")

    proof = _receipt(receipt)
    image_bytes = image.read_bytes()
    if len(image_bytes) > MAX_IMAGE_BYTES or hashlib.sha256(image_bytes).hexdigest() != proof["output"]["sha256"]:
        raise HandoffError("Image bytes do not match the MakeImage receipt.")
    if "bytes" in proof["output"] and proof["output"]["bytes"] != len(image_bytes):
        raise HandoffError("PNG byte count differs from the receipt.")
    _validate_still_png(image_bytes)
    try:
        with Image.open(BytesIO(image_bytes)) as opened:
            if opened.format != "PNG" or opened.width * opened.height > 20_000_000:
                raise HandoffError("Expected a PNG with at most 20 megapixels.")
            if getattr(opened, "n_frames", 1) != 1 or getattr(opened, "is_animated", False):
                raise HandoffError("Expected a single still PNG, not animated PNG.")
            if opened.size != (proof["output"].get("width"), proof["output"].get("height")):
                raise HandoffError("PNG dimensions differ from the receipt.")
            opened.load()
            if opened.convert("RGBA").getchannel("A").getextrema() != (255,255):
                raise HandoffError("Decoded pixels must be opaque.")
            rgb = opened.convert("RGB")
            pixel_pin = proof["output"].get("pixel_sha256")
            if pixel_pin is not None and pixel_pin != hashlib.sha256(rgb.tobytes()).hexdigest():
                raise HandoffError("Decoded pixels differ from receipt.")
            canvas = ImageOps.fit(rgb, FORMAT_SIZE[aspect],
                                  method=Image.Resampling.LANCZOS)
    except (OSError, UnidentifiedImageError, ValueError) as exc:
        if isinstance(exc, HandoffError):
            raise
        raise HandoffError("PNG could not be decoded safely.") from exc

    data_url = None
    for quality in (80, 70, 60, 50, 40, 30, 20):
        encoded = BytesIO()
        canvas.save(encoded, format="JPEG", quality=quality, optimize=True)
        candidate = "data:image/jpeg;base64," + base64.b64encode(encoded.getvalue()).decode("ascii")
        if len(candidate) <= MAX_IMAGE_CHARS:
            data_url = candidate
            break
    if data_url is None:
        raise HandoffError("Image cannot fit within MakeVideo's per-shot size limit.")

    digest = proof["output"]["sha256"]
    fingerprint = proof["continuity_fingerprint"]
    continuity = (
        f"Source: MakeImage local PNG composite; original SHA-256 {digest}; "
        f"continuity {fingerprint}. File bytes matched receipt; "
        f"{'Decoded pixel digest matched' if pixel_pin is not None else 'Legacy byte-only receipt; decoded pixels not pinned'}. Not an "
        "authenticated producer, AI generation, rights grant, or publish approval."
    )
    project = {
        "schema": STORYBOARD_SCHEMA,
        "title": title.strip(), "format": aspect,
        "goal": "", "audience": "", "cta": "",
        "shots": [{
            "id": "makeimage-" + digest[:24],
            "title": "MakeImage scene", "duration": 4,
            "visual": "Imported MakeImage local composite. Review source and rights.",
            "caption": "", "narration": "",
            "continuity": continuity, "palette": "midnight",
            "imageData": data_url
        }],
        "updatedAt": datetime.now(timezone.utc).isoformat()
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    # Exclusive creation protects files produced by the user or another run.
    with output.open("x", encoding="utf-8") as target:
        json.dump(project, target, indent=2, ensure_ascii=False)
        target.write("\n")
    return {"storyboard": str(output), "source_sha256": digest,
            "schema": STORYBOARD_SCHEMA, "publication_authorized": False}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", required=True, type=Path, help="Local MakeImage PNG")
    parser.add_argument("--receipt", required=True, type=Path, help="Matching MakeImage receipt JSON")
    parser.add_argument("--output", required=True, type=Path, help="New MakeVideo storyboard JSON")
    parser.add_argument("--title", default="MakeImage scene")
    parser.add_argument("--format", choices=sorted(FORMAT_SIZE), default="16:9")
    args = parser.parse_args()
    try:
        print(json.dumps(export_storyboard(args.image, args.receipt, args.output,
                                           title=args.title, aspect=args.format), indent=2))
        return 0
    except (HandoffError, FileNotFoundError, FileExistsError) as exc:
        print(f"MakeImage handoff blocked: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
