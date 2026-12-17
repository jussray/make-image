import json
import tempfile
import unittest
from pathlib import Path
import sys
from PIL import Image
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from demo import ImageFlowError,render,sha256

class ImageProductionTest(unittest.TestCase):
    def test_output_is_real_png_with_provenance(self):
        with tempfile.TemporaryDirectory() as work:
            root=Path(work)
            png, receipt=root/'image.png',root/'receipt.json'
            result=render(png,receipt,title='Cinematic proof',subtitle='Local image',width=640,height=360)
            with Image.open(png) as image:
                self.assertEqual(image.size,(640,360))
                self.assertEqual(image.format,'PNG')
                self.assertNotEqual(image.getpixel((20,20)),image.getpixel((400,120)))
            self.assertEqual(result['output']['sha256'],sha256(png))
            self.assertEqual(result['output']['bytes'],png.stat().st_size)
            self.assertTrue(result['output']['full_decode'])
            with Image.open(png) as decoded:
                import hashlib
                self.assertEqual(result['output']['pixel_sha256'],hashlib.sha256(decoded.convert('RGB').tobytes()).hexdigest())
            self.assertFalse(result['output']['ai_inference_verified'])
            self.assertEqual(result['state'],'VERIFIED_LOCAL_RENDER')
            self.assertFalse(json.loads(receipt.read_text())['continuity_cookie']['publish_authority'])
            with self.assertRaises(ImageFlowError):render(png,receipt,title='Other',subtitle='Other',width=640,height=360)

    def test_receipt_serialization_failure_leaves_no_export(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as work:
            png, receipt = Path(work)/'image.png', Path(work)/'receipt.json'
            from demo import json
            dumps = json.dumps

            def serialize(value, **kwargs):
                if value.get('state') == 'VERIFIED_LOCAL_RENDER':
                    raise OSError('receipt encoding failed')
                return dumps(value, **kwargs)

            with patch('demo.json.dumps', side_effect=serialize):
                with self.assertRaises(OSError):
                    render(png,receipt,title='Local',subtitle='',width=640,height=360)
            self.assertFalse(png.exists())
            self.assertFalse(receipt.exists())

    def test_concurrent_receipt_is_preserved_without_orphaned_output(self):
        import os
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as work:
            png, receipt = Path(work)/'image.png', Path(work)/'receipt.json'
            link = os.link

            def publish(source, destination):
                if destination == receipt:
                    receipt.write_text('prior receipt', encoding='utf-8')
                return link(source, destination)

            with patch('demo.os.link', side_effect=publish):
                with self.assertRaises(FileExistsError):
                    render(png,receipt,title='Local',subtitle='',width=640,height=360)
            self.assertFalse(png.exists())
            self.assertEqual(receipt.read_text(), 'prior receipt')
            self.assertEqual(list(Path(work).iterdir()), [receipt])

    def test_oversized_brand_claim_fails_closed_without_clipping(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            png, receipt = root/'image.png', root/'receipt.json'
            with self.assertRaisesRegex(ImageFlowError, 'cannot fit safely'):
                render(png,receipt,title='W'*100,subtitle='',width=640,height=360)
            self.assertFalse(png.exists())
            self.assertFalse(receipt.exists())

    def test_reference_never_mutated_and_bad_paths_fail_closed(self):
        with tempfile.TemporaryDirectory() as work:
            root=Path(work)
            source=root/'source.png'
            Image.new('RGB',(120,90),(200,60,90)).save(source)
            checksum=sha256(source)
            result=render(root/'output.png',root/'receipt.json',reference=source,title='Verified photo',subtitle='',width=640,height=360)
            self.assertEqual(sha256(source),checksum)
            self.assertEqual(result['reference']['sha256'],checksum)
            with self.assertRaises(ImageFlowError):render(source,root/'new.json',reference=source,title='Bad',subtitle='',width=640,height=360)

if __name__=='__main__':unittest.main()