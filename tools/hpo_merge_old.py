# coding=utf-8
# pzw
# 20250530
# 合并新旧 json：新条目覆盖旧条目，并剥除 is_a 字段

import json
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = TOOLS_DIR.parent

NEW_FILE = TOOLS_DIR / "hpo_terms_cn_new.json"
OLD_FILE = PROJECT_ROOT / "public" / "hpo_terms_cn.json"
OUTPUT_FILE = TOOLS_DIR / "hpo_terms_cn_merge.json"


def main():
    new = json.loads(NEW_FILE.read_text(encoding="utf-8"))
    old = json.loads(OLD_FILE.read_text(encoding="utf-8"))

    for entry in new.values():
        entry.pop("is_a", None)

    merge = dict(old)
    merge.update(new)
    merge = dict(sorted(merge.items(), key=lambda item: item[0]))

    tmp_file = OUTPUT_FILE.with_suffix(".json.tmp")
    with tmp_file.open("w", encoding="utf-8") as fp:
        json.dump(merge, fp, ensure_ascii=False, indent=2)
    tmp_file.replace(OUTPUT_FILE)

    print(f"合并完成：旧 {len(old)} 条，新 {len(new)} 条，合计 {len(merge)} 条 → {OUTPUT_FILE}")


if __name__ == "__main__":
    main()
