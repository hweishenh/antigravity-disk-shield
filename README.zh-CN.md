# Antigravity Disk Shield（反重力固态硬盘护盾）

[![CI](https://github.com/hweishenh/antigravity-disk-shield/actions/workflows/ci.yml/badge.svg)](https://github.com/hweishenh/antigravity-disk-shield/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[English README](./README.md)

**通用、零外部依赖的 Google Antigravity 全家桶 SSD 写入放大防护与诊断插件** —— 全面兼容 **Antigravity 2.0 桌面端**、**Antigravity IDE** 与 **Antigravity CLI（`agy`）**，跨平台支持 **Windows、macOS 与 Linux**。

---

## 为什么需要这个插件？

在近期 Antigravity 版本中（含 `v2.40.0` / CLI `1.5.30`，详见 `google-antigravity/antigravity-cli` Issue #1641），存在四类容易加速损耗固态硬盘（SSD）TBW 寿命的真实问题：

1. **后台任务日志二次方写入放大（$O(T^2)$）**：后台命令产生输出时，`language_server` 将进度写入 `.system_generated/tasks/task-*.log`，但采用了 **`O_TRUNC` 截断并从第 0 字节全量覆写**而非增量追加（`O_APPEND`）。一个 5 MB 的日志若每秒新增一行，1 小时即可产生 **~17.6 GB** 的无效写入。
2. **SQLite WAL 高频刷盘（`conversations/*.db-wal`）**：超长会话流式输出持续标脏 B-tree 页并刷新 WAL。
3. **Windows 系统通知写入放大（`wpndatabase.db-wal`）**：高频桌面 Toast 通知会触发 `WpnUserService` 反复重写通知数据库 WAL。
4. **缓存冗余与内存换页陷阱**：`brain/` 下滞留的大型下载/临时解压文件，以及 16 GB 等中小内存机器上误用内存盘（RAM Disk）反而加剧 `pagefile.sys` 换页写盘。

**Antigravity Disk Shield** 采用**纯零依赖 Node.js（>= 18）**原生实现，在 Windows `cmd /c` 与 macOS/Linux `sh -c` 下行为完全一致（避开 Windows 上 `python3` 微软商店空壳 9009 报错与跨平台脚本分裂问题），真正做到全平台、全反重力客户端开箱即用。

---

## 全系列反重力客户端兼容与适配版本

| 反重力产品 | 已验证 / 适配版本 | 自动发现的数据目录 | 生命周期 Hooks | 常驻 Rules | 交互式 Skill 与 CLI |
| :--- | :--- | :--- | :---: | :---: | :---: |
| **Antigravity 2.0 桌面端** | 已在 **`v2.40.0` 与 `v2.41.1`** 实测通过（适配支持原生 `plugin.json` / `hooks.json` 的 `v2.x` 版本） | `~/.gemini/antigravity/` | 支持 | 支持 | 支持 |
| **Antigravity CLI (`agy`)** | 适配 **`v1.5.x`**（`1.5.11`–`1.5.31+`）及使用 `~/.gemini/config/plugins/` 的后续版本 | `~/.gemini/antigravity-cli/` | 支持 | 支持 | 支持 |
| **Antigravity IDE** | 适配使用 `~/.gemini/antigravity-ide/` 及标准自定义插件目录的版本 | `~/.gemini/antigravity-ide/` | 支持 | 支持 | 支持 |
| **自定义 / 工作区** | 支持 `.agents/plugins/` 或 `ANTIGRAVITY_DATA_DIR` 的任意版本 | `ANTIGRAVITY_DATA_DIR` / `.agents/` | 支持 | 支持 | 支持 |

* **支持系统**：**Windows 10/11**、**macOS**、**Linux**（已在 GitHub Actions 三平台 + Node.js `22` / `24` 全量 CI 通过）。
* **运行环境**：Hooks 与 CLI 需要 **Node.js `>= 18`**（未装 Node.js 时常驻规则与 Skill 依然会自动加载生效）。

### Issue #1641 版本状态追踪与后续更新说明

| Antigravity 版本 | Issue #1641（`LogProgress` `O_TRUNC` 全量覆写）状态 | 使用建议 |
| :--- | :--- | :--- |
| **桌面端 / `language_server` `<= 2.40.0`**<br>**CLI `<= 1.5.30`** | **确认受影响（`O_TRUNC` 全量覆写）** | 建议尽快升级 Antigravity，并保持 Disk Shield 开启（`guard` 或 `strict` 模式）。 |
| **桌面端 `>= 2.40.1`** *（已在 **`v2.41.1`** 实测验证通过）*<br>**CLI `>= 1.5.31`** | **官方已修复（改为 `O_APPEND` / `FILE_APPEND_DATA`）** | 恶性 `task-*.log` 二次方暴写已解决；建议保留 Disk Shield 继续提供 SQLite `.db-wal` 监控、Windows `wpndatabase.db-wal` 加固、防刷屏限流、`disk-shield io` 真假写盘甄别与 `brain/` 安全清理。 |

> **关于后续反重力软件版本更新的维护说明**：
> - 随着 Google Antigravity 持续迭代，未来版本可能会调整 `LogProgress` 日志机制、插件/Hook 协议字段或本地目录结构。本仓库会随官方新版本持续跟进适配（版本判定规则位于 `scripts/lib/scanner.mjs` 的 `classifyIssue1641Version`，后续官方修复后可在此同步更新）。
> - 即使未来官方彻底修复了 Issue #1641，本插件提供的 SQLite `.db-wal` 监控、Windows `wpndatabase.db-wal` 加固、`brain/` 空间清理与 `disk-shield io` 真假写盘甄别等功能仍然长期有用。
> - **如何更新插件**：重新运行一次上方的一键安装脚本（或执行 `git -C ~/.gemini/config/plugins/antigravity-disk-shield pull --ff-only`）即可升级到最新适配版；如果遇到新版本路径或协议变更，欢迎提 Issue 或 PR！

---

## 四层原创纵深防护

1. **`PreToolUse` 智能拦截与自动限流（`scripts/hook-pre-tool.mjs`）**
   - **引号感知 + 逐句解析**：匹配前先剥离单双引号字符串字面量，彻底消除 `git commit -m "fix npm run dev"`、`echo "tail -f"`、`timeout 10 tail -f` 等场景误报；同时识别 PowerShell、`cmd` 与 Bash/Zsh。
   - 自动拦截未重定向的后台守护进程（`IsDaemon=true`）与高刷屏监听命令（`npm run dev`、`vite`、`tail -f`、`docker logs -f`、`Get-Content -Wait`、`ping -t` 等）。
   - **智能自动重写（`overwrite`）**：对无边界的独立 `rg` 搜索自动补全 `--max-columns 300 --max-columns-preview --max-filesize 2M`，无感防爆盘。
   - **高可靠 Fail-Open 护栏**：限制 stdin 上限 2 MB、自动剥离 UTF-8 BOM、严格输出合法 protojson 并保证退出码为 `0`，绝不卡死 Agent 工具调用。
   - 任何命令末尾加 `# disk-shield: allow` 即可单次放行。
2. **零写入防抖看门狗（`scripts/hook-watchdog.mjs`）**
   - `PreInvocation` 极简快路径（仅在 `SessionStart` 懒加载跨客户端扫描模块），**健康轮次 0 字节写入**。
   - 自动过滤已结束运行（空闲 > 120s）的普通大小任务日志，消除陈旧告警干扰；专注盯紧活跃增长日志、超大日志（`>= 10 MB`）、SQLite `.db-wal`（`>= 16 MB`）与 Windows `wpndatabase.db-wal`。
3. **超轻量常驻规则（`rules/AGENTS.md`）**
   - 不足 2 KB 的精简规范，开启插件自动生效，引导 Agent 养成低写入放大习惯。
4. **交互式诊断 Skill 与 CLI 工具箱（`skills/disk-shield/SKILL.md`、`scripts/disk-shield.mjs`）**
   - `doctor [--fast]`：**3×–6× 极速单趟全客户端体检**（Windows 零 PowerShell 架构：纯 Node 解析 `app.asar` + `reg.exe` + `fsutil.exe` + `tasklist.exe`），带循环链接/目录联接防死循环保护，涵盖 `language_server` 内存泄漏检测、SQLite WAL/DB 比例失衡（checkpoint 饥饿）检测、截图视频与 `.tmp` 统计、单盘多分区与 ≤16 GB 内存盘防踩坑提醒。
   - `io`：Windows 专属 **渲染进程↔GPU 内存管道 IPC 与真实物理写盘甄别**，避免被任务管理器里动辄数 GB 的管道流量误导。
   - `watch`：实时监控日志/WAL 增长并估算 `O_TRUNC` 每小时写入放大（`GB/hr`）。
   - `clean`：默认仅预览（dry-run），支持清理陈旧任务日志、残留 `.tmp`（`--include-tmp`）及大型非活跃下载/暂存目录（`--include-staging`），**代码级硬保护绝不触碰 `conversations/*.db*` 数据库**。
   - `check-bug`：双轨道三态版本判定（`affected` / `fixed` / `unknown`），精准识别桌面端 `>= 2.40.1` 与 CLI `>= 1.5.31` 的官方修复状态。
   - `harden`：按 Windows / macOS / Linux 输出针对性系统加固命令，支持 Windows 免管理员一键关闭 Antigravity 系统通知（`--disable-win-notifications`）。
   - `config`：自由切换策略模式（`guard` / `strict` / `audit` / `off`）。

---

## 一键安装（所有反重力软件通用）

### 方式一：Antigravity CLI（`agy`）
```bash
agy plugin install https://github.com/hweishenh/antigravity-disk-shield
```

### 方式二：通用一键脚本（Antigravity 2.0 桌面端 / IDE / CLI 通用，无需 `agy` 命令）

**Windows（PowerShell）：**
```powershell
irm https://raw.githubusercontent.com/hweishenh/antigravity-disk-shield/main/install.ps1 | iex
```

**macOS / Linux：**
```bash
curl -fsSL https://raw.githubusercontent.com/hweishenh/antigravity-disk-shield/main/install.sh | bash
```

### 方式三：手动 `git clone`
```bash
# 全局安装（本机所有 Antigravity 软件立即自动发现）
git clone https://github.com/hweishenh/antigravity-disk-shield ~/.gemini/config/plugins/antigravity-disk-shield
```

安装后 Antigravity 会自动发现并加载插件，无需手动修改 `config.json`。

---

## 常用命令

```bash
# 全方位体检（跨所有反重力客户端 + 本机硬件分析）
node ~/.gemini/config/plugins/antigravity-disk-shield/scripts/disk-shield.mjs doctor

# 实时写入放大监控
node ~/.gemini/config/plugins/antigravity-disk-shield/scripts/disk-shield.mjs watch --interval 2 --duration 20

# 预览可安全清理的陈旧日志与大暂存目录（默认只预览不删除）
node ~/.gemini/config/plugins/antigravity-disk-shield/scripts/disk-shield.mjs clean --include-staging

# 确认无误后执行清理
node ~/.gemini/config/plugins/antigravity-disk-shield/scripts/disk-shield.mjs clean --include-staging --apply

# 运行自动化测试
node --test tests/*.test.mjs
```

---

## 开源协议

[MIT License](./LICENSE)
