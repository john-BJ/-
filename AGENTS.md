<!-- RDFZ lesson integration -->
# 错题本宿主接入说明

本候选保留 shared 模式，使用已有 React/Vite 与 Fastify/SQLite 业务服务。平台登录、数据作用域和模型桥接均已在源码接入。原独立运行入口 apps/server/src/index.ts、邮箱账号、JWT 和供应商配置继续用于独立运行，不作为平台业务授权依据。

## 构建与发布

实际教学入口 apps/web/index.html 引用 src/main.tsx，不是直接可发布的静态成品。平台构建脚本名为 build:lesson，读取 NEXT_PUBLIC_BASE_PATH，设置平台前端标记，执行现有 TypeScript 检查和 Vite 构建，然后生成 lesson-build/public 与 lesson-build/server。

public 中包含前端构建结果以及已有 samples 图片。server/index.mjs 打入官方 rdfz-runtime/server.cjs；server/scope.mjs 包含业务源码，并携带从 apps/server 原有依赖声明解析出的运行时依赖闭包，包括 SQLite、Sharp 原生文件及其可选依赖。复制过程中不依赖仓库外的符号链接。发布后入口与作用域工作线程均从同一个 server 目录解析依赖，不需要源码树或仓库根的 node_modules。没有新增或调整依赖声明、版本、锁文件。构建脚本不改写业务源码。

健康检查 /api/health 在登录和数据库初始化之前返回就绪状态，不读取个人记录、不抢数据锁，也不调用模型。

本轮按只读要求没有执行构建、安装、仓库脚本或测试；上述结论来自源码与产物路径推演，不能视为实际启动或端到端验证通过。

## 身份

前端 apps/web/src/lib/api.ts 的 requestIdentityLogin() 是主动登录入口。用户点击登录、切换身份或主动发起需要身份的写入时才调用，例如按钮事件中 requestIdentityLogin()。页面启动、读取会话、关闭身份框和收到身份快照均不派发登录事件。

监听器在模块加载时先安装，同时核验消息来源为 window.parent、来源站点为 location.origin。按身份字段及稳定序列化的分组信息去重。首次快照同步会话；身份、班级、分组变化或退出时取消旧请求、清除内存任务和身份状态，再读取当前课件 api/auth/me。App 对身份变化重新挂载局部学习状态，避免旧请求影响新身份，不刷新或重导航 iframe。重复快照不会清空页面。

可通过 await restoreSession() 从课件服务端重新确认身份。它只同步会话，不打开登录框。前端快照不是授权凭证，所有业务请求由官方 SDK 注入 context.student，并由 auth.ts 的 requireUser 按当前请求重新映射。所有者键包含学生或访客类型、学校及平台稳定学生 ID；不按姓名、邮箱或旧 JWT 认领历史记录。原数据不删除，新平台身份从自己的空记录开始。未来新增按身份提交业务时，必须继续在服务端检查当前请求身份、作用域及记录所有者。

仓库没有教师业务界面，因此没有新增教师界面或赋予学生教师权限。API 和样本地址通过当前真实挂载根生成，保留宿主教师挂载前缀。教师身份本身不会被当作学生身份使用。

匿名状态可正常打开页面、关闭身份框、切换导航、浏览公开题库和知识脉络；个人记录和上传接口要求确认学生身份。会话读取失败不会阻断公开导航。

## 作用域存储与生命周期

platform/index.mjs 只在业务请求包含 context.student 和 context.dataScope.dataRoot 后选择作用域。每个 dataRoot 有独立工作线程；scope-worker.mjs 在动态加载旧 Repo 构造器之前，显式设置该线程专属目录。旧进程级 Repo 因而只在已确认的单一宿主作用域内初始化和复用，根服务不会创建全局数据库。

工作线程中的每次请求经 AsyncLocalStorage 单独传递身份、作用域、取消信号和模型调用代理。复用的线程及 SQLite 实例不缓存初始化学生身份。uploads 路由在当前请求内调用 uploadDirectory()，核对当前 dataRoot 后上传和读取文件；图片下载同时核对 owner_id，响应禁止缓存。任务和识别、确认、批改、台账、复习、费曼会话保持原有所有者检查。符号等价缓存仅在对应作用域线程中存在。

空闲作用域释放 Fastify、SQLite 连接和线程；关闭时取消未完成请求，不保留定时模型任务。宿主退出后前端取消旧请求并清理页面，闲置存储实例按同一生命周期释放。数据库文件仍留在宿主数据目录，未宣称本机记录已经同步或迁移。

## 模型与任务

现有调用链从 routes/flow.ts、locate/service.ts、modules/judge.ts、modules/feynman/service.ts 经 gateway/index.ts 路由到 platform/models.ts。平台路径没有供应商直连、密钥检查或供应商回退；原 live.ts 仅供独立运行分支使用。模型由宿主选择，不传供应商模型名或 temperature。图像使用 type:image 与 image:{data,mimeType}，非流式结果读取 content。原识别提示词、数学解题提示词、费曼评分和节点判题的业务提示内容保留。

platformCompletion(runtimeServices, messages, options) 可供后续服务端业务显式复用。例如在有效 handler 中调用 const content = await platformCompletion(runtimeServices, [{ role: 'user', content: '请解释这个步骤' }], { maxTokens: 1000, signal: request.signal })。它返回模型文本；不能缓存 runtimeServices 供请求结束后使用。

startTask 已变为 Promise，全部实际调用点在 routes/flow.ts 中 await。识别与批改保存终态和结果后才返回 task_id 及任务终态。前端 submitTask 缓存这次响应中的终态，原 pollTask 流程优先读取它，再按原接口读取识别或批改结果。等待界面保持可见，不虚构服务端阶段进度。定位、复习判题和费曼评分同样在其请求内完成。跨线程模型代理仅为仍有效的请求保留 runtimeServices，重新进入该请求的 SDK 作用域后调用，响应结束或取消后不再授权模型步骤。

当前宿主契约没有音频转写能力。平台模式隐藏费曼录音入口，前后端拒绝 ASR 调用，保留文字讲解、追问及评分；独立运行继续保留原录音能力。没有新增模型按钮、结果页面或虚构结果。

## 导航核对范围

项目使用 App 内的状态切换展示批改台、台账、今日复习、知识脉络和费曼页，没有开放的独立 HTML 子页。返回台账、复做及返回复习均保持原组件回调，不创建文档导航。Vite 静态资源使用宿主构建基址；API、样本和私有图片通过 lessonUrl 从实际文档挂载根解析，在无尾斜杠的入口和带教师前缀的入口下仍留在当前课件。平台模式不注册旧的根路径 Service Worker，避免离线缓存代替身份确认。
