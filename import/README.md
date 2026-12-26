# 项目导入器

把短视频项目空间导出的 `project-export.json` 导入 muse-canvas 本地数据。

```bash
python import/import_project.py path/to/project-export.json
# 默认写入 <repo>/data/muse-py（与 start.bat 的 PY_DATA_DIR 一致）
python import/import_project.py project-export.json --data-dir D:\MuseCanvas\data\muse-py
```

映射：大纲→集（文件保留在 `data/muse-py/imported/<项目名>/`）、分镜→镜头队列
（已生成→completed 不重跑，待生成→ready）、人物卡→角色+定妆锁定版、
场景卡→features 场景卡、提示词包→文件保留、封面/资产/视频→media-manifest.json。

幂等：重复运行更新同一项目，不重复建镜头。
注意：导出不含视频/定妆图/定场图二进制，只保留 fileName/fileUrl 引用；
项目数据文件不要提交进公开仓库。

## 已有剧本 / 分镜表通用导入（import_script.py）

```bash
python import/import_script.py my-script.md --dry-run   # 先预览集/场/镜数
python import/import_script.py my-script.md --title 我的剧 --data-dir D:\MuseCanvas\data\muse-py
python import/import_script.py shots.csv                # 分镜表同样支持
```

支持 txt/md 剧本（第X集、第X场/【场景：】、动作段落成镜、角色：台词自动挂镜、
（8秒）标时长）与分镜表（md 表格/csv/tsv/JSON，集/场/画面/台词/时长/人物/
提示词/状态列，中英文列名均可）。导入成集→场→镜头队列，四道门待批准；
已生成→completed 不重跑；同一文件重复导入幂等。样例见 sample-script.md、
sample-storyboard.csv。
