# VideoSeq Viewer — 使用指南

![VideoSeq Viewer](../assets/vidseq_viewer_ui.png)

## 做什么

边生成边播放片段。一段一张 filmstrip 卡片：
5 秒片段就是一张卡，不是一堆帧图。
支持 A/B 对比，视频/音频透传。

## 输入与输出

| 接口 | 意思 |
|---|---|
| `video_a`（入） | 片段视频：原生 VIDEO 对象（如 MiniMax H3、LoadVideo、CreateVideo） |
| `video_b`（入，可选） | A/B wipe/toggle 的对比视频 |
| `audio`（入，可选） | 音轨透传；默认用视频自带音频 |
| `directory`（入，可选） | 来源文件夹，通常接 Loader `DIRECTORY` |
| `VIDEO`（出） | `video_a` 透传 |
| `AUDIO`（出） | 音频透传 |

帧与音频取自 VIDEO 对象的 components。
filmstrip 播放抽出的帧，音轨同步。♪ 标记有音频的段。

## 播放

| 操作 | 结果 |
|---|---|
| 点大屏 | 连续播放后续各段 |
| 点 filmstrip 卡片 | 只播该段 |
| 悬停大屏 | 显示播放/暂停、翻页箭头、喇叭 |
| 喇叭 | 无声时静音图标；有音频时音量滑杆 + 时间 |
| 滚轮 | 缩放；拖动平移。播放中也可用 |
| 边缘箭头 | 段间翻页；只在有相邻段的一侧显示 |

控件只在悬停时显示。空状态无控件。

## A/B 对比

- `video_a` 与 `video_b` 都接上才能 A/B。
- **Wipe**：拖分隔线对比两侧。
- **Toggle**：A/B 之间翻转。
- 断开任一输入即禁用 A/B。

## 注意事项

- 连上 Queuer 即成员：片段与 A/B 模式随断点续跑与 Reset。
- 不连也可独立用，接任何 VIDEO 输入，
  放在链尾也行。
- Viewer 不需要接步数线；段位置内部跟踪。
