# 发布流程 / Release procedure

> **0.9.1 已发布（2026-12-24，npm `latest`）**：发布提交 `82eb93eebdfc62cb6bf020c8cf419f692ecbe888`（annotated tag `v0.9.1`），publish run https://github.com/Aixineiar/dsh-session-archive/actions/runs/51542879485（`release.yml` OIDC Trusted Publisher，Sigstore logIndex `4575430323`）。npm `latest=0.9.1`，`dist.integrity` `sha512-7owzJVw2IEznf2hvFSE8+CrXACQawdogPlTi0kp2KoV5futX7EQVdAPY4M96WCjn2eJr18j6ZFXutd1GSivq1w==`，含 SLSA provenance v1 与 npm publish attestation v0.1（attestations 2 条）。GitHub Release `v0.9.1`（Latest）附件为 npm 同源 tarball 与 `.sha256`（sha256 `b3f2f249f3b6f467b950ab5cc055ce6da41951d49fefe028e84acb8a3f6ea648`）。注：本次 npm 接收后异步处理了约 2 分钟才在 registry 可查，属 npm 新处理流水线延迟。发布后本节与 CHANGELOG/README 按惯例以独立文档提交落盘，不移动 tag、不重发 npm。

> **0.9.0 已发布（2026-12-24，npm `latest`）**：0.9.0 已按 DSH 0.4.0-alpha.1 适配，并由发布提交 `8b2d91a`（annotated tag `v0.9.0`）通过 GitHub Actions 官方 OIDC Trusted Publisher（`release.yml`，publish run：https://github.com/Aixineiar/dsh-session-archive/actions/runs/51398239403）发布，带 npm provenance/attestations（npm publish attestation v0.1 与 SLSA provenance v1；`dist.attestations` 见 https://registry.npmjs.org/-/npm/v1/attestations/@aixineiar%2fdsh-session-archive@0.9.0 ）。npm `latest` 为 `0.9.0`，`dist.integrity` 为 `sha512-/kejCDLOgReoPxlO8rgJnhwPYBwlQ2rlIXy8FgpcZ8jP13sqV1TgZ810YbL6k+0cMPHJQs2KKK3c0EHYslwvAw==`；GitHub Release `v0.9.0` 的 tarball 从 npm `dist.tarball` 取得并核对 integrity，与 npm 发布物同源（sha256 `412791c01343c5c767baa82494bc394bbc1b8dd9720a3a7f9496de7f7207c4d9`）。0.9.0 只声明并实测 DSH 0.4.0-alpha.1（真实宿主核验使用临时 `DSH_HOME` / 临时 profile，不接触实时 profile）。
>
> **0.9.0 released (2026-12-24, npm `latest`):** 0.9.0 is adapted to DSH 0.4.0-alpha.1 and was published from release commit `8b2d91a` (annotated tag `v0.9.0`) through the official GitHub Actions OIDC Trusted Publisher (`release.yml`, publish run: https://github.com/Aixineiar/dsh-session-archive/actions/runs/51398239403) with npm provenance/attestations (npm publish attestation v0.1 and SLSA provenance v1; `dist.attestations` at https://registry.npmjs.org/-/npm/v1/attestations/@aixineiar%2fdsh-session-archive@0.9.0). npm `latest` is `0.9.0` and `dist.integrity` is `sha512-/kejCDLOgReoPxlO8rgJnhwPYBwlQ2rlIXy8FgpcZ8jP13sqV1TgZ810YbL6k+0cMPHJQs2KKK3c0EHYslwvAw==`; the GitHub Release `v0.9.0` tarball was fetched from npm `dist.tarball` and its integrity verified, so it is the same artifact published to npm (sha256 `412791c01343c5c767baa82494bc394bbc1b8dd9720a3a7f9496de7f7207c4d9`). 0.9.0 declares and was tested only on DSH 0.4.0-alpha.1 (real-host verification uses a temporary `DSH_HOME` / temporary profile and never the live profile).

> **历史状态（2026-12-20，0.8.2 发布当时）：0.8.2 已发布（当时 `latest`）。** 当时 npm `latest` 为 `0.8.2`；`0.8.1` 为上一发布（文档准确性修正补丁），`0.8.0` 为更早发布、仍可用，建议升级到 `0.8.2`。GitHub Releases 保留 `v0.8.0`、`v0.8.1` 与 `v0.8.2`；旧 `v0.7.0`/`v0.7.1` 的 Releases/assets、tags 与旧 Actions runs 已删除。当前新历史由根提交 `2f82543` 与其后的 0.8.1、0.8.2 提交组成；本地 `.git` 已重建、reflog/gc 已清，本地旧对象不可取。**但 GitHub 平台侧未引用的旧 commit 对象仍可能/实际保留，可按完整 SHA 通过 API/网页访问；普通 Git/API 无法物理清除，需 GitHub Support/平台保留策略。**
> npm 仍保留已 deprecated 的 `0.0.0-stage`（占位）与 `0.7.1`（坏包）：逐版本 unpublish 被 registry 以 E403（granular token/2FA 策略）拒绝，未绕过策略、未整包 unpublish。详见 [CHANGELOG](../CHANGELOG.md#081)。
> **以下 0.8.x 本地发布仅为历史事实，不构成后续版本可沿用的通道：** 0.8.0、0.8.1 与 0.8.2 实际均通过维护者的本地 npm 认证发布（`--provenance=false`），**未带 OIDC provenance/attestations**：`release.yml` 的 OIDC 尝试在 0.8.0 时签名 provenance 后于 registry `PUT` 收到 404（Trusted Publisher 未生效），未发布；0.8.1 未重试 OIDC；0.8.2 发布前 `npm trust list` 仍返回 403，未重试 OIDC，继续使用了本地认证；相关配置保留供未来生效后使用。**0.9.0 及所有后续版本必须走官方 OIDC Trusted Publisher 并带 provenance，不得沿用本地认证或无 provenance 发布。**
> 第 4–6 节是后续版本的发布手册；其中 0.8.x 的实际发布与验收记录仅为历史，不是后续版本可接受的核验口径或降级先例。未来外部发布仍须用户明确授权。
>
> **Historical status (2026-12-20, at the time of the 0.8.2 release): 0.8.2 was published (then `latest`).** At that time npm `latest` was `0.8.2`; `0.8.1` was the previous documentation-accuracy patch, `0.8.0` was the older release, both remained usable, and upgrading to `0.8.2` was recommended. GitHub Releases keeps `v0.8.0`, `v0.8.1` and `v0.8.2`; the old `v0.7.0`/`v0.7.1` Releases/assets, tags and old Actions runs were deleted. The current new history consists of root commit `2f82543` followed by the 0.8.1 and 0.8.2 commits; the local `.git` was rebuilt and reflogs/gc cleaned, so old objects cannot be resolved locally. **However, unreferenced old commit objects may still be retained (and were retained) on GitHub's platform and are accessible by full SHA through its API/web pages; ordinary Git/API cannot physically purge them; GitHub Support or the platform's retention policy is required.**
> npm still lists deprecated `0.0.0-stage` (placeholder) and `0.7.1` (broken): per-version unpublish was refused with E403 under npm's granular-token/2FA policy, which was not bypassed, and no whole-package unpublish was attempted. See [CHANGELOG](../CHANGELOG.md#081).
> **The following 0.8.x local publishes are history only and are not a channel later versions may reuse:** 0.8.0, 0.8.1 and 0.8.2 were all actually published with the maintainer's local npm authentication (`--provenance=false`) and **have no OIDC provenance/attestations**: the `release.yml` OIDC attempt for 0.8.0 signed provenance but the registry returned 404 on `PUT` (trusted publisher not effective) and published nothing; 0.8.1 did not retry OIDC; before 0.8.2 `npm trust list` still returned 403, so OIDC was not retried and the existing local authentication was used. The configuration remains for future use once effective. **0.9.0 and every later version must publish through the official OIDC Trusted Publisher with provenance; local authentication or a publish without provenance is not a fallback.**
> Sections 4–6 are the playbook for later releases; the actual 0.8.x publish and verification records are historical only and are neither an acceptable verification standard nor a fallback precedent for later versions. Future external releases still need explicit user authorization.

## 1. 发布前必须满足 / Preconditions

1. 用户已明确授权**具体版本**的发布，以及所需的提交/推送/打标签动作；授权范围与时间记录在修复轮治理文档中。
2. 技术修复已冻结：`npm run verify` 通过（全部测试、`client.js` 可复现、零依赖格式/语法门），`test/remediation-release.test.js` 通过。
3. `package.json` 的 `version`、`CHANGELOG.md` 最上面的发布标题（`## <version>`）、`v<version>` 标签三处一致。
4. 发布提交上的标签 `v<version>` 指向该提交的 `HEAD`；`scripts/check-release.mjs --release` 会强制检查（标签不存在或不在 HEAD 就失败）。
5. npm 发布通道可用：**任何版本都必须**走官方 Trusted Publisher/OIDC 并带 provenance（见第 4 节，runner 为 GitHub 托管、工作流 `.github/workflows/release.yml`）；不得使用 `--provenance=false`、本地无 provenance 发布或版本豁免。Trusted Publisher 尚未配置或 OIDC 发布失败时停止发布，由用户按第 4 节完成交互式 2FA 配置后重试。
6. 已确认 `.code-review/`、`tmp/`、`.env*`、`*.tgz` 不进包也不提交；发布门会拒绝这些路径。

## 2. 版本与变更记录规则 / Version and changelog rules

- 一次对外发布对应 `package.json` 的 `version` 与 `CHANGELOG.md` 的一个 `## x.y.z` 章节；最上面的发布章节必须等于当前版本。
- 未发布内容不能写成已发布；发布前章节保持“本地发布准备（待发布）”，发布后再改为“已发布”并填写实际发布日。**0.8.0 与 0.8.1 已于 2026-12-18 发布；0.8.2 已于 2026-12-20 发布；0.9.0 已于 2026-12-24 发布。**
- 补记历史允许：`## 0.7.1` 在 0.8.0 发布期间补写，并如实区分发布当时的 GitHub `v0.7.1`（`e7f3ea7`，已含 scoped id 修复）与 npm 0.7.1（由 `05404e2` 构建的坏包）。旧 GitHub 标签/Release 与旧 refs 已在 0.8.0 发布时删除，本地旧对象已清除；但 GitHub 服务端可能仍保留未引用的旧 commit 对象并可按完整 SHA 访问（见顶部说明）；npm 0.7.1 仍存在且已 deprecated。
- 不重写 npm 已发布 tarball 的内容；问题版本用 `npm deprecate` 指向修复版本，或发布新的补丁版本。Git 历史/标签/Release 的清理只能在用户明确授权下进行（0.8.0 发布时已获授权，删除了旧 tags/Releases 并重写 refs 与本地历史；GitHub 服务端未引用对象的保留限制见顶部）。
- 0.8.0 已收拢原“未发布”的检索/预览移除（功能变更）以及本轮审计修复；0.8.1 为文档准确性修正补丁（无功能变更），两版本发布日期均为 2026-12-18；0.8.2 于 2026-12-20 发布，恢复使用 DSH 原生 UI 组件为主控件并在 `dsh.client.external` 声明原生原语模块。0.9.0 于 2026-12-24 发布，适配 DSH 0.4.0-alpha.1，为当前 `latest`；0.8.2 为上一发布。

## 3. 本地预检（不联网、不写仓库）/ Local preflight

在仓库根目录执行（可重复；默认只写系统临时目录并自动清理）：

```sh
npm run verify
#   node --test
#   node scripts/build-client.mjs --check
#   node scripts/check-format.mjs

npm run check:release
#   = node scripts/check-release.mjs
#   npm pack --json --ignore-scripts 到系统临时目录 → 解包真实 tarball → 校验后删除临时目录
```

`scripts/check-release.mjs` 检查：

- `package.json` 的发布元数据：scoped name、semver、`repository`/`homepage`/`bugs`、`exports`、`dsh.bundle.patch`、`dsh.client.platform`、`dsh.client.inject`、`dsh.client.external`（必须声明 `@deepseek-ai/dsh-client-ui-primitives` 以加载 DSH 原生 UI 组件；不得声明 `@deepseek-ai/dsh-client-store`，客户端继续使用本地快照 store）、`engines`、peers、`publishConfig.access=public` 与 `provenance=true`。
- `CHANGELOG.md` 最上面的发布标题等于 `package.json` 版本，且该版本只出现一次。
- 真实 tarball：文件清单与 `files` allowlist 推导出的期望集合**完全一致**；缺文件或夹带 `.code-review/`、`.env*`、`tmp/`、`*.tgz`、`test/`、`node_modules/`、旧截图等都会失败。
- tarball 内的 `package.json` 关键字段与工作树一致；`README.md`、`CHANGELOG.md`、`LICENSE`、`cordis.patch.yml`、`icon.svg`、两个 locale、`index.js`、`client.js`、`lib/*.js`、`src/client/*`、`scripts/build-client.mjs`、`docs/*.md` 均在包内。`scripts/check-*.mjs` 是仓库开发/发布门工具，不随用户 tarball 分发（`files` 只列 `scripts/build-client.mjs`）。
- tarball 内 `package/client.js` 与工作树 `client.js` 逐字节一致（防止打包旧生成物）。
- `client.js` 是构建器生成的脚本；`window.__ModuleLoader__.load({...})` 的 `id` 等于 `package.json` 的 `name`（`@aixineiar/dsh-session-archive`），整段脚本被 `{ ... }` 块包裹（旧 0.7.1 的裸顶层 `const MODULE_SRC` 会失败）。

其他有用的只读/低副作用命令：

```sh
node scripts/check-release.mjs --json                       # 机器可读摘要
node scripts/check-release.mjs --tarball <some.tgz>         # 检查已有 tarball（仍按当前包允许清单比对）
node scripts/check-release.mjs --release                    # 额外要求 v<version> 标签存在且指向 HEAD
node scripts/check-release.mjs --pack-dir <临时目录>         # 在指定目录保留已校验的 tarball（.gitignore 已忽略 *.tgz 与 /tmp/）
```

`check-release.mjs` **不会**执行 commit/push/tag/publish；默认模式不会在仓库留下 `.tgz`。`npm pack` 使用 `--ignore-scripts`，不运行发布脚本。

## 4. npm Trusted Publishing（OIDC）配置 / one-time npm setup

参考 npm 官方文档：<https://docs.npmjs.com/trusted-publishers>（2026-12 核对；需要 npm CLI ≥ 11.5.1、Node ≥ 22.14，`.github/workflows/release.yml` 已安装 `npm@^11.5.1`）。

> **2026-12-24 实测的账号侧前置条件**：`npm trust`（npm ≥ 11.15.0）要求账号已启用 2FA，且**不接受开启 Bypass 2FA 的 Granular Access Token**（legacy basic auth 也不支持）；这类 token 调用 `npm trust list`、`npm trust github`、`npm profile get` 都会被 registry 以 E403 拒绝（`Granular access tokens that bypass two-factor authentication may not perform this action`）。本机当前 npm 登录正是这种 GAT，因此配置 Trusted Publisher 必须由用户本人在 npmjs.com 网页或浏览器交互式 2FA 会话中完成（见下）；该 403 不代表“未配置 Trusted Publisher”，也不能用来证明包权限不足。

在 npmjs.com → 包 `@aixineiar/dsh-session-archive` → Settings → Trusted publishing 添加 GitHub Actions：

| 字段 | 值 |
|---|---|
| Organization or user | `Aixineiar` |
| Repository | `dsh-session-archive` |
| Workflow filename | `release.yml`（只填文件名，含 `.yml`） |
| Environment name | 留空（工作流未使用 GitHub Environment） |
| Allowed actions | 勾选允许直接 `npm publish`（`npm stage publish` 默认允许；本流程用直接发布） |

- 该配置应临近发布时创建：npm 规定新建的 trusted publisher 要在 2 天内完成首次成功发布，否则失效（需删除重建）。
- 工作流用 `permissions: id-token: write` + `npm publish <已校验 tarball> --provenance --access public`，由 OIDC 换取短期凭据；**不需要** `NPM_TOKEN` secret，也不要把任何 token 写入仓库。
- **不设 token/本地发布回退**：OIDC 未配置成功或发布失败时停止发布；不得使用 `--provenance=false`、本地无 provenance 发布或版本豁免。
- **CLI 方式（需交互式 2FA）**：由用户先执行 `npm login --auth-type=web` 完成网页登录与 2FA（会替换 `~/.npmrc` 中现有 `_authToken`；如需保留原 token 请先自行备份），再执行
  `npm trust github @aixineiar/dsh-session-archive --file release.yml --repo Aixineiar/dsh-session-archive --allow-publish --yes`
  并按提示在浏览器完成 2FA；成功后用 `npm trust list @aixineiar/dsh-session-archive --json` 核对 repo、workflow 文件名、environment（应为空）与 permissions（应允许 publish）。
- `package.json` 的 `repository.url` 必须与 GitHub 仓库完全一致（`git+https://github.com/Aixineiar/dsh-session-archive.git`）；Trusted Publishing 会校验它。

## 5. 授权后的外部发布步骤 / Steps after explicit authorization

> 以下步骤是发布手册；**0.8.0 与 0.8.1 已于 2026-12-18 按用户授权执行**（旧 GitHub 清理、历史重写、npm 发布与 GitHub Release；0.8.1 为文档修正补丁，追加为根提交 `2f82543` 之后的普通 commit）；**0.8.2 已于 2026-12-20 按用户明确授权提交、推送并发布**（恢复原生 UI 主控件，作为 0.8.1 之后的普通 commit，不重写历史、不删除旧发布）；**0.9.0 已于 2026-12-24 按用户明确授权提交、推送，并通过官方 OIDC Trusted Publisher 发布**（见步骤 9）。后续每次发布仍须重新取得用户明确授权，并保存证据（命令输出/链接/截图）。

1. **冻结与检查**：确认 `npm run verify`、`npm run check:release` 均绿；审阅 `git diff` 与 `git status`，确保不含 `.code-review/`、临时文件、凭据；确认 `CHANGELOG.md` 的当前版本章节已标明实际发布日期（未发布时才保留“本地发布准备（待发布）”）。
2. **提交并合并**：在用户授权范围内 commit 到发布分支（需要推送授权时再 push）。不属于本轮修复动作。
3. **打标签**：`git tag -a v<version> -m "v<version>"`（0.8.2 为 `v0.8.2`），确保标签指向第 2 步的发布提交（需授权才 push tag）。
4. **配置 Trusted Publisher**：按第 4 节在 npm 包设置中保存（如尚未配置）。
5. **手动触发工作流**（先按第 4 节完成 Trusted Publisher 配置）：GitHub → Actions → `release` → Run workflow，选择发布提交（`main` 的发布提交或对应版本标签均可；工作流用 git 检查 `v<version>` 标签是否在 `HEAD`）。
   - 第一次 `confirm` 填 `dry-run`：只跑 `npm run verify`、版本/CHANGELOG/标签/真实 tarball 门，日志显示 “Preflight passed. Nothing was published.”。
   - 确认 preflight 绿且授权有效后，再以 `confirm=publish` 触发；该次会运行相同的门，然后 `npm publish "./${tarballs[0]}" --provenance --access public`。
   - 若 Trusted Publisher 未生效或 OIDC 发布失败：不要降级到 `--provenance=false` 或本地无 provenance 发布，也不要盲目重跑；先按第 4 节核对并完成交互式 2FA 配置（仓库/文件名/无 environment/允许 direct publish）、`id-token: write`、`repository.url` 与配置的 2 天有效期，修复后再由用户在授权范围内重试。
   - 工作流**不会**被 push 或 tag 自动触发；`permissions` 只有 `contents: read` 与 `id-token: write`；不使用任何写入型 secret。
6. **只读核验发布结果**（不是再次发布）：
   - `npm view @aixineiar/dsh-session-archive@<version> version dist.integrity dist.attestations dist-tags --json`
   - 从 registry 下载该版本 tarball 到临时目录并解包，确认 `package/client.js` 的 `id` 为 `@aixineiar/dsh-session-archive` 且有 `{ ... }` 块包裹；本仓库的 `node scripts/check-release.mjs --tarball <该 tgz>` 在源码与发布物一致时可用于交叉核对（注意它按当前工作树 allowlist 比对）。
   - 在**干净临时 DSH_HOME/profile** 用当前验证基线 **DSH 0.4.0-alpha.1** 安装该 tarball/版本，验证 boot 行 active、设置页与会话菜单可见（TK-1 验收）；`engines.dsh` 为 `^0.4.0-alpha.1`，0.9.0 只在该版本上实测。DSH 0.3.0-rc.4 仅为 0.8.x 的历史验证基线，不再适用于当前或后续版本。绝不能使用用户真实 profile/session 做夹具。仓库内的真实宿主 / SQLite 冒烟测试为 opt-in、默认 skip，需要 `DSH_REAL_HOST_SMOKE=1`、`DSH_REAL_NODE`（Node/Electron 可执行文件）与 `DSH_REAL_CLI`（`@deepseek-ai/dsh/lib/bin.js`，可位于 `app.asar` 内）；真实宿主测试可用 `DSH_REAL_PLUGIN=<已打包 tarball>` 直接测发布物；未设置时 skip **不算**通过。
   - 验证 `latest` dist-tag 指向当前版本。**任何版本（0.9.0 及所有后续版本）都必须带 provenance**：必须由官方 OIDC Trusted Publisher 发布并生成 provenance/attestations，在发布记录中记录实际 `dist.attestations` 与来源证据（如 workflow run 链接、发布日志）；未带即视为发布通道失败并停止发布，不得把无 provenance 当作可接受结果、降级为本地无 provenance 发布或写成已生成。
7. **0.8.0 / 0.8.1 / 0.8.2 的实际清理与发布结果**：
   - GitHub（2026-12-18 清理）：删除了旧 Releases `v0.7.0`/`v0.7.1`（含 assets）、旧 tags `v0.7.0`/`v0.7.1` 与 7 条旧 Actions runs；`main` 重写为根提交 `2f82543`（0.8.0），随后追加 0.8.1 的普通修正提交（`693fa96`）。0.8.2 于 2026-12-20 追加为第三个提交，不打乱既有历史；当前 Releases 为 `v0.8.0`（更早）、`v0.8.1`（上一发布）与 `v0.8.2`（Latest）。Actions 仅保留新历史成功 runs。
   - **GitHub 平台对象保留限制**：本地 `.git` 已重建、reflog/gc 已清，本地旧对象不可取；远端 refs/tags/Releases/Actions runs 不再引用旧历史。但 GitHub 服务端仍可能/实际保留未引用的旧 commit 对象，可按完整 SHA 通过 API/网页访问（实测 `e7f3ea7` 等仍返回 200）；普通 Git/API 不能物理清除，需 GitHub Support/平台保留策略。不要写成已彻底删除服务端旧对象。
   - npm：逐版本 unpublish `0.7.1` 与 `0.0.0-stage` 均被 registry 以 `E403 Granular access tokens that bypass two-factor authentication may not perform this action.` 拒绝。未绕过策略、未整包 unpublish、未对最后版本使用 `--force`；两版本保留并已 `npm deprecate`：`0.7.1` 标记为坏包并提示升级；`0.0.0-stage` 标记为预发布占位、勿安装、请用新版本。0.8.2 发布后 npm 版本列表为 `0.0.0-stage`（deprecated）、`0.7.1`（deprecated）、`0.8.0`（更早）、`0.8.1`（上一发布）、`0.8.2`（latest）。
   - 实际发布（仅历史，不适用于 0.9.0 及后续版本）：`release.yml` 的 OIDC 尝试（0.8.0 时）在 registry `PUT` 返回 404（Trusted Publisher 未生效）未发布任何版本；0.8.0、0.8.1 与 0.8.2 均由本地 npm 认证以 `--provenance=false` 发布，**无 OIDC provenance/attestations**；0.8.1 与 0.8.2 未重试 OIDC（0.8.2 发布前 `npm trust list` 仍返回 403）。`package.json` 与 workflow 的 provenance 配置保留。
   - GitHub Release `v0.8.0`、`v0.8.1` 与 `v0.8.2`（Latest）均为正式发布；附件使用与各自 npm 发布物同内容的 tarball（并附 sha256）；0.8.2 详情见 CHANGELOG。
   - README/CHANGELOG/本文档已更新为 0.8.2 已发布终态（0.8.1 为上一发布、0.8.0 为更早发布，仍可用）；旧 npm 版本不能删除，只能保留并 deprecated。
8. **失败处理**：preflight 或 publish 失败时不要盲目重跑。若 tarball 已在 npm 可见但有问题，停止扩散并发布补丁版本或 `npm deprecate`；绝不改写已发布 tag/tarball。
9. **0.9.0 的实际发布记录（2026-12-24）**：
   - 发布提交 `8b2d91a8df9d665854a8869dd93f11c200cf68c1`（`main`，annotated tag `v0.9.0`，tag 对象 `c966bc8cf826571dd718a09cb0ad9f9501c0b4d0`）；`main` 直接推送成功（未遇分支保护）。
   - dry-run：run `51398001612`（https://github.com/Aixineiar/dsh-session-archive/actions/runs/51398001612）成功，日志含 `Preflight passed. Nothing was published.`；随后 npm 0.9.0 仍为 404、`latest` 仍为 0.8.2。
   - publish：run `51398239403`（https://github.com/Aixineiar/dsh-session-archive/actions/runs/51398239403）成功；日志含 `Signed provenance statement with source and build information from GitHub Actions` 与 Sigstore transparency log（https://search.sigstore.dev/?logIndex=4568820876）。
   - npm：`latest=0.9.0`；`dist.integrity` 为 `sha512-/kejCDLOgReoPxlO8rgJnhwPYBwlQ2rlIXy8FgpcZ8jP13sqV1TgZ810YbL6k+0cMPHJQs2KKK3c0EHYslwvAw==`；`dist.attestations` 含 npm publish attestation v0.1（`https://github.com/npm/attestation/tree/main/specs/publish/v0.1`）与 SLSA provenance v1（`https://slsa.dev/provenance/v1`），URL 为 `https://registry.npmjs.org/-/npm/v1/attestations/@aixineiar%2fdsh-session-archive@0.9.0`；`dist.tarball` 为 `https://registry.npmjs.org/@aixineiar/dsh-session-archive/-/dsh-session-archive-0.9.0.tgz`。
   - GitHub Release `v0.9.0`（标题 `dsh-session-archive v0.9.0`）的 tarball 与 `.tgz.sha256` 取自 npm `dist.tarball`（该次 run 无 artifact）并核对 integrity；tarball sha256 为 `412791c01343c5c767baa82494bc394bbc1b8dd9720a3a7f9496de7f7207c4d9`，与 npm 发布物字节同源。
   - 发布后按 §2 将 CHANGELOG/README/本文档的 0.9.0 状态更新为“已发布”（文档提交位于 `v0.9.0` tag 之后，不移动 tag、不替换 Release 资产、不重发 npm）；因此 npm 0.9.0 tarball 内的 README/CHANGELOG 仍是发布前冻结的“本地发布准备（待发布）”文本，仓库 `main` 上的文档为已发布终态。

## 6. P0 关闭口径 / Definition of done for T-Plugin-#1

以下清单用于后续版本（0.9.0 起）的发布验收；0.8.0 / 0.8.1 / 0.8.2 发布后按当时证据核对 T-Plugin-#1 的结果仅作为历史记录列在最后，其中未带 provenance 的部分不构成后续版本可接受的结果或降级先例：

- npm 上存在修复版（0.8.0 或经确认的后续版本），其 `package/client.js` 的模块 id 等于包名且块包裹正确；
- 干净临时 profile 的真实 DSH 0.4.0-alpha.1（当前验证基线；DSH 0.3.0-rc.4 仅为 0.8.x 历史记录，不再适用）安装冒烟显示 boot 行 active、设置页/菜单可见；
- `latest` 指向修复版；
- **任何版本都必须带 provenance**：必须由官方 OIDC Trusted Publisher 发布，并在发布记录中记录实际的 `dist.attestations` 与来源证据（如 workflow run 链接/发布日志）；若未带 provenance/attestations，则视为发布失败并停止发布，不得把无 provenance 当作可接受结果，也不得改用 `--provenance=false` 或本地无 provenance 发布；
- **历史记录（仅历史，不适用于 0.9.0 及后续版本）**：0.8.0 / 0.8.1 / 0.8.2 的实际情况为 `latest` 指向 0.8.2；三版本均为本地 npm 认证发布，**未带 provenance/attestations**（见第 5 节步骤 7），不满足现行发布口径。
- 0.7.1 已被 `npm deprecate` 或文档明确标记为坏包（0.8.0 发布时已对 0.7.1 与 0.0.0-stage 执行 deprecate；它们仍保留在 npm 版本列表中）。
