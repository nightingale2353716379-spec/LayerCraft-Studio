"""LayerCraft Studio 纯新手零 AI 聊天全流程端到端自动化回归测试。"""
import io
import re
import shutil
import sys
from pathlib import Path
from PIL import Image

ROOT = Path(r"e:\AI工作\ai拆图\qc_workbench")
sys.path.insert(0, str(ROOT))

# 1. DOM ID 完整性检查
html = (ROOT / "templates" / "index.html").read_text(encoding="utf-8")
js = (ROOT / "static" / "js" / "app.js").read_text(encoding="utf-8")
html_ids = set(re.findall(r'id="([^"]+)"', html))
js_ids = set(re.findall(r"\$\('([^']+)'\)", js))
missing = js_ids - html_ids
print(f"DOM ID check: HTML={len(html_ids)}, JS={len(js_ids)}, Missing={missing}")
assert not missing, f"Missing DOM IDs: {missing}"

# 2. 全链路 API 新手模拟测试
import server as srv

client = srv.app.test_client()

buf = io.BytesIO()
Image.new("RGB", (400, 300), (200, 180, 220)).save(buf, format="PNG")
buf.seek(0)
r1 = client.post(
    "/api/v1/projects",
    data={"title": "新手测试工程", "project_id": "_tmp_novice_e2e", "image": (buf, "orig.png")},
    content_type="multipart/form-data",
)
assert r1.status_code == 201, r1.get_json()
pid = r1.get_json()["project_id"]

try:
    # 2a. 获取 3 套模板并一键套用 16 层人物精拆模板
    rt = client.get("/api/v1/presets/templates")
    assert rt.status_code == 200 and len(rt.get_json()["templates"]) == 3
    rp = client.post(f"/api/v1/projects/{pid}/plan-layers", json={"mode": "preset", "template_id": "anime_character_16"})
    assert rp.status_code == 200 and rp.get_json()["added_count"] == 16, rp.get_json()

    # 2b. 新建自定义待拆图层 -> 编辑契约 -> 上传 PNG -> 二次上传验证快照备份 -> 导出契约提示词 -> 删除
    rc = client.post(
        f"/api/v1/projects/{pid}/layers",
        json={"folder_id": "F_FG", "name": "L99_测试特效", "whitelist": "高光", "blacklist": "人物"},
    )
    assert rc.status_code == 201, rc.get_json()
    lid = rc.get_json()["layer"]["id"]

    re_edit = client.patch(
        f"/api/v1/projects/{pid}/layers/{lid}",
        json={"name": "L99_改名特效", "whitelist": "仅星光"},
    )
    assert re_edit.status_code == 200 and re_edit.get_json()["layer"]["name"] == "L99_改名特效"

    for col in [(255, 80, 120, 220), (80, 220, 160, 220)]:
        pbuf = io.BytesIO()
        Image.new("RGBA", (200, 150), col).save(pbuf, format="PNG")
        pbuf.seek(0)
        ru = client.post(
            f"/api/v1/projects/{pid}/layers/{lid}/upload",
            data={"file": (pbuf, "fx.png")},
            content_type="multipart/form-data",
        )
        assert ru.status_code == 200, ru.get_json()

    rv = client.get(f"/api/project/{pid}/layer/{lid}/versions")
    assert rv.status_code == 200 and len(rv.get_json()["versions"]) >= 1, rv.get_json()

    rprompt = client.get(f"/api/v1/projects/{pid}/export-prompt")
    assert rprompt.status_code == 200 and "L99_改名特效" in rprompt.get_json()["prompt"]

    rd = client.delete(f"/api/v1/projects/{pid}/layers/{lid}")
    assert rd.status_code == 200

    # 2c. 确认 L00 不可删除
    rd0 = client.delete(f"/api/v1/projects/{pid}/layers/L00")
    assert rd0.status_code == 400

    # 2d. 确认三原色工程已在线可访问
    rsy = client.get("/api/project/bocchi_sanyuanse")
    assert rsy.status_code == 200
    print("ALL NOVICE E2E WORKFLOW TESTS PASSED 100%!")
finally:
    shutil.rmtree(srv.OUTPUTS_DIR / pid, ignore_errors=True)
