"""Regression coverage for MakeImage -> MakeVideo local-only asset handoff."""
import json
from PIL import Image
import struct
import zlib
from pathlib import Path
import tempfile
import unittest

from demo import render, sha256
from export_makevideo import HandoffError, export_storyboard, _validate_still_png


class MakeVideoHandoffTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.image = self.root / "image.png"
        self.receipt = self.root / "receipt.json"
        self.out = self.root / "storyboard.json"
        render(self.image, self.receipt, title="Original work", subtitle="Local composite",
               width=640, height=360)
        self.source_digest = sha256(self.image)

    def test_exports_portable_storyboard_without_modifying_inputs(self):
        result = export_storyboard(self.image, self.receipt, self.out,
                                   title="Juss scene", aspect="9:16")
        self.assertEqual(result["schema"], "makevideo/storyboard/v1")
        self.assertFalse(result["publication_authorized"])
        doc = json.loads(self.out.read_text())
        self.assertEqual(doc["format"], "9:16")
        self.assertEqual(doc["title"], "Juss scene")
        self.assertEqual(len(doc["shots"]), 1)
        self.assertTrue(doc["shots"][0]["imageData"].startswith("data:image/jpeg;base64,"))
        self.assertLessEqual(len(doc["shots"][0]["imageData"]), 105_000)
        self.assertIn(self.source_digest, doc["shots"][0]["continuity"])
        self.assertNotIn(str(self.root), self.out.read_text())
        self.assertEqual(self.source_digest, sha256(self.image))

    def test_rejects_modified_png_and_preserves_target(self):
        with self.image.open("ab") as target:
            target.write(b"modified")
        with self.assertRaisesRegex(HandoffError, "do not match"):
            export_storyboard(self.image, self.receipt, self.out)
        self.assertFalse(self.out.exists())

    def test_rejects_unsupported_proof_and_missing_authority_boundary(self):
        receipt = json.loads(self.receipt.read_text())
        receipt["state"] = "PUBLISHED"
        self.receipt.write_text(json.dumps(receipt))
        with self.assertRaisesRegex(HandoffError, "unverified"):
            export_storyboard(self.image, self.receipt, self.out)
        self.assertFalse(self.out.exists())

    def test_rejects_conflicting_authority_and_inference_claims(self):
        original = json.loads(self.receipt.read_text())
        for group, key, value in (("continuity_cookie","release_authority",True),
                                 ("output","ai_inference_verified",True),
                                 ("output","full_decode",False),
                                 ("continuity_cookie","parent","incorrect")):
            proof = json.loads(json.dumps(original))
            proof[group][key] = value
            self.receipt.write_text(json.dumps(proof))
            with self.subTest(key=key):
                with self.assertRaises(HandoffError):
                    export_storyboard(self.image,self.receipt,self.out)
                self.assertFalse(self.out.exists())

    def test_rejects_wrong_declared_byte_count(self):
        receipt = json.loads(self.receipt.read_text())
        receipt["output"]["bytes"] += 1
        self.receipt.write_text(json.dumps(receipt))
        with self.assertRaisesRegex(HandoffError, "byte count"):
            export_storyboard(self.image,self.receipt,self.out)
        self.assertFalse(self.out.exists())

    def test_rejects_real_animated_png_even_with_matching_byte_digest(self):
        animated = self.root / "animated.png"
        Image.new("RGB",(640,360),"red").save(animated,save_all=True,
            append_images=[Image.new("RGB",(640,360),"blue")],duration=100,loop=0)
        receipt=json.loads(self.receipt.read_text())
        receipt["output"]["bytes"]=animated.stat().st_size
        receipt["output"]["sha256"]=sha256(animated)
        self.receipt.write_text(json.dumps(receipt))
        with self.assertRaisesRegex(HandoffError,"single still PNG"):
            export_storyboard(animated,self.receipt,self.out)
        self.assertFalse(self.out.exists())

    def test_legacy_receipt_is_explicitly_byte_only(self):
        receipt=json.loads(self.receipt.read_text())
        for key in ("bytes","pixel_sha256","full_decode","ai_inference_verified"):
            receipt["output"].pop(key)
        receipt["continuity_cookie"]={"publish_authority":False}
        self.receipt.write_text(json.dumps(receipt))
        result=export_storyboard(self.image,self.receipt,self.out)
        self.assertFalse(result["publication_authorized"])
        self.assertIn("Legacy byte-only receipt",json.loads(self.out.read_text())["shots"][0]["continuity"])

    def test_strict_png_chunk_sequence_and_crc(self):
        def chunk(kind,body=b""):
            return struct.pack(">I",len(body))+kind+body+struct.pack(">I",zlib.crc32(kind+body)&0xffffffff)
        signature=b"\x89PNG\r\n\x1a\n"
        header=struct.pack(">IIBBBBB",1,1,8,2,0,0,0)
        data=zlib.compress(b"\0\xff\0\0")
        def png(*chunks):return signature+b"".join(chunks)
        valid=png(chunk(b"IHDR",header),chunk(b"IDAT",data),chunk(b"IEND"))
        _validate_still_png(valid)
        badcrc=bytearray(valid);badcrc[29]^=1
        cases=[(bytes(badcrc),"CRC mismatch"),
               (png(chunk(b"IHDR",header),chunk(b"IHDR",header),chunk(b"IDAT",data),chunk(b"IEND")),"Duplicate"),
               (png(chunk(b"IHDR",header+b"\0"),chunk(b"IDAT",data),chunk(b"IEND")),"malformed PNG IHDR"),
               (png(chunk(b"IHDR",header),chunk(b"ABCD"),chunk(b"IDAT",data),chunk(b"IEND")),"Unknown critical"),
               (png(chunk(b"IHDR",header),chunk(b"IDAT",data[:2]),chunk(b"tEXt",b"x"),chunk(b"IDAT",data[2:]),chunk(b"IEND")),"IDAT ordering"),
               (png(chunk(b"IHDR",header),chunk(b"IDAT",data),chunk(b"PLTE",b"\0\0\0"),chunk(b"IEND")),"PLTE ordering"),
               (valid+b"\0","trailing bytes")]
        for malformed,reason in cases:
            with self.subTest(reason=reason):
                with self.assertRaisesRegex(HandoffError,reason):_validate_still_png(malformed)

    def test_real_transparent_png_cannot_pass_even_legacy_byte_only(self):
        image=self.root/"transparent.png"
        Image.new("RGBA",(640,360),(255,0,0,0)).save(image)
        receipt=json.loads(self.receipt.read_text())
        for key in ("bytes","pixel_sha256","full_decode","ai_inference_verified"):
            receipt["output"].pop(key)
        receipt["output"]["sha256"]=sha256(image)
        receipt["continuity_cookie"]={"publish_authority":False}
        self.receipt.write_text(json.dumps(receipt))
        with self.assertRaisesRegex(HandoffError,"opaque"):
            export_storyboard(image,self.receipt,self.out)
        self.assertFalse(self.out.exists())

    def test_one_pixel_dimensions_do_not_accept_boolean_float_or_string_values(self):
        image=self.root/"one-pixel.png"
        Image.new("RGB",(1,1),"red").save(image)
        receipt=json.loads(self.receipt.read_text())
        for key in ("bytes","pixel_sha256","full_decode","ai_inference_verified"):
            receipt["output"].pop(key)
        receipt["output"].update(sha256=sha256(image),width=1,height=1)
        receipt["continuity_cookie"]={"publish_authority":False}
        for axis in ("width","height"):
            for bad in (True,1.0,"1"):
                invalid=json.loads(json.dumps(receipt))
                invalid["output"][axis]=bad
                self.receipt.write_text(json.dumps(invalid))
                with self.subTest(axis=axis,bad=bad):
                    with self.assertRaisesRegex(HandoffError,"invalid PNG dimensions"):
                        export_storyboard(image,self.receipt,self.out)
                    self.assertFalse(self.out.exists())
        self.receipt.write_text(json.dumps(receipt))
        result=export_storyboard(image,self.receipt,self.out)
        self.assertFalse(result["publication_authorized"])

    def test_never_overwrites_existing_file_or_inputs(self):
        self.out.write_text("keep this", encoding="utf-8")
        with self.assertRaisesRegex(HandoffError, "overwrite"):
            export_storyboard(self.image, self.receipt, self.out)
        self.assertEqual(self.out.read_text(), "keep this")
        with self.assertRaisesRegex(HandoffError, "distinct"):
            export_storyboard(self.image, self.receipt, self.receipt)

    def test_rejects_tampered_decoded_pixel_digest(self):
        receipt = json.loads(self.receipt.read_text())
        receipt["output"]["pixel_sha256"] = "0" * 64
        self.receipt.write_text(json.dumps(receipt))
        with self.assertRaisesRegex(HandoffError, "Decoded pixels differ"):
            export_storyboard(self.image, self.receipt, self.out)
        self.assertFalse(self.out.exists())

    def test_rejects_wrong_dimensions_and_invalid_titles(self):
        receipt = json.loads(self.receipt.read_text())
        receipt["output"]["width"] = 999
        self.receipt.write_text(json.dumps(receipt))
        with self.assertRaisesRegex(HandoffError, "dimensions"):
            export_storyboard(self.image, self.receipt, self.out)
        with self.assertRaisesRegex(HandoffError, "title"):
            export_storyboard(self.image, self.receipt, self.out, title="")


if __name__ == "__main__":
    unittest.main()
