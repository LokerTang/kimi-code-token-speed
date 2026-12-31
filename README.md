# Token 速度 · kimi-code-token-speed

Kimi Code Desktop 插件：在会话右侧信息卡片（「生成速度」）中显示上一轮回答的精确生成速度（tok/s）。

- **空闲时**：显示上一轮回答的精确 tok/s，以及输出 tokens、解码耗时、首字延迟、末段速度和整轮耗时；标题栏摘要同样显示上一轮的 `tok/s`。
- **生成中**：只显示状态（「生成中」/「工具执行中」），不做流式估算；回答完成后自动刷新为引擎返回的精确数值。
- **设置**：空闲时是否在标题栏摘要保留上一轮速度。

插件为纯沙箱插件（`trustLevel: sandbox`）：没有本地后端进程，不发起任何网络请求，只申请 `session:read` 权限来读取会话事件与轮次信息。

## 安装

### 前置条件

- Kimi Code Desktop 1.9.x（或更新）；
- 稳定版（stable）渠道默认隐藏 UI 插件，需要先设置用户环境变量并**完全退出后重启** Kimi Code：

  ```powershell
  [Environment]::SetEnvironmentVariable('KIMI_CODE_EXPERIMENTAL_UI_PLUGINS', '1', 'User')
  ```

  （或者在 pre-release / dev 渠道使用，或在设置中开启 UI 扩展实验项。）

### 方式 A：桌面端

1. 打开 **扩展 → 已安装 → 插件 → 添加插件**；
2. 粘贴本仓库地址：

   ```
   https://github.com/LokerTang/kimi-code-token-speed
   ```

3. 确认权限弹窗中的 `session:read`（读取会话事件与轮次信息）；
4. 安装后会话右侧信息面板会出现「生成速度」卡片；若没有出现，重新打开一次 Kimi Code。

### 方式 B：命令行

```bash
/plugins install https://github.com/LokerTang/kimi-code-token-speed
```

指定版本安装：`https://github.com/LokerTang/kimi-code-token-speed/releases/tag/v0.2.0`。

## 数值是怎么算的

回答完成后，插件通过 `ctx.session.listTurns` 读取引擎记录的轮次数据。每个 LLM 步骤的最后一个 item 带有 `debug.usage.output` 与 `debug.timing`（`stream_ms`、`first_token_ms`）：

- **速度**：整轮加权平均 `Σ 各步 output tokens / Σ 各步解码耗时`；
- **末段速度**：最后一步的 `output / stream_ms`；
- **首字延迟**：首步的 `first_token_ms`；
- **输出 tokens**：整轮 `usage.output`（包含思考与工具调用产生的 tokens）；
- **整轮耗时**：`duration_ms`（首步开始到轮次结束，含工具调用）。

异常短时上报（换算超过 1500 tok/s，例如 15 ms 返回 301 tokens）不会用于速度展示；49 ms 返回 23 tokens 这类短回复仍按引擎口径显示。若某轮缺少 `debug` 数据，则不会覆盖上一轮的有效结果。

生成过程中插件只监听 `turn.start` / `tool.call` / `turn.end` 更新状态，不处理流式文本增量，因此不会显示估算数字。

## 设置项

| 键 | 默认 | 说明 |
|---|---|---|
| `idleSummary` | `true` | 空闲时标题栏摘要继续显示上一轮精确速度（灰色状态点）；关闭后显示「空闲」。 |

## 已知限制

- 只展示**当前活动会话**；切换会话后会重新读取该会话的已完成轮次。若在生成中切换离开，回来时以 `listTurns` 的结果为准，并清除过期的「生成中」状态。
- 回答完成到卡片刷新之间有一瞬的「空闲」状态，随后显示精确速度。
- 插件界面位置受 Kimi Code 插件 API 限制：放在会话右侧信息卡片中，不能嵌入账号区或输入框下方。
- UI 插件 API 仍属实验能力，Kimi Code 升级后接口可能变化。

## 开发与测试

```bash
cd kimi-code-token-speed
npm test        # 5 个用例：精确轮次解析、异常值过滤、卡片渲染、生成状态、会话切换与设置
```

目录结构：

```
kimi.plugin.json      # 清单（会话卡片、设置、session:read 权限）
icon.svg              # 设置页图标
dist/index.js         # 沙箱入口：事件订阅、精确速度读取、卡片渲染
locales/              # 中英文静态文案（zh-CN / en）
test/                 # node:test 测试
```

## 安全与隐私

- 不联网、不写文件、不保存 API Key 或会话内容。
- 仅在内存中读取当前会话已完成轮次的用量与耗时数据。
- 通过插件官方 SDK（`ctx.session.onEvent` / `listTurns`）获取事件与轮次数据，不读取引擎凭据或直接访问本地端口。

## License

MIT
