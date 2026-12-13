<!-- RDFZ lesson integration -->
# 本仓库的实际接入方式

保留 class 模式，使用服务构建：根目录 package.json 的 build 先编译 Vite 前端和 TypeScript 后端，再由 scripts/build-release.mjs 组装发布包。没有可免构建发布的 HTML 成品；apps/web/index.html 引用了 TSX。前端产物为 apps/web/dist，服务入口为 build/server/entry.mjs。依赖声明和锁文件不变。SDK 原件由平台提供，组装时复制到服务包 runtime.cjs，不修改 SDK。发布包包含依赖、编译模块、题库、协议和样本，脱离源码目录运行。

本次修复发布依赖链接。原候选已执行 pnpm deploy，但 fs.cpSync 默认处理符号链接时把链接目标变成临时部署目录的绝对路径，删除临时目录后目标失效。现在仍通过 pnpm deploy --prod 收集生产依赖，逐个核对部署链接的直接目标和最终目标均在部署目录内，将链接文本规范为相对路径，再以 verbatimSymlinks 原样复制到服务包。删除临时目录后遍历服务包全部链接，拒绝绝对、越界或失效链接。遍历只读取符号链接，不递归跟随链接，避免包间循环依赖导致无限递归。没有复制 monorepo 根 node_modules，没有变更依赖或锁文件。

本轮完成源码核对，没有执行安装、仓库脚本、构建、测试或浏览器验证。上一候选平台已进入产物结构检查，本次不能据此宣称修复后构建、冷启动或健康检查已通过；这些检查由平台实际执行。

## 教师入口与权限

普通课件页 `/lesson/<id>`（含作者打开与预览）只提供学生/匿名视图，不会注入 `context.teacher`。教师查看全班结果与判分必须从平台的「查看作答/结果」入口 `/lesson/<id>/results` 打开。平台选班后挂载 `/_teacher/<classId>/`，共享模式使用 `/_teacher/_shared/`；请求必须保留该前缀。class 模式要求学校已建班并设置本课件使用班级。

本仓库没有全班结果或教师判分页面，本次不新建后台、结果按钮或虚构结果。保留已有题库管理 API，权限改为每次请求的 `context.teacher`，不再接受 ADMIN_TOKEN。不能把学生身份、学号/手机号白名单、邮箱、JWT、环境变量或请求体字段当作教师权限，也禁止添加学生端身份诊断按钮。后续若增加全班查看或判分界面，必须在上述教师入口内实现并由服务端校验当前教师的班级范围。

## 学生登录与数据边界

前端入口为 apps/web/src/main.tsx；会话与身份消息在 apps/web/src/lib/api.ts 中处理。模块先注册消息监听，再由页面读取课件自己的 `/api/auth/me`。监听同时核验父窗口来源和同源 origin；身份快照按完整字段值去重。首次快照同步会话；切换学生、班级、分组或退出时取消旧 API 请求，丢弃旧响应并卸载旧身份的页面状态，再重新读取服务端会话。不会刷新 iframe，也不会在收到快照后打开登录框。

页面启动、刷新、读进度、会话失败及取消登录都不主动弹登录框。显式登录函数为 `requestStudentLogin()`，只在用户点击「学生登录」、切换/退出，或者未登录的主动写操作被服务端拒绝时调用。示例：从 `./lib/api` 导入 `requestStudentLogin`，将按钮的 onClick 设置为该函数。函数通过当前 frameElement 派发 `rdfz:lesson-identity`，一次点击只派发一次。关闭选择框不重置当前身份。需要重新确认身份时通过宿主快照使会话缓存失效后调用 `restoreSession()`；实际业务仍以服务端 context 为准。

匿名用户可以浏览登录说明、知识脉络和公开题库；匿名请求不初始化业务数据库，不读取或写入个人记录，也没有模型权限。本机匿名草稿与服务端已登录记录隔离，不自动认领。本次不创建本地草稿同步功能，不宣称本机数据已同步。

后端入口 apps/server/src/index.ts 仅在收到带有效身份及 dataScope 的业务请求后，按宿主 `context.dataScope.dataRoot` 创建业务进程。每个 dataRoot 复用一个初始化 promise 和业务进程；不同班级的 FileStore、题库导入缓存、PDF 队列及目录分属不同进程。原 Repo 的构造发生在该进程启动后，不发生在健康检查或匿名读取中。业务进程逐次从 AsyncLocalStorage 取得当前请求 context，不缓存初始化学生或教师。进程断开或退出时取消请求、关闭服务与 Repo，并由原 Repo 的退出处理释放目录锁。

worker.ts 的身份提供器用平台 schoolId、kind 和 studentId 的组合产生稳定业务所有者 ID，保留 student/guest 区分；不按姓名或邮箱匹配旧账号。新平台身份从空个人记录开始，原数据保留在原位置。个人列表、详情、确认、复习、讲解、导出和 PDF 沿用原所有者校验。图片下载每次检查当前平台学生和所有者，旧签名及请求参数不能代替当前身份。上传与图片读取通过 host-context.ts 的 getUploadDir() 在请求内取得目录。PDF 等原有固定目录仅在已绑定该 dataRoot 的独立业务进程中使用；每个请求仍检查自身作用域。

初始题库从发布包复制到该作用域的 rdfz-bank，后续导入、备份和审计只写该作用域。原来的共享题目池仍为作用域内去标识化教学题目复用；个人作答和附件不会因此公开。旧账号没有可信平台映射，不自动认领。

## 平台模型、任务与并发锁

真实模型入口为 gateway/index.ts 和 gateway/live.ts。OCR、图片识别、解题、判题、费曼评分及追问保留原调用链与提示词，统一调用当前有效请求的 `runtimeServices.chatCompletion`，非流式结果读取 `.content`。图像使用 `{type:'image',image:{data,mimeType}}`。无需供应商 API Key，不指定供应商模型名与 temperature；删除这些业务路径上的供应商直连和缺 Key 回退。当前流程原本使用非流式调用，保留非流式展示。

通用服务端函数在 apps/server/src/host-context.ts：`platformCompletion(runtimeServices, messages, {maxTokens, timeoutMs, signal})`。业务请求内示例：`const text = await platformCompletion(runtimeServices, [{role:'user',content:'请解释这一步'}], {signal:request.signal});`。只能传入当前请求的 runtimeServices。worker 与宿主进程之间仅转发有效请求内的模型调用，宿主进程使用该请求闭包中的 runtimeServices；请求结束或取消后拒绝继续调用，不能借用已结束请求的身份。

原识别和批改仍创建 task_id、保存任务状态并供轮询读取，但 tasks.ts 将处理 promise 登记到当前请求。worker 在原提交请求结束前等待模型步骤及落盘完成，避免响应后继续使用模型授权。任务创建时固定 dataRoot 与 ownerId，处理及回写沿用该归属；读取任务和结果重新按当前请求鉴权。此仓库没有纯定时模型调用。

严禁在 `withStoreWriteLock` 写锁中执行 `runtimeServices.chatCompletion`、`chatCompletionStream`、`lookupStudent` 或其他网络请求。需要新增并发写操作时采用「读快照 → 锁外模型/网络调用 → 短暂加写锁读取最新记录并合并写回」。本次保留原单实例 Repo 的短文件操作及合并落盘，不把模型调用包进写锁。不得把身份或请求服务缓存进跨请求 FileStore。

平台契约没有音频转写接口，本次停用录音/ASR 界面和调用，后端返回明确不可用错误；保留文字讲解、评分和原有历史文字记录。不得恢复供应商音频直连作为回退。服务器没有可用浏览器时，归档继续沿用原可打印 HTML 降级。

## 挂载路径与健康检查

Vite 使用 NEXT_PUBLIC_BASE_PATH 配置脚本和样式基址。浏览器 API 与返回的图片、样本及题图地址按当前文档 URL 解析，兼容无尾斜杠挂载根、index.html 和教师挂载前缀。原 hash 路由与返回台账导航保留。停止注册原 PWA，避免缓存跨身份 API；只清理当前课件同一路径的旧注册。

健康检查 `/api/health` 在身份和业务初始化之前返回只读状态，不创建目录、不取数据锁，不调用模型。SDK 负责静态资源及监听；业务子进程只通过受控进程间通道接收宿主已验证的 context，不提供额外网络登录入口。
