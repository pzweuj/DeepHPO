# coding=utf-8
# pzw
# 20250530
# 将已完成的结果形成 Done List

import json
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = TOOLS_DIR.parent

SOURCE_FILE = PROJECT_ROOT / "public" / "hpo_terms_cn.json"
DONE_FILE = TOOLS_DIR / "done_list.txt"


def main():
    data = json.loads(SOURCE_FILE.read_text(encoding="utf-8"))

    tmp_file = DONE_FILE.with_suffix(".txt.tmp")
    with tmp_file.open("w", encoding="utf-8") as fp:
        for hpo_id in data.keys():
            fp.write(hpo_id + "\n")
    tmp_file.replace(DONE_FILE)

    print(f"已写出 {len(data)} 个已完成条目 → {DONE_FILE}")


if __name__ == "__main__":
    main()
