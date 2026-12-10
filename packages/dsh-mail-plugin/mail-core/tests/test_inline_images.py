"""Regression tests for inline MIME image resolution (cid: & Content-Location)."""

from __future__ import annotations

import base64
from email.message import EmailMessage
from email.mime.application import MIMEApplication
from email.mime.image import MIMEImage
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
import unittest

from mail_core import mime_parse


# Minimal valid 1x1 PNG bytes
_PNG_1X1 = (
    b"\x89PNG\r\n\x1a\n"
    b"\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89"
    b"\x00\x00\x00\x0bIDATx\x9cc`\x00\x02\x00\x00\x05\x00\x01\r\n-\xb4"
    b"\x00\x00\x00\x00IEND\xaeB`\x82"
)

# Minimal valid JPEG prefix bytes
_JPEG_BYTES = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"


class InlineImagesTests(unittest.TestCase):
    def test_octet_stream_png_is_sniffed_and_inlined(self):
        msg = MIMEMultipart("related")
        msg["Subject"] = "Internal signature"
        msg.attach(MIMEText('<p>Hi</p><img src="cid:cbe_logo@corp.local" alt="CBE">', "html", "utf-8"))
        part = MIMEApplication(_PNG_1X1, _subtype="octet-stream")
        part.add_header("Content-ID", "<cbe_logo@corp.local>")
        part.add_header("Content-Disposition", "inline", filename="cbe.png")
        msg.attach(part)

        parsed = mime_parse.parse_message(msg.as_bytes())
        self.assertIn("data:image/png;base64,", parsed["html"])
        self.assertNotIn("cid:", parsed["html"])

    def test_svg_is_never_inlined(self):
        msg = MIMEMultipart("related")
        msg["Subject"] = "SVG blocked"
        msg.attach(MIMEText('<img src="cid:bad_svg">', "html", "utf-8"))
        part = MIMEApplication(b"<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>", _subtype="svg+xml")
        part.replace_header("Content-Type", "image/svg+xml")
        part.add_header("Content-ID", "<bad_svg>")
        msg.attach(part)

        parsed = mime_parse.parse_message(msg.as_bytes())
        self.assertNotIn("data:image/svg+xml", parsed["html"])
        self.assertIn("cid:bad_svg", parsed["html"])

    def test_aliases_and_html_entity_and_local_part_cid_matching(self):
        msg = MIMEMultipart("related")
        msg["Subject"] = "CID edge cases"
        html = (
            '<img src="cid:logo&#64;chinabridgeenergy.com">'
            '<img src="cid:sig_img">'
        )
        msg.attach(MIMEText(html, "html", "utf-8"))

        p1 = MIMEImage(_PNG_1X1, _subtype="x-png")
        p1.add_header("Content-ID", '<"logo@chinabridgeenergy.com">')
        msg.attach(p1)

        p2 = MIMEImage(_JPEG_BYTES, _subtype="pjpeg")
        p2.add_header("Content-ID", "<sig_img@01DB1234.56789ABC>")
        msg.attach(p2)

        parsed = mime_parse.parse_message(msg.as_bytes())
        self.assertIn("data:image/png;base64,", parsed["html"])
        self.assertIn("data:image/jpeg;base64,", parsed["html"])
        self.assertNotIn("cid:", parsed["html"])

    def test_single_unmatched_cid_gateway_rewrite_fallback(self):
        msg = MIMEMultipart("related")
        msg["Subject"] = "Gateway rewrote Content-ID"
        msg.attach(MIMEText('<img src="cid:original_logo_id" alt="CBE">', "html", "utf-8"))
        part = MIMEImage(_PNG_1X1, _subtype="png")
        part.add_header("Content-ID", "<gateway_rewritten_9999@mail.aliyun.com>")
        part.add_header("Content-Disposition", "inline", filename="logo.png")
        msg.attach(part)

        parsed = mime_parse.parse_message(msg.as_bytes())
        self.assertIn("data:image/png;base64,", parsed["html"])
        self.assertNotIn("cid:", parsed["html"])

    def test_content_location_relative_and_exact_url_inlining(self):
        msg = MIMEMultipart("related")
        msg["Subject"] = "MHTML Content-Location"
        html = '<img src="image001.png" alt="CBE"><img src="https://intranet.corp/banner.jpg">'
        msg.attach(MIMEText(html, "html", "utf-8"))

        p1 = MIMEImage(_PNG_1X1, _subtype="png")
        p1.add_header("Content-Location", "image001.png")
        msg.attach(p1)

        p2 = MIMEImage(_JPEG_BYTES, _subtype="jpeg")
        p2.add_header("Content-Location", "https://intranet.corp/banner.jpg")
        msg.attach(p2)

        parsed = mime_parse.parse_message(msg.as_bytes())
        self.assertIn("data:image/png;base64,", parsed["html"])
        self.assertIn("data:image/jpeg;base64,", parsed["html"])
        self.assertNotIn("image001.png", parsed["html"])
        self.assertNotIn("intranet.corp", parsed["html"])

    def test_large_logo_and_over_1mb_email_do_not_truncate_data_uri(self):
        # 400 KB PNG signature logo (previously dropped by 256 KB cap) + 900 KB PDF attachment (total > 1 MB)
        big_png = _PNG_1X1 + (b"\x00" * (400 * 1024))
        big_pdf = b"%PDF-1.4\n" + (b"A" * (900 * 1024))

        msg = MIMEMultipart("mixed")
        msg["Subject"] = "Big attachment + big logo"
        rel = MIMEMultipart("related")
        rel.attach(MIMEText('<p>Hello</p><img src="cid:big_cbe" alt="CBE">', "html", "utf-8"))
        logo = MIMEImage(big_png, _subtype="png")
        logo.add_header("Content-ID", "<big_cbe>")
        rel.attach(logo)
        msg.attach(rel)

        pdf = MIMEApplication(big_pdf, _subtype="pdf")
        pdf.add_header("Content-Disposition", "attachment", filename="deck.pdf")
        msg.attach(pdf)

        raw = msg.as_bytes()
        self.assertGreater(len(raw), mime_parse.MAX_RAW_BYTES)
        parsed = mime_parse.parse_message(raw, len(raw))
        expected_b64 = base64.b64encode(big_png).decode("ascii")
        self.assertIn(f'data:image/png;base64,{expected_b64}"', parsed["html"])
        self.assertNotIn("cid:", parsed["html"])

    def test_has_unresolved_inline_images_helper(self):
        self.assertTrue(mime_parse.has_unresolved_inline_images('<img src="cid:abc">'))
        self.assertTrue(mime_parse.has_unresolved_inline_images('<img src="image001.png" alt="CBE">'))
        self.assertFalse(mime_parse.has_unresolved_inline_images('<img src="data:image/png;base64,AAA">'))
        self.assertFalse(mime_parse.has_unresolved_inline_images('<img src="https://cdn.example.com/a.png">'))
        self.assertFalse(mime_parse.has_unresolved_inline_images('<a href="relative.html">link</a>'))


if __name__ == "__main__":
    unittest.main()
