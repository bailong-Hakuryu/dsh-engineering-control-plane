# DSH Engineering Control Plane

> DeepSeek Harness 的工程任务编排与发布门禁插件 · 中文默认，English below

[![Release](https://img.shields.io/github/v/release/bailong-Hakuryu/dsh-engineering-control-plane?display_name=tag)](https://github.com/bailong-Hakuryu/dsh-engineering-control-plane/releases)
[![Harness Compatibility](https://github.com/bailong-Hakuryu/dsh-security-assurance/actions/workflows/harness-compat.yml/badge.svg)](https://github.com/bailong-Hakuryu/dsh-security-assurance/actions/workflows/harness-compat.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<p align="center">
  <img src="assets/hero-engineering-control-plane.png" alt="工程控制平面主视觉" width="100%">
</p>

## 中文

### 这是什么

<code>dsh-engineering-control-plane</code> 为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 提供受治理的工程任务执行。它把一次实现、修复、重构或发布验证请求固定为一个可追踪的 Mission，并由宿主负责计划、执行、验证、证据和质量门禁。

它适合希望把“让 Agent 改代码”变成可审计流程的团队：每个 Mission 都有明确的身份、Attempt、策略快照、验证结果和最终状态。

如果 Agent 能改代码，却不能回答“谁改的、改前是什么、证据是否完整、为什么最终放行”，那只是不可审计的写操作。Control Plane 把这条边界固定为 <code>Mission → Evidence → Quality Gate → Receipt</code>。

### Mission 如何流转

<p align="center">
  <img src="assets/control-plane-mission-flow.svg" alt="Engineering Control Plane Mission 状态流、证据平面、Quality Gate 与并发恢复边界" width="100%">
</p>

Mission 只按单向阶段推进；角色输出、验证结果、外部 Assurance 和工作区指纹先形成摘要绑定的 Evidence，再由确定性 Quality Gate 计算终态。revision CAS、执行租约与仓库写租约负责拒绝并发漂移，取消和恢复也必须经过持久化协议。

### 主要能力

- 一个工作区同时只允许一个非终态 Mission。
- 在启动时冻结仓库身份、分支、HEAD 和有效策略。
- Planner、Tester、Reviewer 只读；Developer 不能提交、切换分支或改写历史。
- 验证命令来自宿主配置，不由模型临时编造。
- 只有确定性 Quality Gate 可以产生 <code>APPROVED</code>。
- 缺失、损坏、截断或不确定的证据会 fail closed。
- 外部 Assurance Subject 同时绑定 Git 状态与 baseline→produced change 的逐字节指纹。
- 支持可恢复的 <code>BLOCKED</code>、<code>REWORK_REQUIRED</code>、取消和重启恢复。
- 持久化 SQLite、Evidence 清单和不可变版本化 Receipt/Snapshot。

### 3 分钟最短安装（Harness Web）

要求 Node.js <code>^22.19.0 || >=24.9.0</code>（Harness <code>0.2.2+</code> 要求 Node.js <code>>=24.9.0</code>），以及可用的 DeepSeek Harness CLI。Control Plane 与可选的 Security Assurance 插件均可独立安装，也可按任意顺序联合安装：

1. 下载对应 Release 的 tarball。
2. 用下面的命令安装并检查最终组合。
3. 在目标 Git 仓库目录启动 Harness Web。

~~~powershell
dsh plugin --profile web add D:\Downloads\dsh-engineering-control-plane-0.3.0.tgz
dsh --profile web --dump-config
dsh web
~~~

从 GitHub 下载：[v0.3.0 Release](https://github.com/bailong-Hakuryu/dsh-engineering-control-plane/releases/tag/v0.3.0)。两个插件均不依赖已移除的旧版运行时不变量注册表，因此无论是单独使用还是联合使用，安装顺序没有先后限制。

默认配置会把 Harness 启动时的当前工作目录绑定为 <code>current-workspace</code>，并按仓库自己的 <code>package.json</code> 运行三个脚本：<code>test</code>（必需，缺失即验证失败）、<code>typecheck</code> 与 <code>build</code>（仓库未定义时记为不适用）。包管理器依次取 <code>packageManager</code> 字段、锁文件，默认为 npm；验证时绝不先安装依赖，因此不会触发仓库的 <code>postinstall</code> 等安装钩子，依赖需事先装好（ADR 0094）。

Python/uv 仓库可以从随包发布的
[`profiles/erii-python.cordis.patch.example.yml`](profiles/erii-python.cordis.patch.example.yml)
开始配置。该示例要求显式设置 <code>DSH_ERII_PYTHON</code>、位于工作树之外的
<code>DSH_ERII_TEMP_ROOT</code> 和预热的离线 <code>UV_CACHE_DIR</code>，并固定 ERII Dogfood 已验证的生命周期测试、主测试、
continuity-review、凭据扫描、Ruff、Compileall、重构清单和离线构建范围。请复制到目标
Harness Profile 后运行 <code>--dump-config</code>，不要用它自动替换其他仓库的宿主策略。

启动 Harness 时，请把终端当前目录设为要治理的 Git 仓库。安装后先执行 <code>dsh --profile web --dump-config</code> 检查最终组合，再执行 <code>dsh web</code>。

### 用户如何调用

插件同时支持被动路由和主动指令：

**被动调用（推荐）**：直接描述工程目标，模型会把实现、修复、迁移和发布验证请求路由到 Mission 工具。

~~~text
请为当前仓库实现这个功能，并在完成后运行完整验证。
请修复这个问题，所有修改必须经过 Mission 发布门禁。
~~~

**主动调用**：在 Harness Web 或 CLI 输入：

~~~text
/mission 为当前仓库执行一次发布前验证，要求测试、类型检查和构建全部通过
~~~

如果确实不需要治理流程，可以明确写出“直接模式，不创建 Mission”。插件不会在委派的 Mission 子角色中创建嵌套 Mission。

### 工具与生命周期

| 工具 | 用途 | 是否改变状态 |
| --- | --- | --- |
| <code>mission_start</code> | 冻结目标、策略和 Attempt，创建 Mission | 是 |
| <code>mission_status</code> | 读取权威快照、Gate 和合法下一步 | 否 |
| <code>mission_resume</code> | 从 <code>BLOCKED</code> 恢复同一 Attempt | 是 |
| <code>mission_cancel</code> | 先停止子任务与外部 Provider，再终态取消 | 是 |
| <code>mission_rework</code> | 从 <code>REWORK_REQUIRED</code> 创建新 Attempt | 是 |
| <code>mission_decide</code> | 记录用户对待决设计问题的回答 | 是 |

所有变更操作都必须带上 <code>mission_status</code> 返回的精确 <code>revision</code>。过期 revision 会被拒绝，不会自动合并或重试。

典型生命周期：

~~~text
mission_start
    → 设计：planner 设计任务 → [等待用户决定] → 独立设计审查 → [用户确认设计收口]
    → planner → developer → tester → reviewer
    → evidence capture → quality gate
    → APPROVED / REWORK_REQUIRED / BLOCKED / CANCELLED
~~~

### 设计决定

新 Mission 使用协议版本 2（ADR 0096）。规划前，只读的 planner 设计任务会找出必须由用户决定的事项，例如超出原目标范围的改动，并以结构化问题提出：每题 2–6 个选项、一个推荐答案及理由。此时 Mission 进入 <code>BLOCKED</code>（<code>design_decision_required</code>）并释放写锁。模型会在对话中列出问题；用户按固定语法回复：

~~~text
D1=A D2=B
全部接受
~~~

<code>全部接受</code>（或 <code>accept all</code>）表示采用当前每个问题的推荐答案。<code>mission_decide</code> 只接受当前回合里、在问题提出之后由用户本人发送的消息；模型代答、插件注入的消息、子会话，以及与用户原话不一致的参数都会被拒绝。每个回答都绑定消息 ID 与摘要、Mission 修订号和当前待决问题集摘要，只能使用一次。回答完毕后，独立的设计完备性审查可以补充遗漏的问题；若有过用户决定，还需用户确认设计收口（<code>A</code> 确认，<code>B</code> 重新审视）才进入规划。已决定的内容作为约束性契约交给后续所有角色，完整的问答及其出处作为 <code>design-closure</code> 证据参与质量门禁。

回答必须来自 Harness Inbox 在当前回合实际领取的完整用户消息，按消息入队时间校验，不能用延后的会话展示时间替代。问题提出前排队的旧回答、部分回答更新修订号前已排队的另一回答、被取消后仍投影或与实际领取内容不一致的消息、直接注入会话的消息和历史消息重放都会被拒绝（ADR 0097）。队列中的用户编辑仍可生效，但仅移动同一条消息不会刷新其时效。状态和卡片呈现完整待决问题、选项后果与推荐理由；设计审查若声称完成却仍报告阻塞项，也不能进入规划。

等待期间若工作区发生变化，回答仍会记录，但 Mission 保持阻塞（<code>workspace_changed</code>），需要 <code>mission_resume</code> 确认后继续。问题数量受 <code>designBudgets</code> 配置限制（默认最多 3 轮、每轮 5 题、共 12 题）；新部署上限为 64 轮、每轮 32 题、共 512 个用户决定，超限配置会被拒绝。已冻结 Mission 的策略不改写，待决问题仍完整呈现。运行时超出预算的 Mission 只能取消，不会自动采纳推荐答案。协议版本 1 的旧 Mission 按原流程运行。

每条回答消息在整个 Mission Store 中只能使用一次：消费记录与回答在同一事务中写入，用于另一个 Mission 时会被拒绝，且不透露那个 Mission（ADR 0098）。可验证的已展示问题记录和宿主用户身份解析尚未实现。Session 来源记录不代表已验证的多用户身份。

### 只读完整性检查

安装包提供不修改状态的 doctor 命令，用于检查 SQLite 身份、Schema、Lease、Evidence 引用、摘要绑定，以及回答消息的消费记录与每个 Design Ledger 是否一致：

~~~powershell
dsh-control-plane doctor --pretty
dsh-control-plane doctor --dsh-home D:\path\to\dsh-home --pretty
~~~

退出码：<code>0</code> 表示通过，<code>1</code> 表示发现完整性或可用性问题，<code>2</code> 表示命令本身无法执行。doctor 不会创建、迁移、修复、清空或删除数据。

### 持久化与入口

持久化目录默认为：

~~~text
$DSH_HOME/control-plane/
├── control-plane.sqlite
└── missions/<mission-id>/attempt-####/records/<record-id>.json
~~~

公开入口：

| 入口 | 作用 |
| --- | --- |
| <code>dsh-engineering-control-plane</code> | Cordis Service 与 Kernel 契约 |
| <code>dsh-engineering-control-plane/tools</code> | 六个严格模型工具 |
| <code>dsh-engineering-control-plane/projection</code> | 浏览器安全的版本化投影缓存，不拥有权威状态（原 <code>/client</code>） |
| <code>dsh-engineering-control-plane/client</code> | Harness Web Mission 工具卡片（仅浏览器端，无权限） |
| <code>dsh-engineering-control-plane/invariant</code> | 启动就绪与不变量诊断 |
| <code>dsh-engineering-control-plane/assurance-provider</code> | 可选的 Security Assurance Provider 契约 |

### 与 Security Assurance 联用

安装 <code>dsh-security-assurance</code> 后，Control Plane 会按精确的 Provider ID、版本和 <code>current-workspace</code> 绑定调用安全评估，并把 baseline HEAD、Git 状态指纹和逐字节产出变更指纹冻结进执行 Subject。安全评估结果只满足外部安全义务；最终 <code>APPROVED</code> 仍由 Control Plane 根据全部工程证据和 Reviewer 结果计算。

两个插件不共享 SQLite、可写 Evidence 目录、事务句柄或 Kernel 对象。

### 0.3.0 升级说明

0.3.0 将 Mission Store 升级至 SQLite Schema 3（单向迁移，0.2.2 无法打开 Schema 3 数据库）并更新了 `MissionStore.update` 契约，同时移除上游已删的 `@deepseek-ai/dsh-invariants` 依赖，全面适配 Harness `0.2.1` / `0.2.2`（`0.2.2+` 需 Node.js `>=24.9.0`）；双插件默认组合精确绑定 Security Assurance <code>0.1.0-rc.18</code>。若仍从 0.1.x 升级，请同时将投影缓存导入路径从 <code>dsh-engineering-control-plane/client</code> 改为 <code>dsh-engineering-control-plane/projection</code>（<code>./client</code> 仅供 Harness 加载 Web 工具卡片）。

### 当前边界

- 当前发布包面向 Harness <code>0.1.2-alpha.1</code>（主开发基线），并通过 <code>engines.dsh: "&gt;=0.1.2-alpha.1 &lt;0.3.0-0"</code> 与精确 <code>peerDependencies</code> 声明兼容 <code>0.1.2-alpha.2</code> 至 <code>0.1.2-rc.1</code>、<code>0.1.3-alpha.1</code>、<code>0.1.3-alpha.2</code>、<code>0.1.5-alpha.1</code>、<code>0.1.5-alpha.2</code>、<code>0.1.5-rc.1</code>、<code>0.1.5-rc.2</code>、<code>0.1.5-rc.3</code>、<code>0.1.7-alpha.2</code>、<code>0.1.7-rc.1</code>、<code>0.1.7-rc.2</code>、<code>0.2.0-rc.1</code>、<code>0.2.0-rc.2</code>、<code>0.2.1-rc.1</code> 至 <code>0.2.1-rc.5</code> 以及 <code>0.2.2-rc.1</code> 至 <code>0.2.2-rc.5</code>（其中 <code>0.2.2+</code> 需在 Node.js <code>>=24.9.0</code> 下运行）；该显式已验证集合由 Security Assurance 仓的 [Harness Compatibility](https://github.com/bailong-Hakuryu/dsh-security-assurance/actions/workflows/harness-compat.yml) 双插件矩阵验证，Harness 仍处于开发预览阶段。
- 默认验证配置面向 Node 项目的 <code>package.json</code> 脚本；其他构建系统需要在宿主 Profile 中替换完整的 repository/config 行。
- <code>projection</code> 是投影缓存，不是浏览器端 Mission Store；传输和 UI 由宿主集成。
- 在 Harness Web 中，六个 Mission 工具的调用显示为专用卡片：一行标题与摘要，配以状态、门禁和阻塞原因标签，展开后可查看分支、角色、保障结果、待决设计问题（选项、推荐答案与回复方式）和可执行操作。卡片只读取会话中已有的工具调用记录，不调用服务、不持有权限。
- 该插件负责工程治理，不等同于漏洞扫描器；安全评估由可选的 Security Assurance 插件负责。

### 开发与验证

~~~powershell
pnpm install
pnpm run lint
pnpm run typecheck
pnpm test
pnpm run build
pnpm pack:dry-run
pnpm pack:profile-smoke
pnpm release:check
~~~

当前 <code>main</code> 分支发布门禁覆盖 43 个测试文件、296 个测试，并包含静态检查、类型检查、构建、打包以及 fresh Harness Profile 安装与 Web 探针。公开 CI 在 Ubuntu、macOS 和 Windows 的 Node 22 与 Node 24 矩阵上重复该门禁。

设计依据和完整决策记录见：[CONTEXT.md](CONTEXT.md)、[docs/adr/](docs/adr/)、[docs/implementation-specification.md](docs/implementation-specification.md)。安全问题请参阅 [SECURITY.md](SECURITY.md)。

<details>
<summary>English</summary>

## What it is

<code>dsh-engineering-control-plane</code> is a governed engineering workflow plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It turns an implementation, fix, refactor, migration, or release-validation request into an auditable Mission with explicit policy, attempts, evidence, verification, and a deterministic Quality Gate.

## Mission at a glance

<p align="center">
  <img src="assets/control-plane-mission-flow.svg" alt="Engineering Control Plane Mission phases, evidence plane, Quality Gate, concurrency, and recovery boundaries" width="100%">
</p>

Each Mission advances through one ordered phase sequence. Digest-bound role output, verification, optional external assurance, and workspace evidence feed the deterministic Quality Gate; revision CAS and separate execution/write leases reject stale or conflicting mutation.

If an agent can change code but cannot answer who changed it, what was frozen beforehand, whether the evidence is complete, or why the result was released, that is an unauditable write operation. Control Plane fixes the boundary as <code>Mission → Evidence → Quality Gate → Receipt</code>.

## Highlights

- One non-terminal Mission per canonical worktree.
- Repository identity, branch, HEAD, and Effective Policy are frozen at start.
- Planner, Tester, and Reviewer are read-only; Developer cannot commit, switch branches, or rewrite history.
- Verification commands come from host-owned configuration.
- Only the deterministic Quality Gate can produce <code>APPROVED</code>.
- Missing, corrupt, truncated, or indeterminate evidence fails closed.
- External Assurance Subjects bind both Git state and a byte-exact baseline-to-produced-change fingerprint.
- Durable SQLite state, Evidence manifests, immutable Receipts, and versioned Snapshots.

## Three-minute install in Harness Web

Requires Node.js <code>^22.19.0 || >=24.9.0</code> (Harness <code>0.2.2+</code> requires Node.js <code>>=24.9.0</code>) and the DeepSeek Harness CLI:

1. Download the tarball from the matching Release.
2. Install it and inspect the composed profile with the commands below.
3. Start Harness Web from the Git repository you want to govern.

~~~powershell
dsh plugin --profile web add D:\Downloads\dsh-engineering-control-plane-0.3.0.tgz
dsh --profile web --dump-config
dsh web
~~~

Download the package from the [v0.3.0 Release](https://github.com/bailong-Hakuryu/dsh-engineering-control-plane/releases/tag/v0.3.0). Control Plane and Security Assurance can be installed independently or together in any order without mounting the removed legacy runtime-invariants package. The launcher working directory becomes <code>current-workspace</code>. Default checks run the repository's own <code>package.json</code> scripts: <code>test</code> is required (missing fails verification), while <code>typecheck</code> and <code>build</code> count only where defined. The package manager comes from the <code>packageManager</code> field, then the lockfile, else npm, and verification never installs first, so the repository's <code>postinstall</code> and other install hooks never run; install dependencies beforehand (ADR 0094).

Python/uv repositories can start from the packaged
[`profiles/erii-python.cordis.patch.example.yml`](profiles/erii-python.cordis.patch.example.yml).
It requires explicit <code>DSH_ERII_PYTHON</code>, an out-of-worktree
<code>DSH_ERII_TEMP_ROOT</code>, and a pre-warmed offline <code>UV_CACHE_DIR</code>; it preserves the complete ERII dogfood scope across tests,
secret scanning, Ruff, Compileall, inventory validation, and offline builds. Copy it into the target
Harness Profile and inspect <code>--dump-config</code>; it is an explicit host-policy example, not an
automatic replacement for other repositories.

## Invocation

Users can describe an engineering goal in natural language, or explicitly run:

~~~text
/mission Run release validation for the current repository; tests, typecheck, and build must pass.
~~~

Use “direct mode, do not create a Mission” when governance is intentionally not required. Nested Mission creation is rejected inside delegated Mission roles.

The package exposes <code>mission_start</code>, <code>mission_status</code>, <code>mission_resume</code>, <code>mission_cancel</code>, <code>mission_rework</code>, and <code>mission_decide</code>. Every mutation requires the exact revision returned by <code>mission_status</code>; stale control intent is rejected.

## Design decisions

New Missions use Protocol Version 2 (ADR 0096). Before planning, a read-only Planner design pass lists the choices the user must make, such as a change outside the stated objective. Each question has two to six options, a recommended answer, and a rationale. The Mission blocks with <code>design_decision_required</code> and releases its Write Lease. The model shows the questions in chat, and the user replies with the fixed grammar <code>D1=A D2=B</code>, or <code>accept all</code> / <code>全部接受</code> for every recommendation.

<code>mission_decide</code> accepts only a message the user sent in the current turn after the questions were asked. It rejects model-only answers, plugin-injected messages, delegated sessions, and arguments that differ from what the user wrote. Each answer is bound to the message ID and digest, the Mission revision, and the current Frontier digest, and can be used only once. Afterwards an independent design-completeness review may add missing questions. If the user made any decision, the user must also confirm Design Closure (<code>A</code> confirms, <code>B</code> revisits) before planning starts. Later Roles receive the answers as a binding contract, and the full record with its provenance becomes <code>design-closure</code> Evidence required by the Quality Gate.

Answers must match the complete human message actually claimed from the Harness Inbox in the current turn. Admission checks its insertion time, rather than its later conversation projection time. Answers queued before the question or before a partial resolution changed the revision, projections of canceled input or messages differing from the claimed input, direct conversation injection, and historical message replay are refused (ADR 0097). Pending user edits remain supported, while merely moving the same message never refreshes its age. Status and cards present every open question, option consequence, and recommendation rationale. A design review claiming completeness while reporting a blocking finding cannot enter planning.

If the workspace changes during the wait, the answers are recorded but the Mission stays blocked (<code>workspace_changed</code>) until <code>mission_resume</code> acknowledges the change. The <code>designBudgets</code> configuration defaults to 3 rounds, 5 questions per round, and 12 User Decisions in total. New deployments reject values above 64 rounds, 32 questions per round, or 512 User Decisions. Existing frozen Mission policies are preserved and their complete Frontiers remain visible. A Mission that exceeds its execution budget can only be cancelled; recommendations are never accepted automatically. Protocol Version 1 Missions keep their original flow.

Each Decision Message can be used once across the whole Mission Store: its consumption commits in the same transaction as the answer, and reuse for another Mission is refused without revealing that Mission (ADR 0098). A trusted presentation record and host Principal resolution remain unimplemented. Session provenance does not establish verified multi-user identity.

## Read-only doctor

~~~powershell
dsh-control-plane doctor --pretty
~~~

The doctor checks SQLite identity, schema, leases, Evidence references, digest bindings, and that Decision Message consumption records match every Design Ledger, without creating, repairing, migrating, clearing, or deleting state. Exit codes are <code>0</code> (pass), <code>1</code> (issue found), and <code>2</code> (invocation failure).

## Upgrading to 0.3.0

0.3.0 introduces a one-way SQLite schema 3 migration (unreadable by 0.2.2), updates the `MissionStore.update` contract, drops the removed upstream `@deepseek-ai/dsh-invariants` peer, and adds Harness `0.2.1` / `0.2.2` compatibility (`>=24.9.0` Node.js for `0.2.2+`). The default dual-plugin composition binds Security Assurance `0.1.0-rc.18` exactly. (Callers upgrading from 0.1.x must also import the projection cache from `dsh-engineering-control-plane/projection`, not `dsh-engineering-control-plane/client`.)

## Public entries

- <code>dsh-engineering-control-plane</code>: Cordis Service and Kernel contracts
- <code>dsh-engineering-control-plane/tools</code>: strict model tools
- <code>dsh-engineering-control-plane/projection</code>: browser-safe projection cache (formerly <code>/client</code>)
- <code>dsh-engineering-control-plane/client</code>: Harness Web Mission tool cards (browser-only, no authority). Calls to the six Mission tools render as one line of title and summary with status, gate, and blocked-reason chips, expandable into branch, roles, assurance outcomes, open design questions with their options, recommendation, and reply syntax, and available actions.
- <code>dsh-engineering-control-plane/invariant</code>: startup diagnostics
- <code>dsh-engineering-control-plane/assurance-provider</code>: optional Security Assurance contract

When Security Assurance is selected, the Control Plane freezes the baseline HEAD, Git-status fingerprint, and byte-exact produced-change fingerprint into the post-implementation execution Subject. The Provider can independently verify the exact Mission output without receiving a repository path.

The current package targets Harness <code>0.1.2-alpha.1</code> as its local development baseline and declares compatibility via <code>engines.dsh: "&gt;=0.1.2-alpha.1 &lt;0.3.0-0"</code> and exact <code>peerDependencies</code> covering <code>0.1.2-alpha.2</code> through <code>0.1.2-rc.1</code>, <code>0.1.3-alpha.1</code>, <code>0.1.3-alpha.2</code>, <code>0.1.5-alpha.1</code>, <code>0.1.5-alpha.2</code>, <code>0.1.5-rc.1</code>, <code>0.1.5-rc.2</code>, <code>0.1.5-rc.3</code>, <code>0.1.7-alpha.2</code>, <code>0.1.7-rc.1</code>, <code>0.1.7-rc.2</code>, <code>0.2.0-rc.1</code>, <code>0.2.0-rc.2</code>, <code>0.2.1-rc.1</code> through <code>0.2.1-rc.5</code>, and <code>0.2.2-rc.1</code> through <code>0.2.2-rc.5</code> (with Node.js <code>>=24.9.0</code> required for <code>0.2.2+</code>). The Security Assurance-owned [Harness Compatibility](https://github.com/bailong-Hakuryu/dsh-security-assurance/actions/workflows/harness-compat.yml) matrix verifies this closed set.

## Development

~~~powershell
pnpm install
pnpm run lint
pnpm run typecheck
pnpm test
pnpm run build
pnpm pack:dry-run
pnpm pack:profile-smoke
pnpm release:check
~~~

The current <code>main</code> branch gate covers 43 test files and 296 tests, plus linting, typecheck, build, packaging, a fresh Harness Profile installation, and a live Web probe. Public CI repeats the gate across Ubuntu, macOS, and Windows on Node 22 and Node 24. The [Harness Compatibility](https://github.com/bailong-Hakuryu/dsh-security-assurance/actions/workflows/harness-compat.yml) workflow also validates the dual-plugin matrix against the declared Harness versions. See [CONTEXT.md](CONTEXT.md), [docs/adr/](docs/adr/), and [SECURITY.md](SECURITY.md) for the domain model, decisions, and security policy.

</details>

## License

[MIT](LICENSE)
