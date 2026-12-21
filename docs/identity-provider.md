# 身份契约（IdentityProvider）

本文件说明「独立站」与「rdfz 集成仓」共用的身份抽象。两个仓库的这份文件内容一致。

## 为什么要抽这一层

错题本的全部业务（台账、批改、费曼、题库、导出、复习计划）只依赖一件事：**当前请求对应的 `user_id` 是谁**。

身份怎么来，两个部署环境完全不同：

| 部署形态 | 身份来源 | 凭证 |
|---|---|---|
| 独立站 | 自建账号（邮箱 + 密码） | Bearer access token（JWT） |
| rdfz 集成 | 宿主课件运行时注入 student 上下文 | 无自建令牌，随宿主会话 |

如果不抽这一层，两条线就得各维护一套业务代码。抽出后，业务代码零改动。

## 契约

```ts
// apps/server/src/identity.ts
export interface IdentityProvider {
  readonly name: string
  resolve(req: FastifyRequest): PublicUser | null
}
```

约定：

1. **只做解析，不做拒绝**。解析不出就返回 `null`，由 `requireUser()` 统一转 `401 UNAUTHORIZED`。
2. **不得抛异常**。令牌损坏、宿主上下文缺失都属于「解析不出」，返回 `null`。
3. **不得有副作用**。不写库、不刷 token、不改 `token_version`。
4. **必须在启动时注册**。未注册时 `identityProvider()` 抛错，服务应启动失败而不是以匿名身份运行。

## 注册方式

```ts
// 独立站：apps/server/src/auth.ts 末尾
setIdentityProvider(jwtIdentityProvider)

// rdfz 集成仓：apps/server/src/auth.ts 末尾
setIdentityProvider(hostIdentityProvider)
```

## 两个实现

### JwtIdentityProvider（独立站）

`apps/server/src/identity/jwt.ts`

- 只接受 `Authorization: Bearer <access>`；
- 校验三项：`typ === 'access'`、`sub` 是字符串、`tv === repo.tokenVersion(sub)`；
- `tv` 不一致说明已退出登录或被强制下线，直接返回 `null`；
- 用户不存在返回 `null`。

### HostIdentityProvider（rdfz 集成）

`apps/server/src/identity/host.ts`

- 从宿主 `AsyncLocalStorage` 上下文取 `context.student`；
- `user_id` 由 `kind + schoolId + studentId` 拼接，**不按邮箱或姓名认领旧数据**；
- 缺少 student 或 dataScope 返回 `null`；
- 访客（`kind === 'guest'`）同样给独立命名空间。

## 验收

两个仓库都必须通过同一份契约测试：

```bash
DATA_DIR=.qa/identity PROVIDER_MODE=mock pnpm exec tsx scripts/qa-identity.ts
```

覆盖项：provider 已注册、默认实现正确、无凭证 → null、非 Bearer → null、损坏令牌 → null、refresh 令牌不能当 access、有效令牌 → 同一用户、logout 后失效、provider 可替换。

**注意**：契约测试里的 `JwtIdentityProvider` 断言只适用于独立站。rdfz 集成仓跑这条脚本时，只保留「注册 / 可替换 / 宿主实现」三组，JWT 组会被自动跳过（脚本内按 `provider.name` 分支）。

## 账号层与档案层（V0.9.5 多档案）

- **账号层（`requireAccount` / 原 `requireUser`）**：`IdentityProvider.resolve(req)` 返回账号身份 `user_id = account_id`；用于登录、注册、刷新、退出、协议、模型设置、档案管理（`/api/profiles*`）与 `?all=1` 全账号导出。`routes/auth.ts`、`routes/profiles.ts` 永远是账号级，**忽略 `X-Profile-Id`**。
- **档案层（`requireOwner`，`apps/server/src/owner.ts`）**：在账号身份基础上解析学习档案并返回 `OwnerPrincipal`：
  - 无 `X-Profile-Id` → 默认档案（`profile_id = owner_id = account_id`，旧账号惰性 `ensureDefaultProfile`，旧客户端/旧脚本零迁移）；
  - 有 `X-Profile-Id` → 必须归属当前账号且未归档，否则统一 `404 PROFILE_NOT_FOUND`（不区分原因、不回退默认档案继续写）；
  - 业务数据（图库/识别/确认/定位/批改/台账/复习/费曼/PDF/导出当前档案）一律使用 `OwnerPrincipal.user_id`（= 档案 `owner_id`）作为 `owner_id` 隔离；`display_name` 为档案名（PDF 封面/导出展示）；`account_id` 只用于账号级逻辑（模型配额、PDF 配额、公共题池 `user_questions.owner_id`）。
- 多档案的档案创建/归档/恢复与名称校验在 `apps/server/src/profiles.ts`，存储见 `store/db.ts` 的 `LearnerProfileRec`（`empty()` 中 `profiles: []`）。身份契约 `IdentityProvider` 与 `X-Profile-Id` 相互独立：切换档案不需要换 token，也不会修改 JWT 内容。
