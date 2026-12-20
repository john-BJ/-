import test from 'node:test'
import assert from 'node:assert/strict'
import { usernameFormatError, usernameKey } from '../../apps/server/src/lib/username'
import {
  isRelevantProbe,
  isValidProbeText,
  probeKey,
} from '../../apps/server/src/modules/feynman/relevance'

/* -------------------------- 账户名规则（6–15 位） -------------------------- */

test('账户名规则：6–15 位中文/字母/数字/下划线合规', () => {
  assert.equal(usernameFormatError('demo123'), null)
  assert.equal(usernameFormatError('xiaoming_01'), null)
  assert.equal(usernameFormatError('数学课代表小张'), null)
  assert.equal(usernameFormatError('A1_b2C3'), null)
  assert.equal(usernameFormatError('一二三四五六'), null)
  assert.equal(usernameFormatError('一二三四五六七八九十一二三四五'), null)
})

test('账户名规则：过短/过长/含空格或符号被拒，并给出中文原因', () => {
  assert.match(usernameFormatError('') ?? '', /请输入/)
  assert.match(usernameFormatError('ab') ?? '', /至少 6 位/)
  assert.match(usernameFormatError('12345') ?? '', /至少 6 位/)
  assert.match(usernameFormatError('a'.repeat(16)) ?? '', /最多 15 位/)
  assert.match(usernameFormatError('abc def') ?? '', /仅可包含/)
  assert.match(usernameFormatError('abc@def') ?? '', /仅可包含/)
  assert.match(usernameFormatError('abc-def!') ?? '', /仅可包含/)
  assert.equal(usernameFormatError('  demo123  '), null)
})

test('账户名查重键：忽略首尾空白与大小写', () => {
  assert.equal(usernameKey(' Demo123 '), 'demo123')
  assert.equal(usernameKey('DEMO123'), usernameKey('demo123'))
})

/* ------------------------- 费曼追问相关性/质量闸门 ------------------------- */

const ANCHOR =
  '已知二次函数 f(x)=x^2-2x+3，求 f(x) 在区间 [0,3] 上的最大值与最小值 配方求顶点与端点比较 ' +
  '把 x^2-2x+3 配方为 (x-1)^2+2 学生写成 x=1 时取最小值 遗漏端点 x=3 的比较 条件遗漏 端点值'

test('追问相关性：结合本题步骤/公式/错点的追问判相关', () => {
  assert.equal(isRelevantProbe(
    '配方成 (x-1)^2+2 后，为什么还要比较 x=3 的端点值？我把顶点当成了最大值。',
    ANCHOR,
  ), true)
  assert.equal(isRelevantProbe('你说 x=1 时取最小值，那 x=3 时 (±) 怎么比？', ANCHOR), true)
})

test('追问相关性：空泛套话或跑题追问判不相关', () => {
  assert.equal(isRelevantProbe('这一步为什么这么做？', ANCHOR), false)
  assert.equal(isRelevantProbe('你是怎么想的？', ANCHOR), false)
  assert.equal(isRelevantProbe('能讲讲你的思路吗？', ANCHOR), false)
  assert.equal(isRelevantProbe('正弦定理的边角关系怎么用？', ANCHOR), false)
  assert.equal(isRelevantProbe('', ANCHOR), false)
})

test('追问质量闸门：长度/考官句式/相关性的组合判定', () => {
  assert.equal(isValidProbeText('配方成 (x-1)^2+2 后为什么还要比较端点 x=3？', ANCHOR), true)
  assert.equal(isValidProbeText('请解释配方成 (x-1)^2+2 后为什么要比较端点 x=3？', ANCHOR), false)
  assert.equal(isValidProbeText('这一步为什么这么做？', ANCHOR), false)
  assert.equal(isValidProbeText('', ANCHOR), false)
  assert.equal(isValidProbeText('配方成 (x-1)^2+2 后' + '为什么'.repeat(40) + '端点 x=3', ANCHOR), false)
})

test('追问去重键：忽略空白与标点', () => {
  assert.equal(probeKey(' 配方后，为什么要比较 x=3 ？ '), probeKey('配方后为什么要比较x=3'))
})
