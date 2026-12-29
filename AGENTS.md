# koishi-plugin-gotify-push 开发约束

> 面向 AI 助手与开发者的仓库约束。改动前先读本文档；与本文件冲突的做法需要先改文档再改代码。

## 仓库与包信息

- **npm 包**: `koishi-plugin-gotify-push`（无 scope）
- **默认分支**: `master`
- **构建**: `npm run build`（tsc 服务端）+ `npm run build:client`（`koishi-console build .`，二进制来自 peerDependencies 的 @koishijs/plugin-console，`npm ci` 自动装 peer）
- **测试**: `npm test`（Jest，发版前必须全绿）

## 分支与提交规范

- 功能走 `feat/*`、修复走 `fix/*` 分支，`--no-ff` 合并回 `master`；merge commit 描述分支内容。
- Conventional Commits（feat/fix/chore/docs/ci），**版本号写进 commit message**。
- 不主动 bump 版本或提交推送，仅在用户明确要求时执行。

## 发布流程（npm Trusted Publishing / OIDC）

发布由 GitHub Actions（`.github/workflows/publish.yml`）全自动完成：**无 npm token、无 2FA 交互**。

```bash
# 1. bump package.json 版本
# 2. 提交（版本号写进 message）
git commit -m "feat: ... (X.Y.Z)"
# 3. 打 tag（必须与 package.json version 一致，v 前缀，不一致 CI 直接失败）
git tag vX.Y.Z
# 4. 推送（含 tag）
git push origin master --tags
```

CI 链路：npm 钉 11.15.0（支持 OIDC 且兼容 node 24）→ 校验 tag==package.json → `npm ci` → `npm publish`（prepack 自动构建服务端+客户端）。

### 发布约束（重要）

- **workflow 文件名与 npmjs.com 绑定强绑定**：包 Settings → Trusted publishing 绑定 `Anyuluo996/koishi-plugin-gotify-push` + `publish.yml`（区分大小写）。改 workflow 文件名必须同步改 npmjs.com 绑定，否则 registry 报「OIDC token exchange error - package not found」。
- **禁止长期 npm token 发布**：npm 新政 2027-02-28 起 bypass-2FA token 直接发布关停；仓库无 `secrets.NPM_TOKEN`，不要加回。
- **`npm ci` 必须有 `package-lock.json`**：依赖变更后需重新生成。注意本仓库位于 yakumo 工作区内，**直接在仓库目录跑 `npm install --package-lock-only` 会被上层 workspaces 吞掉**（"up to date" 不写文件）——须把 package.json 拷到工作区外的中性目录生成，再拷回提交。
- **发版前测试全绿**（`npm test`）。

### 发布失败排障

- Publish 步骤加 `--loglevel verbose` 看 OIDC 交换日志（npm 源码 `lib/utils/oidc.js`）。
- `ENEEDAUTH` = OIDC 未触发/交换失败；`EOTP`/`E404` = 有 token 抢占（查 NODE_AUTH_TOKEN 残留）。
- **应急兜底**：本地 `npm publish --registry=https://registry.npmjs.org --proxy=null --https-proxy=null`（.npmrc 有失效代理，必须带 `--proxy=null --https-proxy=null`）会因账号 2FA（passkey）遇 EOTP；改走 `npm stage publish`（同参数，无需 2FA），随后在 npmjs.com Staged Packages 点 Approve（通行密钥）。

### 容器部署（与发版解耦）

内网容器部署走 tarball 替换：`npm pack` → 上传 → 解包替换容器内 `node_modules/<pkg>`（替换前备份）→ 重启容器。具体主机与容器名为内部运维约定，不入公网文档。
