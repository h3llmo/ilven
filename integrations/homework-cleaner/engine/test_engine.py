import os
import unittest

import cv2
import numpy as np

os.environ.setdefault("ENGINE_TOKEN", "t" * 32)
import engine  # noqa: E402

W, H = 1654, 2339


def page():
    """A synthetic worksheet: printed text, a ruled answer line, a dotted line, a black header bar, a box."""
    p = np.full((H, W, 3), 250, np.uint8)
    cv2.rectangle(p, (100, 100), (1550, 160), (30, 30, 30), -1)                      # header bar
    cv2.putText(p, "Question 1", (130, 145), cv2.FONT_HERSHEY_SIMPLEX, 1.2, (250, 250, 250), 2)
    cv2.putText(p, "Complete the sentence.", (100, 300), cv2.FONT_HERSHEY_SIMPLEX, 1.4, (20, 20, 20), 3)
    cv2.line(p, (100, 420), (1550, 420), (40, 40, 40), 2)                            # answer line
    for x in range(100, 1550, 14):
        cv2.circle(p, (x, 620), 2, (60, 60, 60), -1)                                 # dotted line
    cv2.rectangle(p, (100, 800), (700, 1000), (40, 40, 40), 2)                       # box
    return p


def handwriting(p, colour=(30, 30, 30)):
    """Cursive-like strokes written on the answer line and inside the box."""
    q = p.copy()
    for k in range(6):
        pts = np.array([[200 + k * 120 + i * 10, 400 - int(25 * np.sin(i / 2.0))] for i in range(10)], np.int32)
        cv2.polylines(q, [pts], False, colour, 3)
    cv2.polylines(q, [np.array([[200, 900], [300, 860], [400, 950], [500, 870]], np.int32)], False, colour, 4)
    return q


def dark(img, x0, y0, x1, y1, t=128):
    return int((cv2.cvtColor(img[y0:y1, x0:x1], cv2.COLOR_BGR2GRAY) < t).sum())


class CleanTest(unittest.TestCase):
    def test_zone_clears_handwriting_keeps_lines_and_nothing_outside_changes(self):
        clean_page, filled = page(), handwriting(page())
        zones = [engine.Zone(150 / W, 340 / H, 800 / W, 100 / H), engine.Zone(150 / W, 830 / H, 400 / W, 150 / H)]
        out = engine.clean(filled, zones)
        # handwriting above the answer line is gone
        self.assertLess(dark(out, 180, 360, 950, 410), 30)
        # the answer line and the box border are still there along the zone
        self.assertGreater(dark(out, 180, 417, 950, 424), 0.8 * dark(clean_page, 180, 417, 950, 424))
        self.assertGreater(dark(out, 99, 830, 103, 980), 0.8 * dark(clean_page, 99, 830, 103, 980))
        # outside the zones, every pixel is identical
        mask = np.ones((H, W), bool)
        for z in zones:
            x0, y0, x1, y1 = z.px(out.shape)
            mask[y0:y1, x0:x1] = False
        self.assertTrue((out[mask] == filled[mask]).all())

    def test_colour_zone_removes_coloured_ink_only(self):
        p = page()
        marked = p.copy()
        cv2.line(marked, (90, 260), (700, 320), (80, 160, 40), 4)   # green teacher stroke over printed text (BGR)
        out = engine.clean(marked, [engine.Zone(80 / W, 240 / H, 700 / W, 100 / H, "color")])
        green = lambda im: int(((im[:, :, 1].astype(int) - im[:, :, 2]) > 60).sum())
        self.assertLess(green(out), 0.1 * green(marked))
        self.assertGreater(dark(out, 100, 260, 700, 310), 0.85 * dark(p, 100, 260, 700, 310), "printed text kept")

    def test_header_bar_survives_a_clear_zone(self):
        p = page()
        out = engine.clean(p, [engine.Zone(0.05, 0.03, 0.9, 0.05)])
        self.assertGreater(dark(out, 300, 110, 1500, 150), 0.9 * dark(p, 300, 110, 1500, 150))


class ScanTest(unittest.TestCase):
    def photo(self):
        """The worksheet photographed on a dark table, tilted, under warm light."""
        ph = np.full((2600, 2000, 3), (40, 50, 60), np.uint8)
        src = np.array([[0, 0], [W, 0], [W, H], [0, H]], np.float32)
        dst = np.array([[250, 180], [1750, 120], [1820, 2300], [180, 2360]], np.float32)
        M = cv2.getPerspectiveTransform(src, dst)
        warped = cv2.warpPerspective(handwriting(page()), M, (2000, 2600), borderValue=(0, 0, 0))
        mask = cv2.warpPerspective(np.full((H, W), 255, np.uint8), M, (2000, 2600))
        ph[mask > 0] = warped[mask > 0]
        warm = ph.astype(np.float32) * np.array([0.75, 0.88, 1.0])
        return warm.astype(np.uint8), dst

    def test_corners_found_and_scan_is_white_a4(self):
        ph, dst = self.photo()
        corners, found = engine.guess_corners(ph)
        self.assertTrue(found)
        got = np.array(corners) * [ph.shape[1], ph.shape[0]]
        self.assertLess(float(np.abs(got - dst).max()), 60)
        s = engine.scan(ph, corners)
        self.assertEqual(s.shape[1], engine.PAGE_WIDTH)
        self.assertAlmostEqual(s.shape[0] / s.shape[1], engine.A4, places=2)
        self.assertGreater(float(np.median(s)), 235, "paper whitened")
        b, g, r = (float(np.median(s[:, :, i])) for i in range(3))
        self.assertLess(abs(r - b), 12, "warm light removed")

    def test_whole_photo_keeps_its_proportions_when_not_a4(self):
        s = engine.scan(np.full((1000, 1000, 3), 200, np.uint8), None)
        self.assertEqual(s.shape[:2], (engine.PAGE_WIDTH, engine.PAGE_WIDTH))


class DetectorTest(unittest.TestCase):
    def test_model_proposes_zones_around_handwriting(self):
        d = engine.Detector(engine.Path("/app/model/fcn.onnx"))
        zones = d.propose(handwriting(page()))
        self.assertTrue(zones)
        # some zone covers the writing on the answer line
        self.assertTrue(any(z.y * H < 400 < (z.y + z.h) * H and z.x * W < 500 < (z.x + z.w) * W for z in zones))


class HttpTest(unittest.TestCase):
    def test_token_required_and_round_trip(self):
        from fastapi.testclient import TestClient
        import app as service
        c = TestClient(service.app)
        ok, buf = cv2.imencode(".png", handwriting(page()))
        body = buf.tobytes()
        self.assertEqual(c.post("/clean?zones=[]", content=body).status_code, 401)
        self.assertEqual(c.post("/clean?zones=[]", content=body, headers={"x-engine-token": "x" * 32}).status_code, 401)
        h = {"x-engine-token": "t" * 32}
        self.assertEqual(c.post("/clean?zones=[{\"x\":2}]", content=body, headers=h).status_code, 400)
        self.assertEqual(c.post("/clean?zones=[]", content=b"nope", headers=h).status_code, 400)
        r = c.post("/clean?zones=" + '[{"x":0.1,"y":0.15,"w":0.5,"h":0.05}]', content=body, headers=h)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers["content-type"], "image/png")
        self.assertTrue(c.post("/pdf", content=body, headers=h).content.startswith(b"%PDF"))
        self.assertEqual(c.post("/corners", content=body, headers=h).json()["found"], False)
        two = len(body).to_bytes(4, "big") + body + len(body).to_bytes(4, "big") + body
        r = c.post("/pdf-pages", content=two, headers=h)
        self.assertTrue(r.content.startswith(b"%PDF"))
        self.assertEqual(r.content.count(b"/Type /Page\n") + r.content.count(b"/Type /Page\r") + r.content.count(b"/Type /Page "), 2)
        self.assertEqual(c.post("/pdf-pages", content=two[:-5], headers=h).status_code, 400)


if __name__ == "__main__":
    unittest.main()
