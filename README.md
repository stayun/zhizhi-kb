# 文本搜索知识库（zhizhi-kb）

纯静态、离线可用的文本检索与阅读页面：Python 构建脚本把 Markdown 语料编译成浏览器端索引，可直接全文搜索；外网版附带可选的「AI 搜索回答」（用户自带 OpenAI 兼容 API）。

> **本仓库只包含程序代码，不包含任何语料数据文件。**  
> 构建页面所需的 `docs/`、`demo/md/`、构建生成的 `dist/` 均未收录；请自备 Markdown 语料后按下方命令构建。

## 两个版本

| 版本 | 模板 | 特点 |
| --- | --- | --- |
| 外网版 | `src/template-online/` | 离线检索 + 多格式导入 + 语义补充 + **AI 搜索回答（OpenAI 兼容 API，Key 由用户自填在浏览器）**，无内网入口 |
| 内网版 | `src/template-intranet/` | 离线检索 + 多格式导入 + 语义补充 + 本地 AI 总结 + 「去创空间问答」入口（可配置隐藏） |

两个版本共用同一份 `src/build.py` 与语料目录，互不覆盖。页面不依赖后端服务器，可直接双击 `index.html` 打开；语义补充需要本地 http 静态服务。

## 功能概览

- 关键词全文检索（标题 + 正文、多词 AND、条号「第16条 / 第十六条」等价）、关键词高亮、命中摘要
- 筛选（状态 / 类别 / 年份）、结果排序（匹配程度 + 状态 + 位阶 + 日期）
- 「内容概述」：自动摘录命中句，点击跳转原文并定位
- 语义补充（本地 ONNX 模型 + 静态向量，可关闭）
- 数据管理页：查看分类 / 网页导入 / 管理员删除；支持 Markdown、TXT、PDF、Word、WPS、RTF、ODT、HTML、CSV、Excel、PowerPoint、OFD 与 ZIP 批量导入（浏览器本地转换，不上传）
- 外网版 AI 搜索回答：OpenAI 兼容接口，流式输出，`[1]` 引用可点击回到原文，API Key 仅保存在用户浏览器；未配置时纯离线零网络请求
- 内网版：本地 AI 总结（127.0.0.1:8782）、去创空间问答入口

详细使用说明见 `src/template-online/README.txt` 与 `src/template-intranet/README.txt`。

## 管理员密码

- 默认管理员初始密码：`admin`
- 密码以加盐 SHA-256 哈希保存在 `src/template-online/data/kb-manage.js` 与 `src/template-intranet/data/kb-manage.js` 的 `adminSalt` / `adminHash`（哈希输入为 `salt + ':' + 密码`），部署前可自行修改并替换哈希。
- 管理员校验仅为页面入口级防护，不是真正的权限系统。

## 构建

需要 Python 3（文本构建仅用标准库）；语义向量索引需要额外依赖：

```bash
python3.12 -m venv .venv
.venv/bin/pip install -r src/requirements-semantic.txt
```

1. 准备语料：Markdown 语料放到 `docs/`（格式见说明文档）；其他批量语料放到 `demo/md/`（可选）。
2. 构建外网版：

```bash
python3 src/build.py --template src/template-online --out dist/zhizhi-kb-online --reports-dir reports/online
```

3. 构建内网版（build.py 默认参数）：

```bash
python3 src/build.py
```

4. 打包分发（可选）：

```bash
python3 src/package.py --src dist/zhizhi-kb-online --out dist/zhizhi-kb-online-YYYYMMDD.zip
```

语义索引可由 `--no-semantic` 跳过；模型文件位于 `src/semantic/`，随仓库提供。

## 目录结构

```text
src/
  build.py            # 构建：解析 Markdown → 切条 → 生成 kb-meta/kb-data → 复制模板 → 语义索引
  package.py          # 打包分发 zip
  semantic_index.py   # 语义向量索引生成
  fetch_laws.py       # 公开文本抓取脚本（供自备语料参考）
  fetch_rules.py      # 规则文本抓取脚本
  ingest_mirror.py    # 镜像语料导入
  repeal_scan.py      # 废止预检
  semantic/           # ONNX 模型 / 分词表 / 词表
  llm/                # 内网版本地 AI 总结服务（可选）
  template-online/    # 外网版前端模板
  template-intranet/  # 内网版前端模板
  template/           # 早期基础模板
data/
  status-override.json # 人工覆盖效力状态（空示例）
```

## 外网版 AI 回答配置

外网版不内置任何 API Key，也不包含任何个人账号或额度配置。构建后的 `data/kb-config.js`（模板 `src/template-online/data/kb-config.js`）可配置服务商预设、默认服务商、自动回答开关、上下文篇数/字数上限等；用户在自己的浏览器「AI 设置」里填写 Base URL、模型名和 API Key，默认仅存于本机 `localStorage`（可选仅本次会话保存）。

## 第三方组件

- PDF.js（Apache-2.0，`src/template-*/vendor/pdfjs/`）
- fflate（MIT，`src/template-*/vendor/fflate.min.js`）
- ONNX Runtime Web（MIT，`src/template-intranet/vendor/ort/`）
- 语义模型与分词表见 `src/semantic/NOTICE.txt`
