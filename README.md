# Apple 健身限量版奖章 · 日历订阅

把 Apple Watch「健身记录」/ iPhone「健身」App 的**限量版奖章挑战**做成标准 `.ics` 订阅日历：在可获得特殊奖章前，提前在日历里提醒你安排运动、完成目标。

数据来自 [All Activity Challenges](https://projects.peterwunder.de/achievements/) 公开目录，并与 [Apple 官方 ActivityChallengeAssets 目录](https://mesu.apple.com/assets/com_apple_MobileAsset_ActivityChallengeAssets/com_apple_MobileAsset_ActivityChallengeAssets.xml)做挑战标识核对；中文名称依据 Apple 中国区官方新闻稿与健身 App 中文界面，不自行翻译奖章名。

## 订阅地址

| 日历 | 订阅地址 | 内容 |
| :--- | :--- | :--- |
| **未来挑战（推荐）** | `https://raw.githubusercontent.com/NERV-wang/apple-fitness-achievements/main/achievements.ics` | 仅当前及未来可获得的挑战，含「提前准备」日程与标注「预计」的默认条目 |
| 全量档案 | `https://raw.githubusercontent.com/NERV-wang/apple-fitness-achievements/main/all.ics` | 全部有记录的限量版奖章挑战（含历史），仅作查阅 |

Apple 设备可直接把 `https://` 换成 `webcal://` 唤起「日历」App：

```
webcal://raw.githubusercontent.com/NERV-wang/apple-fitness-achievements/main/achievements.ics
```

> 若某个时段没有进行中或即将开始的挑战，主订阅日历可能暂时为空，属正常现象；新挑战公布后由每日自动同步补上。

## 如何订阅

- **iOS / iPadOS**：日历 App → 底部「日历」→「添加日历」→「添加订阅日历」→ 粘贴地址 →「订阅」。不需要通知时点右侧 `ⓘ` 关闭「日程提醒」。
- **macOS**：日历 App →「文件」→「新建日历订阅…」（`⌥⌘S`）→ 粘贴地址，建议位置选 iCloud；右键订阅 →「显示简介」→ 勾选「忽略提醒」。
- **Google Calendar**：左侧「其他日历」旁 `+` →「通过网址」→ 粘贴地址。
- **Outlook**：日历视图 →「添加日历」→「从 Internet 订阅」→ 粘贴地址。

**关于上午 9:00 的推送**：本日历默认不含任何 `VALARM`，若订阅后仍收到每天 9:00 提醒，是 iCloud 账户的「全天日程默认提醒」在起作用。关闭方式：iOS「设置 → App → 日历 → 默认提醒时间 → 全天日程 → 无」，或 macOS 日历「设置 → 提醒 → 账户选 iCloud → 全天日程 → 无」。也可只对本订阅日历关闭提醒（见上）。

## 事件设计

- **主事件**：挑战可获得窗口的全天日程，`DTSTART;VALUE=DATE` + 开区间 `DTEND`（结束日 + 1 天，不含当日）。
- **提前准备日程**：日期采用源站元数据里的 Apple 官方「Watch Notification Date」（缺失时回退挑战前 1 天），标题为「提前准备：…」，说明里写清中文达成条件与窗口，靠日历条目本身提醒，不弹窗打扰。
- `DESCRIPTION` 含中文达成条件、奖章英文名、可获得日期、通知日、贴纸数量、英文原始说明与详情页链接。
- **99 条挑战全部有逐条精确中文说明**（`config/descriptions-zh.json` 的 `exact`）：时长、距离、圆环类型、活动窗口、记录方式均按源站英文原文译出，`verify.js` 会校验 99/99 覆盖。新增但尚未收录中文说明的挑战会标注「待补充」并保留英文原文，**不使用推测文案**。实际门槛以「健身」App 内提示为准。
- 中文名称采用「世界地球日挑战」「迎新年完美圆环挑战」等 Apple 中国区官方新闻稿 / 健身 App 中文界面的既有译名；「迎接新年」限量版奖章作为官方别名写入事件说明。
- **年度默认条目**：`config/annual-defaults.json` 为「全球合上圆环日」设默认日期 **4 月 24 日**。当 Apple / 源站尚未公布当年条目时，生成一条明确标注「预计 · 待 Apple 公告确认」的占位日程用于提前提醒；一旦源站收录同一标识的真实条目，默认条目自动让位（同标识同日期时 UID 相同，客户端不抖动）。默认条目只存在于生成器内存，不污染 `data/challenges.json`。

## 标准与实现

| 要求 | 实现 |
| :--- | :--- |
| RFC 5545 / RFC 7986 | `CRLF` 行尾；UTF-8 **字节安全折行 ≤ 75 octets**（续行 1 空格，不切断多字节字符）；TEXT 值转义 `\,` `\;` `\\` `\n`；`VERSION/PRODID/CALSCALE/METHOD` 齐全；`REFRESH-INTERVAL;VALUE=DURATION:P1D` + `X-PUBLISHED-TTL:P1D` |
| 开区间 DTEND | 全天事件 `DTEND` = 结束日 + 1 天 |
| 标准 UTC DTSTAMP | `<事件起始日>T000000Z`，**确定性**：不取生成时刻，避免客户端增量更新抖动 |
| 确定性 UID | `sha256(类型\|起始日\|结束日\|英文原始标题)` 前 8 位，格式 `ach-20270107-xxxxxxxx@apple-fitness-achievements`；准备日程类型为 `prep`。UID 不依赖中文译名，改中文名不会产生重复日程 |
| 幂等 | 同一输入连续生成逐字节一致，由 `verify.js` 强制校验 |
| 默认静默 | 默认无 `VALARM`；`--mute-alerts` 注入 RFC 9074 / Apple `ACTION:NONE` + `X-APPLE-DEFAULT-ALARM:TRUE`，显式压制客户端自动补的默认提醒；`--alarms` 才注入 `ACTION:DISPLAY` 弹窗提醒（与前者互斥） |
| 零依赖 | 仅 Node.js ≥ 18 内置模块，无需 `npm install` |

## 本地使用

```bash
node scripts/sync.js                 # 抓取源站与官方目录，更新 data/*.json（内容不变则不写盘）
node generateAchievements.js         # 生成 achievements.ics 与 all.ics
node verify.js                       # 完整性与幂等校验
node generateAchievements.js --help  # 查看全部参数
```

常用参数：

```bash
# 自定义刷新周期、指定判定基准日、输出到 dist
node generateAchievements.js --ttl P1W --as-of 2026-12-30 --out ./dist

# Apple 设备强制静音客户端默认提醒
node generateAchievements.js --mute-alerts

# 需要真正弹窗提醒时
node generateAchievements.js --alarms
```

## 项目结构

```
generateAchievements.js       ICS 生成器（业务逻辑与 RFC 5545 输出层）
verify.js                     校验器（结构 / 折行 / UID / 幂等）
scripts/sync.js               抓取脚本（HTML 解析 + 官方标识核对）
config/challenge-names.json   中文名称映射（Apple 官方中文口径）
config/descriptions-zh.json   99 条逐条精确中文达成条件
config/annual-defaults.json   年度惯例挑战默认日期（4 月 24 日合环日）
data/challenges.json          机器抓取的挑战数据（99 条，不含默认条目）
data/apple-identifiers.json   Apple 官方挑战标识快照
data/catalog-check.json       标识核对报告
.github/workflows/sync.yml    每日自动同步（北京时间 08:30，仅变化时提交）
.github/workflows/heartbeat.yml  每月心跳提交（防止定时工作流停用）
.github/heartbeat.json        心跳月份记录
achievements.ics / all.ics    生成的订阅文件
```

## 自动更新

GitHub Actions 每天北京时间 08:30 抓取源站清单与全部详情页、核对 Apple 官方标识、重新生成两份 ICS、运行校验，**仅在内容实际变化时提交**，避免无意义 commit 与日历抖动。也可在 Actions 页面手动 `Run workflow`。

**心跳保活**：GitHub 会在公开仓库连续 60 天无活动后自动停用定时工作流。为此 `.github/workflows/heartbeat.yml` 每月 1 号做一次极小提交，只更新 `.github/heartbeat.json`（记录月份），**不改动任何日历数据、不会让客户端抖动**，保证日更不停摆。两个工作流共用同一个 concurrency 组，避免推送冲突。

设备侧刷新：ICS 头的 `REFRESH-INTERVAL;VALUE=DURATION:P1D` + `X-PUBLISHED-TTL:P1D` 在 RFC 7986 中是**建议值**，客户端按自身缓存策略刷新（Google Calendar「通过网址」订阅常有几小时到一天以上延迟），因此设备显示可能略晚于仓库更新。

## 数据来源与声明

- 源站未提供 API / JSON / ICS，其 `atom.xml` 已于 2024-08-20 停用，因此 `scripts/sync.js` 解析公开 HTML 文本。
- 官方目录为**资源包清单**，仅用于挑战标识（`DefinitionIdentifier`）级核对，不含挑战规则；未命中的标识不代表挑战不存在（可能是新增、地区限定或已下架资源）。核对结果见 `data/catalog-check.json`。
- 源站明确声明徽章渲染图请勿转载，且奖章模型、纹理与贴纸版权归 Apple Inc. 所有：**本项目不下载、不内嵌任何奖章图片**，仅在事件里保留详情页链接。
- 挑战日期、地区限制与达成条件可能随 Apple 公告调整，以 iPhone「健身」App 内实际提示为准。

本项目为独立开源项目，未经 Apple Inc. 授权、赞助或认可。代码采用 [MIT License](LICENSE)。
