# coding=utf-8
# pzw
# 20250210
# 将 HPO 提供的源文件（hp.obo）处理为 json
# http://purl.obolibrary.org/obo/hp.obo
#
# 用法：
#   python tools/hpo_obo2json.py            # 默认读取 tools/hp.obo → tools/hpo_terms.json
#   python tools/hpo_obo2json.py in.obo out.json

import json
import sys
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent


def split_once(line, sep):
    """按第一个分隔符切分，避免值中同名分隔符导致截断。"""
    key, _, value = line.partition(sep)
    return key.strip(), value.strip()


def parse_definition(raw):
    """从 def: "text" [refs] 中提取引号内的文本，支持转义引号。"""
    if not raw.startswith('"'):
        return raw
    chars = []
    escaped = False
    for ch in raw[1:]:
        if escaped:
            chars.append(ch)
            escaped = False
        elif ch == "\\":
            escaped = True
        elif ch == '"':
            break
        else:
            chars.append(ch)
    return "".join(chars).strip()


def obo_to_json(obo_file: Path, json_file: Path):
    hpo_terms = []
    current_term = None
    in_term = False

    with obo_file.open("r", encoding="utf-8") as fp:
        for raw_line in fp:
            line = raw_line.strip()

            if line.startswith("["):
                if current_term:
                    hpo_terms.append(current_term)
                    current_term = None
                in_term = line == "[Term]"
                if in_term:
                    current_term = {}
                continue

            if not in_term or current_term is None:
                continue

            if line == "":
                continue

            if line.startswith("id:"):
                current_term["id"] = split_once(line, ":")[1]
            elif line.startswith("name:"):
                current_term["name"] = split_once(line, ":")[1]
            elif line.startswith("def:"):
                current_term["definition"] = parse_definition(split_once(line, ":")[1])
            elif line.startswith("is_a:"):
                current_term.setdefault("is_a", []).append(split_once(line, ":")[1].split(" ")[0])

    if current_term:
        hpo_terms.append(current_term)

    tmp_file = json_file.with_suffix(".json.tmp")
    with tmp_file.open("w", encoding="utf-8") as fp:
        json.dump(hpo_terms, fp, ensure_ascii=False, indent=4)
    tmp_file.replace(json_file)

    print(f"共解析 {len(hpo_terms)} 个 Term，已写入 {json_file}")


if __name__ == "__main__":
    obo = Path(sys.argv[1]) if len(sys.argv) > 1 else TOOLS_DIR / "hp.obo"
    target = Path(sys.argv[2]) if len(sys.argv) > 2 else TOOLS_DIR / "hpo_terms.json"
    obo_to_json(obo, target)
