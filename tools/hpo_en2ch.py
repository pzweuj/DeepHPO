# coding=utf-8
# pzw
# 20250210
# 使用 LLM 对 HPO 术语进行中英翻译，增量写入
#
# 用法（推荐把密钥放在环境变量里，避免进入 shell 历史 / 进程列表）：
#   LLM_API_KEY=sk-xxx python tools/hpo_en2ch.py
# 也兼容旧用法：python tools/hpo_en2ch.py sk-xxx
#
# 可覆盖的配置：
#   LLM_API_URL  LLM_API_KEY  LLM_MODEL

import ast
import json
import os
import sys
import time
from pathlib import Path

import requests

TOOLS_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = TOOLS_DIR.parent

API_URL = os.environ.get("LLM_API_URL", "https://token-plan-cn.xiaomimimo.com/v1/chat/completions")
MODEL = os.environ.get("LLM_MODEL", "mimo-v2.5")
REQUEST_TIMEOUT = float(os.environ.get("LLM_TIMEOUT", "60"))
MAX_RETRIES = int(os.environ.get("LLM_MAX_RETRIES", "4"))

SYSTEM_PROMPT = (
    "你是一名医疗行业翻译专家，请对我提供的内容严格使用专业医学术语进行翻译，"
    "直接输出结果即可，不要输出其他内容。"
)

_session = requests.Session()


def translate(message, api_key):
    """调用 LLM 翻译单条文本，失败时指数退避重试。"""
    payload = {
        "model": MODEL,
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": message},
        ],
        "stream": False,
        "max_tokens": 1024,
        "temperature": 0.3,
        "top_p": 0.5,
        "frequency_penalty": 0.2,
        "presence_penalty": 0.1,
        "response_format": {"type": "text"},
    }
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }

    delay = 3.0
    last_error = None

    for attempt in range(1, MAX_RETRIES + 1):
        try:
            response = _session.post(
                API_URL, json=payload, headers=headers, timeout=REQUEST_TIMEOUT
            )
            if response.status_code == 429 or 500 <= response.status_code < 600:
                retry_after = response.headers.get("Retry-After")
                wait = float(retry_after) if retry_after and retry_after.isdigit() else delay
                print(f"[WARN] HTTP {response.status_code}，{wait:.0f}s 后重试 ({attempt}/{MAX_RETRIES})")
                time.sleep(wait)
                delay *= 2
                last_error = f"HTTP {response.status_code}"
                continue

            response.raise_for_status()
            content = response.json()["choices"][0]["message"]["content"]
            return content.strip()
        except (requests.RequestException, KeyError, ValueError) as err:
            last_error = err
            print(f"[WARN] 请求失败: {err}，{delay:.0f}s 后重试 ({attempt}/{MAX_RETRIES})")
            time.sleep(delay)
            delay *= 2

    raise SystemExit(f"翻译失败，已重试 {MAX_RETRIES} 次: {last_error}")


def read_lines(path):
    if not path.exists():
        return []
    return [line.rstrip("\n") for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def run(api_key):
    if not api_key:
        raise SystemExit("缺少 API Key：请设置环境变量 LLM_API_KEY 或作为第一个参数传入")

    done_path = TOOLS_DIR / "done_list.txt"
    terms_path = TOOLS_DIR / "hpo_terms.json"
    output_path = TOOLS_DIR / "hpo_terms_cn.txt"

    if not terms_path.exists():
        raise SystemExit(f"未找到 {terms_path}，请先运行 hpo_obo2json.py")

    done_list = set(read_lines(done_path))

    with terms_path.open("r", encoding="utf-8") as fp:
        data = json.load(fp)

    # 追加模式，逐条 flush，中断后可从 done_list 续跑
    with output_path.open("a", encoding="utf-8") as out, done_path.open("a", encoding="utf-8") as done:
        for term in data:
            term_id = term.get("id", "-")
            if term_id in done_list:
                continue

            print("[Process]", term_id)
            name = term.get("name", "-")
            definition = term.get("definition", "-")

            name_cn = "-"
            definition_cn = "-"
            if name != "-":
                name_cn = "所有表型" if name == "All" else translate(name, api_key)
            if definition != "-":
                definition_cn = translate(definition, api_key)
            time.sleep(3)

            term["name"] = name
            term["definition"] = definition
            term["name_cn"] = name_cn.replace("\n", " ").strip()
            term["definition_cn"] = definition_cn.replace("\n", " ").strip()

            out.write(str(term) + "\n")
            out.flush()
            done.write(term_id + "\n")
            done.flush()
            done_list.add(term_id)


def tran2json():
    """把逐行写入的 txt 转换为 json（原子写入）。"""
    txt_path = TOOLS_DIR / "hpo_terms_cn.txt"
    json_path = TOOLS_DIR / "hpo_terms_cn_new.json"

    output = {}
    with txt_path.open("r", encoding="utf-8") as fp:
        for line in fp:
            line = line.strip()
            if not line:
                continue
            try:
                record = ast.literal_eval(line)
            except (ValueError, SyntaxError):
                print(f"[WARN] 跳过无法解析的行: {line[:80]}")
                continue
            term_id = record.get("id", "-")
            if term_id == "-":
                continue
            output.setdefault(term_id, record)

    tmp_path = json_path.with_suffix(".json.tmp")
    with tmp_path.open("w", encoding="utf-8") as fp:
        json.dump(output, fp, ensure_ascii=False, indent=4)
    tmp_path.replace(json_path)
    print(f"共 {len(output)} 条，已写入 {json_path}")


if __name__ == "__main__":
    key = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("LLM_API_KEY", "")
    run(key)
    tran2json()
