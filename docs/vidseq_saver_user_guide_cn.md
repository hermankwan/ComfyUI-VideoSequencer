# VideoSeq Saver — 使用指南

![VideoSeq Saver](../assets/vidseq_saver_ui.png)

## 做什么

每段在 ComfyUI `output` 下存一个片段，
文件夹与文件名用模板。可把全部段合并成一条完整视频。
视频/帧/音频透传，每次运行输出文本 `REPORT`。

## 输入与输出

| 接口 | 意思 |
|---|---|
| `video`（入） | VIDEO 对象（如 MiniMax H3），抽帧/音频保存 |
| `images`（入） | 解码帧 batch（如 Wan VAEDecode），存成一个片段 |
| `audio`（入，可选） | 音轨。显式接的 `audio` 优先于视频自带 |
| `directory`（入） | 来源文件夹，通常接 Loader `DIRECTORY` |
| `index`（入） | 当前步，通常接 Queuer `INDEX`。供 `%index` |
| `VIDEO` / `IMAGES` / `AUDIO`（出） | 透传 |
| `REPORT`（出） | Image/Status/History 全部项目的文本汇总 |

## 参数

| 参数 | 默认 | 意思 |
|---|---|---|
| `directory` | 空 | 输出根为 ComfyUI `output`；见 `prefix` |
| `index` | 0 | 当前步 |
| `counter` | 1 | 只是起始种子，程序绝不改写。`0` 禁用 |
| `prefix` | `videos/%date/%source_folder` | `output` 下的子文件夹模板 |
| `suffix` | `_generated` | 文件名后缀 |
| `filename_template` | `%filename%suffix` | 文件名模板；不建子文件夹 |
| `embed_text` | 空 | 写入片段 `description` 元数据标签的文字 |
| `overwrite_mode` | `unique` | `unique` 加 `_1`、`_2`…；`overwrite` 替换；`skip` 不写但该段计完成 |
| `audio_mode` | `auto` | `auto` 有音频就混入；`off` 存无声片段 |
| `merge_segments` | 关 | 最后一段时把 1..total 合并成完整视频 |
| `crf` | 18 | 质量 0–51，越小越好越大。prores 忽略 |
| `fps` | 0 | 0 用 VIDEO 帧率，否则 24 |
| `format` | `mp4` | `mp4` / `webm` / `mov` |
| `codec` | `auto` | 见下表 |
| `save_workflow` | 关 | prompt+workflow JSON 存入 `comment` 标签 |

参数顺序以 `save_workflow` 结尾。

## 格式与编码

| `format` | `codec` auto | 允许的编码 |
|---|---|---|
| `mp4` | h264 | h264 / h265 / av1 |
| `webm` | vp9 | vp9 / av1 |
| `mov` | prores | prores / h264 / h265 |

其他组合报错。元数据可用 ffprobe 读
（webm 显示 DESCRIPTION / COMMENT）。

## 模板变量

可用在 `prefix`、`filename_template`、`embed_text`：

| 变量 | 展开为 |
|---|---|
| `%filename` | 来源文件名，或提示词 `name` |
| `%suffix` | `suffix` 的值 |
| `%index` | 当前步 |
| `%counter` / `%counter<N>` | 计数，可补零到 N 位 |
| `%date` / `%time` | 今天 / 现在。`%date` 恒为今天 |
| `%source_folder` | 来源文件夹末级名；单独选文件时为空 |
| `%copyright` / `%year` / `%user` | © 符号 / 年份 / 操作系统显示名 |
| `%prompt_name` / `%prompt` | 提示词名 / 提示词文本 |

- 展开后的 `prefix` 绝不逃出 `output`。
- 非法文件名字符换成 `_`。
- 浅色 `Example:` 一行显示下一个确切路径；
  悬停看完整路径。
- `embed_text` 节点内只显一行；多行在 expand
  编辑器改（顶部有变量插入按钮）。

## 合并片段

`merge_segments` 开时，最后一段把 1..total 合并为
片段旁的 `<source_folder>_complete.<format>`。

- 各段片段保留。同 codec/crf/音频/元数据。
- 各段归一化到第一段的尺寸/fps，音频 48 kHz 立体声。
- `chained` / `next`：去掉重复的边界帧。
  `none` / `slot`：每帧保留。
- `audio_mode` 为 `auto` 且每段都有音轨时保留音频。
- 每段须有自己的文件（`filename_template` 含
  `%index`、`%counter` 或 `%prompt_name`），同尺寸/fps/格式。
- 失败在 `REPORT` 报 `Merge failed: ...`；该段照常存。
  重跑缺失段，再重跑最后一段。
- `overwrite_mode` 对完整文件同样生效。

## 面板与历史

| 标签 | 显示 |
|---|---|
| Image | 选中记录的名称、类型、位置、分辨率、大小、时间 |
| Status | saved / skipped / completed 计数与下个 counter（右键选字段） |
| History | 每个存/跳过的片段，最新在前，全局序号。点击打开，右键开文件夹 |

`REPORT` 恒列全部项目，不受 Status 字段选择影响。

## 注意事项

- 连上 Queuer 即成员：计数、历史、参数随断点续跑。
  `chained` 模式下还保存下一段的起始尾帧。
- 不连是通用 Saver；历史只在内存。
- Queuer Reset 绝不删已存片段。
- `audio_mode` 只影响存出的文件，不影响 `AUDIO` 透传。
