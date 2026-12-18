import type { PublicUser } from '../lib/api'
import { requestStudentLogin } from '../lib/api'
import { BankView } from './BankView'

export function LoginView(_props: { onAuthed: (user: PublicUser) => void }) {
  return <div className="stack">
    <section className="panel">
      <h2>错题本 · 费曼融合</h2>
      <p>拍照上传 → 双通道识别 → 回显确认 → 定位与批改 → 复习 → 费曼讲解。</p>
      <button className="btn btn-primary" onClick={requestStudentLogin}>学生登录</button>
      <p className="hint">使用平台身份，无需注册课件账号或输入课件密码。关闭身份选择框后仍可浏览知识脉络。</p>
      <p className="hint">本机匿名草稿与服务端已登录记录分开保存，不自动认领。请先登录，再上传或提交；旧邮箱账号记录不会按姓名或邮箱自动迁移。</p>
    </section>
    <details className="panel"><summary>浏览知识脉络</summary><BankView /></details>
  </div>
}
