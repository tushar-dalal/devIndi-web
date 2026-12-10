"""Update checks against a fake devindi.in (no network)."""
import hashlib
import io
import os
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from shiftdrop import updates as U  # noqa: E402

REL = "https://github.com/tushar-dalal/devIndi-web/releases/download/shotly-v1.0.1/"
PAYLOAD = b"MZ fake installer bytes" * 1000
SHA = hashlib.sha256(PAYLOAD).hexdigest()


def feed(**over):
    f = {"app": "shotly", "version": "1.0.1", "notes": "Now checks for updates.",
         "page": "https://devindi.in/shotly/",
         "downloads": {"windows": {"url": REL + "Shotly-Setup.exe", "sha256": SHA, "install": True},
                       "mac": {"url": REL + "Shotly.dmg"}}}
    f.update(over)
    return f


class FakeResp(io.BytesIO):
    def __init__(self, data, length=True):
        super().__init__(data)
        self.headers = {"Content-Length": str(len(data))} if length else {}


class VersionTests(unittest.TestCase):
    def test_compare(self):
        self.assertTrue(U.is_newer("1.0.1", "1.0.0"))
        self.assertTrue(U.is_newer("1.10.0", "1.9.9"))
        self.assertTrue(U.is_newer("2", "1.9"))
        self.assertFalse(U.is_newer("1.0.0", "1.0.0"))
        self.assertFalse(U.is_newer("1.0", "1.0.0"))
        self.assertFalse(U.is_newer("0.9.9", "1.0.0"))
        self.assertFalse(U.is_newer("garbage", "1.0.0"))

    def test_due(self):
        now = 1_000_000.0
        self.assertTrue(U.due(0, now))
        self.assertFalse(U.due(now - 3600, now))
        self.assertTrue(U.due(now - U.CHECK_EVERY, now))
        self.assertTrue(U.due(now + 86400, now))  # clock went backwards


class FeedTests(unittest.TestCase):
    def test_offers_windows_installer(self):
        up = U.parse_feed(feed(), "shotly", "1.0.0", "windows")
        self.assertEqual(up.version, "1.0.1")
        self.assertTrue(up.install)
        self.assertEqual(up.sha256, SHA)
        self.assertEqual(up.url, REL + "Shotly-Setup.exe")

    def test_up_to_date(self):
        self.assertIsNone(U.parse_feed(feed(), "shotly", "1.0.1", "windows"))
        self.assertIsNone(U.parse_feed(feed(version="1.0.0"), "shotly", "1.0.1", "windows"))

    def test_other_apps_feed_is_ignored(self):
        self.assertIsNone(U.parse_feed(feed(app="shiftdrop"), "shotly", "1.0.0", "windows"))

    def test_nonsense_is_ignored(self):
        for bad in (None, [], "x", {"app": "shotly"}, feed(version=5)):
            self.assertIsNone(U.parse_feed(bad, "shotly", "1.0.0", "windows"))

    def test_mac_falls_back_to_generic_mac_and_opens_browser(self):
        up = U.parse_feed(feed(), "shotly", "1.0.0", "mac-arm64")
        self.assertEqual(up.url, REL + "Shotly.dmg")
        self.assertFalse(up.install)

    def test_no_download_for_platform_points_at_page(self):
        up = U.parse_feed(feed(), "shotly", "1.0.0", "linux")
        self.assertEqual(up.url, "https://devindi.in/shotly/")
        self.assertFalse(up.install)

    def test_links_off_devindi_are_never_followed(self):
        f = feed(page="https://evil.example/", downloads={
            "windows": {"url": "https://evil.example/Shotly-Setup.exe", "sha256": SHA, "install": True}})
        up = U.parse_feed(f, "shotly", "1.0.0", "windows")
        self.assertEqual(up.url, "https://devindi.in/")
        self.assertFalse(up.install)

    def test_installer_without_valid_fingerprint_is_not_installed(self):
        f = feed()
        f["downloads"]["windows"]["sha256"] = "abc"
        up = U.parse_feed(f, "shotly", "1.0.0", "windows")
        self.assertFalse(up.install)
        self.assertEqual(up.url, REL + "Shotly-Setup.exe")  # still offered, in the browser

    def test_check_uses_feed_url_and_user_agent(self):
        seen = {}
        def fetch(url, ua, timeout):
            seen.update(url=url, ua=ua)
            return feed()
        up = U.check("shotly", "1.0.0", platform="windows", fetch=fetch)
        self.assertEqual(up.version, "1.0.1")
        self.assertEqual(seen["url"], "https://devindi.in/updates/shotly.json")
        self.assertTrue(seen["ua"].startswith("devIndi-shotly/1.0.0"))

    def test_offline_raises_connection_error(self):
        def fetch(url, ua, timeout):
            raise ConnectionError("offline")
        with self.assertRaises(ConnectionError):
            U.check("shotly", "1.0.0", fetch=fetch)


class DownloadTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="shiftdrop_upd_test_")
        self.up = U.parse_feed(feed(), "shotly", "1.0.0", "windows")

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_good_download_is_kept(self):
        seen = []
        path = U.download(self.up, "shotly", "1.0.0", dest_dir=self.dir,
                          progress=lambda d, t: seen.append((d, t)),
                          opener=lambda url, ua, t: FakeResp(PAYLOAD))
        self.assertEqual(open(path, "rb").read(), PAYLOAD)
        self.assertEqual(os.path.basename(path), "Shotly-Setup.exe")
        self.assertEqual(seen[-1], (len(PAYLOAD), len(PAYLOAD)))

    def test_tampered_download_is_deleted(self):
        with self.assertRaises(U.UpdateError) as cm:
            U.download(self.up, "shotly", "1.0.0", dest_dir=self.dir,
                       opener=lambda url, ua, t: FakeResp(PAYLOAD + b"evil"))
        self.assertIn("fingerprint", str(cm.exception))
        self.assertEqual(os.listdir(self.dir), [])

    def test_cancel_deletes_partial_file(self):
        with self.assertRaises(U.UpdateError):
            U.download(self.up, "shotly", "1.0.0", dest_dir=self.dir, progress=lambda d, t: False,
                       opener=lambda url, ua, t: FakeResp(PAYLOAD))
        self.assertEqual(os.listdir(self.dir), [])

    def test_browser_only_update_cannot_be_downloaded(self):
        up = U.parse_feed(feed(), "shotly", "1.0.0", "mac-arm64")
        with self.assertRaises(U.UpdateError):
            U.download(up, "shotly", "1.0.0", dest_dir=self.dir, opener=lambda *a: FakeResp(PAYLOAD))


if __name__ == "__main__":
    unittest.main()
