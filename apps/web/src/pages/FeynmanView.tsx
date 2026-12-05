import { useEffect, useRef, useState } from 'react'
import { api, platformMode } from '../lib/api'
import { Badge, Banner, PanelHead, Spinner } from '../components/ui'

interface Round {
  round_id: string; idx: number; q_text: string; q_template_id: string | null
  a_text: string | null; input_mode: string | null; round_kind: 'ask' | 'reask'
  probe_type: string | null; jargon_flag: boolean; score: any
  verdict: string | null; effective_verdict: string | null; gap: string | null
}
const VERDICT_TEXT: Record<string, string> = { mastered: '讲清楚了', partial: '还差一点', not_mastered: '没讲清', uncertain: '低置信，未判定' }

export function FeynmanView({ gradeTaskId, onBack }: { gradeTaskId: string; onBack: () => void }) {
  const [view, setView] = useState<any>(null)
  const [answer, setAnswer] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [recording, setRecording] = useState(false)
  const [asrBusy, setAsrBusy] = useState(false)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const live = useRef(true)

  async function load() {
    try { const result = await api.feynmanStart(gradeTaskId); if (live.current) setView(result) }
    catch (failure) { if (live.current) setError(failure instanceof Error ? failure.message : '无法开始费曼检验') }
  }
  useEffect(() => {
    live.current = true
    void load()
    return () => {
      live.current = false
      const recorder = recorderRef.current
      if (recorder?.state === 'recording') recorder.stop()
      recorder?.stream.getTracks().forEach((track) => track.stop())
    }
  }, [gradeTaskId])
  async function submit() {
    if (!view?.session || !answer.trim()) return
    setBusy(true); setError(null)
    try {
      const result = await api.feynmanAnswer(view.session.session_id, answer.trim(), 'text')
      if (live.current) { setView(result); setAnswer('') }
    } catch (failure) { if (live.current) setError(failure instanceof Error ? failure.message : '提交失败') }
    finally { if (live.current) setBusy(false) }
  }
  async function startRecording() {
    if (platformMode) return
    if (recorderRef.current?.state === 'recording') { recorderRef.current.stop(); return }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (!live.current) { stream.getTracks().forEach((track) => track.stop()); return }
      const recorder = new MediaRecorder(stream)
      recorderRef.current = recorder
      chunksRef.current = []
      recorder.ondataavailable = (event) => { if (event.data.size) chunksRef.current.push(event.data) }
      recorder.onstop = async () => {
        stream.getTracks().forEach((track) => track.stop())
        if (!live.current) return
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' })
        setRecording(false)
        if (!blob.size) return
        setAsrBusy(true)
        try {
          const result = await api.asr(blob, 'answer.webm')
          if (live.current) setAnswer((previous) => previous ? `${previous}\n${result.text}` : result.text)
        } catch (failure) { if (live.current) setError(failure instanceof Error ? failure.message : '语音转写失败') }
        finally { if (live.current) setAsrBusy(false) }
      }
      recorder.start(); setRecording(true)
      setTimeout(() => { if (recorder.state === 'recording') recorder.stop() }, 60000)
    } catch { if (live.current) setError('无法访问麦克风：请检查浏览器权限，或直接打字') }
  }
  const rounds: Round[] = view?.rounds ?? []
  const current: Round | null = view?.current ?? null
  const finished = Boolean(view?.finished)
  const session = view?.session
  return <div className="panel feynman-panel">
    <div className="spread" style={{ marginBottom: 8 }}><PanelHead eyebrow="Feynman" title="讲给同学听" sub="同学没学过这道题，会用它自己的话追问你" /><button className="btn btn-sm" onClick={onBack}>返回台账</button></div>
    <Banner tone="info">{view?.plan_note ?? '固定 2 轮：第 1 轮同学提问，第 2 轮对同一个点补漏重讲。'}{session?.template_version && <span className="mono"> · {session.template_version}</span>}</Banner>
    {error && <Banner tone="err">{error}</Banner>}
    {!view && <div className="hint"><Spinner /> 正在准备…</div>}
    <div className="chat">{rounds.map((round) => <div key={round.round_id} className="chat-round">
      <div className="round-tag">{round.round_kind === 'ask' ? `第 ${round.idx} 轮 · 同学提问` : `第 ${round.idx} 轮 · 换个说法重讲`}{round.probe_type && <Badge tone="neutral">{probeLabel(round.probe_type)}</Badge>}{round.jargon_flag && <Badge tone="warn">用术语代替了解释</Badge>}</div>
      <div className="bubble bubble-student"><div className="bubble-name">同学</div><div className="bubble-text">{round.q_text}</div></div>
      {round.a_text ? <div className="bubble bubble-me"><div className="bubble-name">我</div><div className="bubble-text">{round.a_text}</div>{round.score && <div className="score-grid">{[['概念', round.score.concept], ['条件', round.score.condition], ['因果', round.score.causality], ['完整', round.score.completeness]].map(([key, value]) => <span key={key as string} className="score-cell">{key} <b>{value}</b></span>)}<Badge tone={round.effective_verdict === 'mastered' ? 'ok' : round.effective_verdict === 'partial' ? 'warn' : 'err'}>{VERDICT_TEXT[round.effective_verdict ?? ''] ?? '未判定'}</Badge></div>}{round.gap && <div className="bubble-gap">同学还是没懂：{round.gap}</div>}</div> : <div className="answer-box"><textarea className="field" rows={4} value={answer} placeholder="用你自己的话讲给同学听，别用术语糊弄他…" onChange={(event) => setAnswer(event.target.value)} /><div className="row"><button className="btn btn-primary" onClick={() => void submit()} disabled={busy || !answer.trim()}>{busy && <Spinner />}{busy ? '评分中…' : '发送讲解'}</button>{!platformMode && <><button className="btn" onClick={() => void startRecording()} disabled={asrBusy}>{recording ? '停止录音' : asrBusy ? '转写中…' : '🎙 语音作答'}</button><span className="hint">录音单段 ≤60s，转写后可编辑再提交</span></>}</div></div>}
    </div>)}</div>
    {finished && session && <div className={`feynman-result${session.state === 'mastered' ? ' ok' : ''}`}><h3>{session.state === 'mastered' ? '讲清楚了' : '还没讲清，等你回来再补'}</h3><div className="row"><Badge tone={session.state === 'mastered' ? 'ok' : 'warn'}>{session.state === 'mastered' ? '已掌握' : '待加强'}</Badge>{session.patched && <Badge tone="ok">第 1 轮没讲清 → 第 2 轮补上了</Badge>}{session.memorized_recitation && <Badge tone="warn">疑似记忆复述</Badge>}{session.mastery_probability != null && <span className="hint">掌握概率 {Math.round(session.mastery_probability * 100)}%</span>}</div><div className="hint" style={{ marginTop: 8 }}>低置信时不做判定，也不会被算成“没掌握”。</div><div className="row" style={{ marginTop: 12 }}><button className="btn" onClick={onBack}>回台账</button><button className="btn btn-primary" onClick={() => void load()}>再检验一次</button></div></div>}
    {!finished && current && <div className="hint" style={{ marginTop: 12 }}>提示：用大白话讲，别用「单调性」这类词；同学会揪住你没讲清的那一点再问一次。</div>}
  </div>
}
function probeLabel(probe: string): string {
  return ({ counterexample: '反例', boundary: '边界', causality: '因果', transfer: '迁移' } as Record<string, string>)[probe] ?? probe
}
