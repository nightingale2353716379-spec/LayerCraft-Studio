import io
import re
import shutil
import sys
from pathlib import Path
from PIL import Image

html = Path(r"e:\AI工作\ai拆图\qc_workbench\templates\index.html").read_text(encoding="utf-8")
js = Path(r"e:\AI工作\ai拆图\qc_workbench\static\js\app.js").read_text(encoding="utf-8")
html_ids = set(re.findall(r'\bid=["\']([A-Za-z0-9_\-]+)["\']', html))
js_ids = set(re.findall(r'\$\(["\']([A-Za-z0-9_\-]+)["\']\)', js))
missing = js_ids - html_ids
print(f"DOM ID check: HTML={len(html_ids)}, JS={len(js_ids)}, Missing={missing}")
assert not missing, f"Missing DOM IDs: {missing}"

sys.path.insert(0, r"e:\AI工作\ai拆图\qc_workbench")
import server

c = server.app.test_client()
buf = io.BytesIO()
Image.new("RGB", (256, 256), (220, 140, 160)).save(buf, format="PNG")
buf.seek(0)
r1 = c.post(
    "/api/v1/projects",
    data={"title": "Split Test", "project_id": "_tmp_split_test", "image": (buf, "_tmp_split_test.png")},
    content_type="multipart/form-data",
)
assert r1.status_code in (200, 201) and r1.get_json()["ok"], r1.data
pid = r1.get_json()["project_id"]

try:
    r2 = c.post(f"/api/v1/projects/{pid}/plan-layers", json={"mode": "preset", "template_id": "quick_8"})
    assert r2.status_code == 200 and r2.get_json()["added_count"] == 8

    r3 = c.post(f"/api/v1/projects/{pid}/run-split", json={"mode": "queue_agent"})
    j3 = r3.get_json()
    assert r3.status_code == 200 and j3["ok"] and j3["queued_count"] == 8 and Path(j3["queue_file"]).exists(), j3
    print("  [PASS] queue_agent dispatch:", j3["queued_count"], "layers ->", j3["queue_file"])

    r4 = c.post(
        f"/api/project/{pid}/layer/L00/extract",
        json={
            "target_layer_id": "L02",
            "bezier_paths": [
                {
                    "closed": True,
                    "points": [
                        {"x": 40, "y": 40, "ix": 40, "iy": 40, "ox": 40, "oy": 40},
                        {"x": 180, "y": 40, "ix": 180, "iy": 40, "ox": 180, "oy": 40},
                        {"x": 180, "y": 180, "ix": 180, "iy": 180, "ox": 180, "oy": 180},
                        {"x": 40, "y": 180, "ix": 40, "iy": 180, "ox": 40, "oy": 180},
                    ],
                }
            ],
            "antialias": True,
        },
    )
    j4 = r4.get_json()
    assert r4.status_code == 200 and j4["ok"] and j4["new_layer_id"] == "L02" and j4["filled_existing"] is True, j4
    print("  [PASS] target_layer_id direct slot fill:", j4["new_layer_id"], "px=", j4["extracted_pixels"])

    r5 = c.get(f"/api/v1/projects/{pid}/split-status")
    assert r5.status_code == 200 and r5.get_json()["ok"]
    r6 = c.post(f"/api/v1/projects/{pid}/split-cancel")
    assert r6.status_code == 200 and r6.get_json()["ok"]
    print("  [PASS] split-status & split-cancel OK!")
    print("ALL RUN-SPLIT E2E TESTS PASSED 100%!")
finally:
    shutil.rmtree(Path(r"e:\AI工作\ai拆图\outputs") / pid, ignore_errors=True)
    shutil.rmtree(Path(r"e:\AI工作\ai拆图\inputs") / pid, ignore_errors=True)
