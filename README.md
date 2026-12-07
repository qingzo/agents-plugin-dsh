# agents-plugin-dsh

在 DeepSeek Harness 里以**原生 agent 模式**使用本机的 **Claude Code** 和 **Codex**，体验接近 t3code：模型选择器里出现两组模型，

- **Claude Code Agent (local)**：本机 Claude Code + 你的 Anthropic 格式中转
- **Codex Agent (local)**：本机 Codex CLI + 已登录的 Codex 账户（模型和推理等级从账户读取）

整个任务由 agent 用它自己的工具完成（命令、读写文件、搜索、子代理……），DSH 负责展示、确认和记录：

- 工具过程实时显示为对话卡片：终端（带退出码）、diff、读文件、通用卡片，复用 DSH 内置工具卡片的组件。
- 回答边生成边显示；结束后成为正式回复，过程区不重复。agent 的中间说明保留在过程区。
- 需要权限的动作在 DSH 原生提问卡片里确认：允许一次 / 本会话始终允许 / 拒绝（可输入文字拒绝并告诉 agent 改怎么做）。
- 跟随输入框的访问模式：仅可查看 / 工作区内修改 / 完全权限（见下文）。
- agent 的提问（Claude 的 AskUserQuestion、Codex 的 requestUserInput）显示为 DSH 原生提问卡片。
- 支持图片输入。
- 思考程度跟随输入框的选择。Claude 可选 low / medium / high / xhigh / max，不选时沿用 Claude Code 自己的设置（`effortLevel`）；Codex 的档位从账户的模型列表读取。
- 运行中插话（Ctrl+Enter）：中断当前工作，下一步立即处理新消息，上下文不丢。
- 同一会话的后续轮次接续 agent 自己的会话（从上一轮的确切位置 fork），上下文和 prompt cache 都保留；会话中途从其他模型切过来时，之前的对话以文本交接。

与 `claude-plugin-dsh` / `codex-plugin-dsh`（把 agent 当纯模型、工具由 DSH 执行）是两种不同模式，可以同时安装。

## 要求

- DeepSeek Harness `0.2.2-rc.5`（在该版本的 Web 端和桌面端验证）
- Claude：本机 Claude Code ≥ 2.1.326；Anthropic Messages 格式的中转地址和 key（插件配置、环境变量或 `~/.claude/settings.json` 的 `env`）
- Codex：本机 Codex CLI ≥ 0.147.0，已执行 `codex login`

## 安装

在 DSH 的插件安装里直接填写仓库地址即可（仓库已包含构建好的 `lib/`，不需要构建）：

```
https://github.com/qingzo/agents-plugin-dsh.git
```

也可以用命令行，先完全退出 DSH 桌面端：

```sh
dsh plugin --profile desktop add https://github.com/qingzo/agents-plugin-dsh.git
```

`dsh` 是 DSH 自带的命令行，Windows 上位于 `<DSH 安装目录>\resources\runtime\cli\bin\dsh.cmd`。装好后重启 DSH，在模型选择器 → 模型里选择 **Claude Code Agent (local)** 或 **Codex Agent (local)**。

**更新**：安装会固定在当时的提交上，更新到最新版本需要再执行一次：

```sh
dsh plugin --profile desktop update agents-plugin-dsh
```

**开发**：想修改插件时，clone 仓库后按本地目录安装，改完 `git pull` / 重新构建即可生效：

```sh
git clone https://github.com/qingzo/agents-plugin-dsh.git
dsh plugin --profile desktop add ./agents-plugin-dsh
```

> 本插件依赖 DSH `0.2.2-rc.5` 的实验性插件接口，DSH 升级后可能需要更新插件。

## 访问模式

| 输入框访问模式 | Claude Code | Codex |
|---|---|---|
| 仅可查看 | 改文件一律拒绝；命令要确认 | 只读沙箱；改文件拒绝；需要越权的命令要确认 |
| 工作区内修改 | 工作区内编辑直接执行；其他要确认 | 工作区沙箱：工作区内编辑和沙箱内命令直接执行；越出沙箱要确认 |
| 完全权限 | 不再询问 | 无沙箱，不再询问 |

DSH 审批策略为“从不”时，需要确认的动作一律拒绝；headless 运行同样如此。

## 配置

```yaml
- id: agents-plugin-dsh
  config:
    # 共用
    turnTimeoutMs: 3600000
    outputMaxChars: 16000        # 单个工具输出写入会话日志的上限
    contextWindow: 1000000       # 声明给 DSH 的上下文窗口（agent 自己管理上下文）
    # Claude Code
    claudeEnabled: true
    models: [claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5]
    permissionMode: follow-dsh   # follow-dsh | ask | acceptEdits | bypassPermissions
    allowedTools: []             # 免确认规则，如 ['Bash(npm test:*)']
    nativeSettings: true         # 读取 user/project/local 的 Claude 设置（CLAUDE.md、hooks、MCP）
    baseUrl: ''                  # 留空：环境变量 → ~/.claude/settings.json；填写时优先
    authToken: ''
    # Codex
    codex:
      enabled: true
      executable: codex
      models: []                 # 留空：列出 Codex 账户可用的全部模型（含思考档位）；手动填写时没有档位选择
      permissionMode: follow-dsh
```

| permissionMode | 行为 |
|---|---|
| `follow-dsh`（默认） | 跟随输入框的访问模式 |
| `ask` | 所有需要权限的动作都确认（Codex 为 untrusted 策略） |
| `acceptEdits` | 固定为“工作区内修改” |
| `bypassPermissions` | 全部直接执行（仅用于无人值守或测试） |

## 行为与安全

- **不会自动重试**：重试次数为 0。agent 已经改了文件或跑了命令，重试会重复副作用。
- **辅助请求不跑 agent**：会话标题、压缩摘要等走一次无工具的纯文本调用。
- **停止**：立即终止整个进程树（包括 agent 启动的命令）；未完成的卡片标为“已中断”。宿主崩溃留下的未完成卡片在下一轮开始时补成“已中断”。
- **始终允许**只在当前 DSH 会话有效，记录在会话日志里；重开会话后仍然生效。
- **用量**按“最后一次调用的上下文 + 输出”上报，避免长任务的累计 token 让 DSH 误触发压缩。
- **工具记录不进模型历史**：卡片是会话日志里的 ignorable 插件记录；切到其他模型时对方只看到最终回答。
- **卡片降级**：DSH 的插件记录接口不可用时，agent 照常运行，只是不显示过程卡片。

## 已知限制

- DSH 自身没有文件回滚功能，撤销/重新生成不会还原 agent 改过的文件（DSH 自带工具也一样）。
- 插话会中断正在运行的命令；被中断的命令不会自动重跑。
- 0.2.2-rc.5 的确认卡片没有专门的“审批”样式，显示为三个选项的通用提问卡片。
- 依赖 DSH 实验性的插件记录接口和前端插件加载格式，DSH 升级后需要回归验证。
- Codex 的 MCP elicitation 请求一律拒绝。

## 开发

```sh
npm install --omit=optional   # 跳过 Claude SDK 自带的 364 MB CLI；Windows 上需手动补齐 rolldown/yuku/lightningcss 原生绑定
npm run typecheck
npm test
npm run build
```

`e2e.*.patch.yml` 是在独立 `DSH_HOME` 里做端到端测试用的 overlay。Codex 连接、进程调用与版本检查参考了 [codex-plugin-dsh](https://github.com/wingoo/codex-plugin-dsh)（MIT）。

## License

MIT
