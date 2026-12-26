# P2 本地提示词库 + 定妆资产

零依赖（Python 3 标准库 + SQLite）。数据在 `data/prompt_library.db`，
导入快照在 `data/library_snapshot.json`（案例库 Space 只读导出）。

## 常用命令

```bash
cd ~/workspace/projects/muse-canvas/p2

python3 prompt_library.py import-snapshot data/library_snapshot.json  # 幂等导入
python3 import_studio_library.py --dry-run                            # 先看工作台总库会导入多少
python3 import_studio_library.py                                      # 幂等导入工作台提示词总库
python3 import_awesome_muse_prompts.py --repo /path/to/awesome-muse-prompts --dry-run  # 补导仓库新增条目
python3 import_awesome_muse_prompts.py --repo /path/to/awesome-muse-prompts
python3 prompt_library.py stats                                       # 分口径计数
python3 prompt_library.py list --limit 20
python3 prompt_library.py search 摩天轮
python3 prompt_library.py search 自拍 --origin awesome_muse_v2
python3 prompt_library.py search --category 纪实写实 --ref none --max-seconds 10
python3 prompt_library.py show 7
python3 prompt_library.py instantiate 7                               # 纯提示词条目
python3 prompt_library.py instantiate <id> --ref-asset asset_xxx      # 需参考图条目
python3 prompt_library.py record-test 7 --score 4.5 --asset-id asset_xxx --method pure_prompt --note "..."

python3 prompt_library.py look-lock 谢母 asset_xxx --costume 深色旗袍 --hairstyle 盘发
python3 prompt_library.py look-show 谢母
python3 prompt_library.py look-history 谢母
python3 prompt_library.py look-link 谢母 7
python3 prompt_library.py look-list
```

## 规则

- 来源口径 `origin_type`：Space 快照为 `self_built` / `auto_collected` /
  `builtin_template`；工作台（infinite-canvas-studio）总库为
  `awesome_muse_v2` / `awesome_muse_prompts` / `muse_space`；`local` 留给本机新建。
- 工作台导入（`import_studio_library.py`，默认读
  `/workspace/infinite-canvas-studio/data/studio.sqlite` 的 `prompt_library`）：
  空提示词条目跳过并计数；`tags_json` 数组转空格分隔 tags；`requires_reference`
  为 1 记 `required` 否则 `none`；作者/来源仓库补进 note 与 source；
  与已有条目同标题同正文（content_hash）自动跳过，重复运行不产生重复条目。
- awesome-muse-prompts 仓库补导（`import_awesome_muse_prompts.py`，默认用本地克隆
  `/workspace/awesome-muse-prompts`，没有则从 GitHub raw 下载）：
  `README*.md` 与 `topics/*.md` 卡片的 `<pre>` 是正文来源，`data/prompts.json`
  提供标题/专题/模型/画幅/标签/原帖；`external_id` 为 gallery slug，
  库里已有同 slug 或同标题同正文的跳过，中文正文进 prompt，英文进 note。
- 参考图三态严格按来源：`none` 纯提示词（实例化拒绝加参考图）、
  `required` 必须绑定资产ID（缺失报错，不静默降级）、
  `optional` 来源标注为可选建议（不绑定按纯提示词，绑定则显式声明）。
- 导入按标题+正文内容哈希去重，重复导入不产生重复条目。
- 定妆锁定引用固定版本；再次 `look-lock` 是显式换版，旧版转 superseded 并留历史。
- 实例化输出对齐 P0 契约：model/prompt/seconds/ratio/size，
  溯源信息在 `x_prompt_library`，降级在 `x_warnings` 声明。

## 测试

```bash
python3 test_p2.py   # 临时库，不污染 data/
python3 test_import_studio_library.py   # 工作台导入：空提示词跳过 / 去重 / 幂等
python3 test_import_awesome_muse_prompts.py   # 仓库补导：markdown 正文 / slug 去重 / 幂等
```
