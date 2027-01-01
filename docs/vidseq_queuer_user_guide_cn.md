# VideoSeq Queuer — 使用指南

![VideoSeq Queuer](../assets/vidseq_queuer_ui.png)

## 做什么

整批的驱动。每一步给模型一段：首帧、可选尾帧、
可选参考视频、一条提示词。短的槽位按最长的 **wrap** 循环。

**Queue all**、**Hold**、断点保存/载入（💾 / 🚩）、
**Reset** 都在这里。

## 输入接口

| 输入 | 接什么 |
|---|---|
| `first_frame` | Loader `IMAGE` / `SEQUENCE`，或任意 IMAGE batch（自动判定） |
| `last_frame` | 第二个 Loader，同上。`slot` 模式用 |
| `ref_video` | Loader `REF_VIDEO`，或单个视频路径字符串 |
| `prompts` | Loader `PROMPTS` |
| `total` | 可选，段数上限 |

## 输出接口

| 输出 | 意思 |
|---|---|
| `FIRST_FRAME` | 本段首帧 |
| `LAST_FRAME` | 本段尾帧，或 `None` |
| `REF_VIDEO` | 当前参考视频的绝对路径字符串 |
| `PROMPT` | 本段提示词文本 |
| `INDEX` | 当前步（接 Saver `index`） |
| `MAX_TOTAL` | 总段数（接 Timer `total_counts`） |

`REF_VIDEO` 接视频载入节点的路径输入（如 VHS LoadVideo），
或模型的参考视频路径输入（如 MiniMax H3）。

## 参数

| 参数 | 默认 | 意思 |
|---|---|---|
| `index` | 0 | 当前步。由 Queue all 管理，运行中勿改 |
| `delay_sec` | 0 | 段与段之间的冷却暂停 |
| `last_frame_mode` | `none` | 见下表 |
| `model_preset` | `generic` | 见下表 |
| `uniform_max_side` | 关 | 按长边上限等比缩放帧 |
| `target_max_side` | 1024 | 缩放开启时的长边上限（如 1280、832） |
| `proportional_only` | 开 | 开：保持宽高比。关：居中裁成正方形 |

## 尾帧模式

| 模式 | 尾帧来源 | 总段数 |
|---|---|---|
| `none` | 无。`LAST_FRAME` 为 `None`，不要接线 | max(首帧数, 提示词数) |
| `next` | `first_frame` 序列的下一张（wrap） | max(提示词数, 关键帧数 − 1)；多出的提示词循环配对 |
| `chained` | 上一段的尾帧，由 Saver 保存回填 | 提示词数（或连线 `total` 驱动） |
| `slot` | `last_frame` 输入（wrap） | max(首帧, 尾帧, 提示词) |

- 参考视频计入总数并 wrap，任何模式都一样。
- 连线 `total` 给段数封顶，任何模式都一样。
- `none` / `chained` 下接了 `LAST_FRAME` 会警告并阻断
  Queue all（下方 `minimax` 回锚除外）。
  载了 `last_frame` 输入也会警告未使用。
- `chained` 只用首帧第 1 张。首帧序列有多张会警告阻断，
  不会静默丢弃多余图片。
- `slot` 必须接 `last_frame` 输入。

## 模型预设

| 预设 | 适用 | chained 行为 |
|---|---|---|
| `generic`（默认） | Wan、LTX、FramePack、Hunyuan、CogVideoX 及其他所有模型 | 不回锚。`LAST_FRAME` 不要接线 |
| `minimax` | MiniMax H3 | 每 3 段以原始首帧作 `LAST_FRAME` 回锚 |

用 `minimax` 时：

- `LAST_FRAME` **直连**模型尾帧输入。
- 非回锚段为 `None`，只有模型可选尾帧口能接受。
- 中间绝不放 Scale Image to Total Pixels 或任何 IMAGE 节点，
  遇 `None` 必报错。也不需要 Scale：`LAST_FRAME`
  已与 `FIRST_FRAME` 画布同尺寸。
- 六段时回锚第 3、6 段。

`next` / `slot` 模式同样直连。
尾帧是必须有图的 guide 节点（如 LTX guides）接不了 `None`：
保持 `generic`，用 `next` / `slot` 做明确首尾帧。

## 尺寸（防变形）

| 设置 | 结果 |
|---|---|
| `uniform_max_side` 关 | 原生尺寸直通。来源已是模型尺寸时用 |
| 开 + `proportional_only` 开（推荐） | 长边封顶、保持宽高比、不放大、对齐 16 的倍数。`LAST_FRAME` cover 裁到 `FIRST_FRAME` 画布，绝不拉伸 |
| 开 + `proportional_only` 关 | 居中裁成正方形。只在要方形片段时用 |

`FIRST_FRAME` 尺寸就是画布：模型宽高要与之对应。
模型有宽高输入时，`FIRST_FRAME` 先过原生
**Scale Image to Total Pixels**（`resolution_steps` 32），
再用 **Get Image Size** 接模型宽高。
来源小于上限就保持小；模型有最小尺寸要求时在上游放大。

## 跑一批

| 控件 | 作用 |
|---|---|
| **Queue all** | 逐段跑到结束 |
| 中断 | 停止。已完成的段保留 |
| 💾 存断点 | 冻结进度、清单、提示词、成员参数 |
| 🚩 载断点 | 恢复后 Queue all 从下一段续跑 |
| **Hold** | 重跑当前段不推进（调参用） |
| **Reset** | 清断点与成员状态。绝不删已存片段 |

断点续跑经得起刷新、重开、崩溃。
连上的 Loader / Viewer / Saver / Timer 是成员，
状态随断点；不连的是通用节点，不受影响。

## 注意事项

- `PROMPT` 是本段的正向提示词，没有负面提示词输出。
  固定负面提示词用原生或第三方文本编码节点直接接模型
  negative 输入；负面序列用第二个 Loader 的 `PROMPTS` 装。
- 信息栏显示各槽计数、提示词数、index 与总数。
- 警告会阻断 Queue all 而不是猜：按警告改接线再跑。
- 提示词被永久清除后，续跑阻断直到重新载入或 Reset，
  绝不空提示词运行。
