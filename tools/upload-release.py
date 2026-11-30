#!/usr/bin/env python3
"""把安装包上传到 GitHub Releases（单文件可到 2 GB，不受仓库 100 MB 限制）。

用法：
    python tools/upload-release.py --version 0.28.0 --file release/灵析管理-Setup-0.28.0.exe
    python tools/upload-release.py --version 0.28.0 --file release/a.exe --file release/b.exe --notes release-notes.md

令牌来源（按顺序）：
    1. 环境变量 GH_TOKEN / GITHUB_TOKEN
    2. 工作区根目录的 .gh-token 文件（该文件不在仓库里，勿提交）

令牌权限：classic PAT 勾 `repo`；fine-grained 勾 Contents: Read and write。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://api.github.com"
UPLOAD = "https://uploads.github.com"
DEFAULT_REPO = "Qiuzhidabaobao/lingxi"


def find_token() -> str:
    for env in ("GH_TOKEN", "GITHUB_TOKEN"):
        tok = os.environ.get(env, "").strip()
        if tok:
            return tok
    here = os.path.dirname(os.path.abspath(__file__))
    # 从脚本目录逐层向上找 .gh-token（脚本在 <仓库>/tools/，令牌放在仓库上一级也可）
    current = here
    for _ in range(4):
        candidate = os.path.join(current, ".gh-token")
        if os.path.isfile(candidate):
            with open(candidate, "r", encoding="utf-8") as f:
                tok = f.read().strip()
            if tok:
                return tok
        parent = os.path.dirname(current)
        if parent == current:
            break
        current = parent
    sys.exit("找不到令牌：请设置环境变量 GH_TOKEN，或把令牌写进仓库根目录/上一级目录的 .gh-token")


def call(method: str, url: str, token: str, payload=None, body: bytes | None = None,
         content_type: str | None = None) -> tuple[int, dict | list | None]:
    data = body if body is not None else (
        json.dumps(payload).encode("utf-8") if payload is not None else None
    )
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Authorization", f"Bearer {token}")
    req.add_header("Accept", "application/vnd.github+json")
    req.add_header("X-GitHub-Api-Version", "2022-11-28")
    req.add_header("User-Agent", "lingxi-release-uploader")
    if data is not None:
        req.add_header("Content-Type", content_type or "application/json")
    try:
        with urllib.request.urlopen(req, timeout=600) as resp:
            raw = resp.read()
            return resp.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as exc:
        raw = exc.read()
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = raw.decode("utf-8", "replace")[:500]
        return exc.code, parsed


def ensure_release(repo: str, tag: str, name: str, notes: str, token: str) -> dict:
    status, data = call("GET", f"{API}/repos/{repo}/releases/tags/{tag}", token)
    if status == 200:
        print(f"复用已存在的 Release：{tag}（id={data['id']}）")
        return data
    if status != 404:
        sys.exit(f"查询 Release 失败：HTTP {status} {data}")

    status, data = call("POST", f"{API}/repos/{repo}/releases", token, {
        "tag_name": tag,
        "name": name,
        "body": notes,
        "draft": False,
        "prerelease": False,
    })
    if status not in (200, 201):
        sys.exit(f"创建 Release 失败：HTTP {status} {data}")
    print(f"已创建 Release：{name}（id={data['id']}）")
    return data


def remote_assets(repo: str, release_id: int, token: str) -> dict[str, dict]:
    status, data = call("GET", f"{API}/repos/{repo}/releases/{release_id}/assets", token)
    if status != 200:
        sys.exit(f"读取附件列表失败：HTTP {status} {data}")
    return {a["name"]: a for a in data}


def asset_name_for(path: str, override: str | None = None) -> str:
    """附件名。

    GitHub 的上传接口会把 `name` 参数里的非 ASCII 字符静默丢掉
    （实测「灵析管理-测试B.txt」存成「-.B.txt」），所以非 ASCII 文件名
    统一转成 ASCII 名称，中文保留在 Release 标题与说明里。
    """
    if override:
        return override
    base = os.path.basename(path)
    if base.isascii():
        return base
    stem, ext = os.path.splitext(base)
    match = re.search(r"\d+\.\d+\.\d+", stem)
    version = f"-{match.group(0)}" if match else ""
    return f"Lingxi-Manager-Setup{version}{ext}"


def upload(repo: str, release_id: int, path: str, token: str, existing: dict[str, dict],
           name: str | None = None) -> None:
    name = asset_name_for(path, name)
    size = os.path.getsize(path)
    if name in existing:
        if existing[name]["size"] == size:
            print(f"跳过（已存在且大小一致）：{name}")
            return
        print(f"同名附件大小不同，先删除旧附件：{name}")
        status, _ = call("DELETE", f"{API}/repos/{repo}/releases/assets/{existing[name]['id']}", token)
        if status not in (204, 200):
            sys.exit(f"删除旧附件失败：HTTP {status}")

    print(f"上传 {name}（{size / 1048576:.1f} MiB）…")
    with open(path, "rb") as f:
        body = f.read()
    url = f"{UPLOAD}/repos/{repo}/releases/{release_id}/assets?name={urllib.parse.quote(name)}"
    started = time.time()
    status, data = call("POST", url, token, body=body, content_type="application/octet-stream")
    if status not in (200, 201):
        sys.exit(f"上传失败：HTTP {status} {data}")
    print(f"完成：{data['name']}  {data['size'] / 1048576:.1f} MiB  "
          f"{time.time() - started:.1f}s  {data['browser_download_url']}")


def main() -> None:
    parser = argparse.ArgumentParser(description="上传安装包到 GitHub Releases")
    parser.add_argument("--version", required=True, help="版本号，如 0.27.0（标签自动加 v）")
    parser.add_argument("--file", action="append", required=True, help="要上传的安装包路径，可重复")
    parser.add_argument("--notes", help="发布说明文件（Markdown），作为 Release 正文")
    parser.add_argument("--repo", default=DEFAULT_REPO, help=f"owner/repo，默认 {DEFAULT_REPO}")
    parser.add_argument("--tag", help="自定义标签，默认 v<version>")
    parser.add_argument("--asset-name", help="单个附件时指定附件名（需为 ASCII）")
    args = parser.parse_args()
    if args.asset_name and len(args.file) > 1:
        sys.exit("--asset-name 只能配合单个 --file 使用")

    token = find_token()
    tag = args.tag or f"v{args.version}"
    notes = ""
    if args.notes:
        with open(args.notes, "r", encoding="utf-8") as f:
            notes = f.read()
    notes = notes or f"灵析管理 {args.version}"

    for path in args.file:
        if not os.path.isfile(path):
            sys.exit(f"文件不存在：{path}")
        if os.path.getsize(path) >= 100 * 1024 * 1024:
            print(f"提示：{os.path.basename(path)} 超过 100 MB，仓库放不下，走 Release 附件正确。")

    release = ensure_release(args.repo, tag, f"灵析管理 {args.version}", notes, token)
    existing = remote_assets(args.repo, release["id"], token)
    for path in args.file:
        upload(args.repo, release["id"], path, token, existing, args.asset_name)
    print(f"全部完成：https://github.com/{args.repo}/releases/tag/{tag}")


if __name__ == "__main__":
    main()
