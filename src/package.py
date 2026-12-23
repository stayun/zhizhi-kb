#!/usr/bin/env python3
"""把构建输出目录打成可直接分发的 zip（内部路径全 ASCII，顶层目录默认取 --src 的目录名）。"""
import argparse
import sys
import zipfile
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SRC = ROOT / "dist" / "zhizhi-kb-intranet"
DEFAULT_OUT = ROOT / "dist" / f"zhizhi-kb-intranet-{date.today():%Y%m%d}.zip"


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="执法指引知识库打包脚本")
    parser.add_argument("--src", default=str(DEFAULT_SRC), help="构建输出目录，默认 dist/zhizhi-kb-intranet/")
    parser.add_argument(
        "--out",
        default=str(DEFAULT_OUT),
        help="输出 zip 路径，默认 dist/zhizhi-kb-intranet-YYYYMMDD.zip",
    )
    parser.add_argument(
        "--top", default=None, help="zip 内顶层目录名，默认取 --src 的目录名（如 zhizhi-kb-intranet）"
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None):
    args = parse_args(argv)
    src = Path(args.src)
    out = Path(args.out)
    top = Path(args.top) if args.top else Path(src.resolve().name)
    files = sorted(p for p in src.rglob("*") if p.is_file())
    if not files:
        sys.exit(f"dist 目录为空：{src}")
    out.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for p in files:
            rel = p.relative_to(src)
            target = top / rel
            if not all(ord(c) < 128 for c in str(target)):
                sys.exit(f"分发包内文件名必须为 ASCII：{target}")
            z.write(p, target)
    print(f"{out}  {out.stat().st_size/1024/1024:.2f} MB  {len(files)} files")
    for p in files:
        print(f"  {p.relative_to(src)}  {p.stat().st_size/1024/1024:.2f} MB")


if __name__ == "__main__":
    main()
