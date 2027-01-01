# VideoSeq Loader — 使用指南

![VideoSeq Loader](../assets/vidseq_loader_ui.png)

## 做什么

载入一批任务要用的材料：

- 首帧（或尾帧）图片，或
- 参考视频，以及
- 提示词序列（任何模式下都可用）。

一个 Loader 一个角色：一个供首帧、第二个供尾帧、
第三个切 `ref_video` 模式供参考视频。

## 输出接口

| 输出 | 意思 |
|---|---|
| `IMAGE` | 图片 batch（`output_method` = `image`） |
| `SEQUENCE` | 有序文件清单（`output_method` = `sequence`） |
| `REF_VIDEO` | 有序参考视频清单（`output_method` = `ref_video`） |
| `DIRECTORY` | 当前项的来源文件夹 |
| `PROMPTS` | 提示词序列，接 Queuer `prompts` |
| `TOTAL` | 项数（图片数；`ref_video` 模式为视频数） |

`IMAGE` / `SEQUENCE` / `REF_VIDEO` 三者互斥。
未激活的输出变灰、拒绝新连线。已有连线不会被自动断开，
但连着未激活输出运行会明确报错。`PROMPTS` 永久激活。

## 参数

| 参数 | 默认 | 意思 |
|---|---|---|
| `output_method` | `image` | `image` = batch；`sequence` = 文件清单；`ref_video` = 参考视频 |
| `directory` | 空 | 图片文件夹；`ref_video` 模式为参考视频文件夹 |
| `include_subfolders` | 关 | 连子文件夹一起载入 |
| `file_types` | `all` | 图片模式只显图片格式；`ref_video` 只显视频格式 |
| `sort_order` | `natural` | 序列排序方式 |

- `ref_video` 模式：`file_types` 只显视频格式
  （`video` = mp4/mov/webm/mkv/avi/m4v，或单选一种）。
- `image` / `sequence` 模式：只显图片格式
  （`all` / png / jpg / webp / bmp / gif / tiff）。
- 切换模式会自动调整该值；同族选择会保留。
- `ref_video` 模式拖放框接受视频文件，
  并显示第一个视频的首帧缩略图（ffmpeg）。

## 提示词序列

提示词有自己的文件夹，在提示词编辑器里选。
与图片/视频文件夹完全分开。

### 格式

一个文件夹、JSON 文件、严格 `{name, prompt}` 条目：

```json
{
  "version": 1,
  "prompts": [
    { "name": "seg01", "prompt": "Slow push-in, 5 seconds." },
    { "name": "seg02", "prompt": "Continue, gentle arc, 5 seconds." }
  ]
}
```

| 规则 | 说明 |
|---|---|
| 一文件多条 | 一个 `prompts.json` 装多条 |
| 多文件各一条 | 也可以，合并成一条序列 |
| 合并顺序 | `prompts.json` 在前，其余按 natural sort |
| 不同项目 | 各放一个子文件夹 |
| 多行提示词 | 支持 |
| 格式错误 | 拒绝并报错，指出文件与条目 |
| `name` | 决定存出片段名（Saver 的 `%prompt_name`） |

在编辑器选文件只是选当前编辑的文件。
序列仍是该文件夹顶层全部 JSON 合并。

### 编辑器

- 节点内表格 + expand 窗口（带目录树）。
- 打开文件夹、新建文件、导入外部提示词
  （粘贴，或选 `.txt` / `.csv` / `.json` 文件）。
- 增删条目、保存；外部改过后 Reload 重读。
- 拆分：多条文件拆成每条一个 `<name>.json`；
  合并：全部文件并回 `prompts.json`
  （只在 expand 工具条；Save 时删原文件）。
- 运行中编辑器高亮当前提示词。

### 清除提示词（两段式）

| 操作 | 结果 |
|---|---|
| 第一次 Clear | 提示词暂存 pending。提示词 Reload 或 Queuer 🚩 可载回，未存盘重开也可 |
| pending 时再 Clear | 永久清除。断点续跑随即报错阻断，直到重新载入提示词或 Reset 断点 |

绝不以空提示词续跑。Clear 不删 JSON 文件。
已载入时 Reload 是重读磁盘文件。

### 负面提示词

序列只装正向提示词，没有单独的负面提示词输出。
全程共用一条负面提示词时，用原生或第三方文本编码节点
直接接模型的 negative 输入；需要负面序列时，
用第二个 Loader 的 `PROMPTS` 装它。

## 常用接法

| 目的 | 接线 |
|---|---|
| 首帧 | `IMAGE` 或 `SEQUENCE` → Queuer `first_frame` |
| 尾帧 | 第二个 Loader → Queuer `last_frame`（Queuer `slot` 模式） |
| 参考视频 | `output_method` = `ref_video`，`REF_VIDEO` → Queuer `ref_video` |
| 提示词 | `PROMPTS` → Queuer `prompts` |

## 注意事项

- 连上 Queuer 即成员：清单与提示词冻结进断点，随续跑恢复。
- 不连 Queuer 就是通用 Loader，任何工作流可用。
- 根目录无图、子文件夹有图时，警告区会给出
  **Include subfolders & reload** 按钮。
