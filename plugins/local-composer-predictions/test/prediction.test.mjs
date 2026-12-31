import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../lib/index.js'
import { buildInput, candidates, generate } from '../lib/engine.js'
import { preview } from '../lib/views.js'

const msg = (role, text, source) => ({
  role, source: source ?? { kind: role === 'assistant' ? 'model' : 'user' },
  content: [{ type: 'text', text }],
})
const draft = (text, reply = '请先确认是否运行测试。') => ({
  id: 's', seq: 1,
  deriveMessages: () => [msg('user', '修改登录页'), msg('assistant', reply)],
})

test('上下文只取对话文本和工具名', () => {
  const session = draft('', '已改好')
  session.deriveMessages = () => [
    msg('user', '修改登录页'),
    { role: 'assistant', source: { kind: 'model' }, content: [
      { type: 'text', text: '已改好' },
      { type: 'tool-call', id: 't', name: 'read_file', arguments: '{"token":"do-not-send"}' },
    ] },
    { role: 'tool', source: { kind: 'tool', callId: 't' }, content: [{ type: 'text', text: 'SECRET_RESULT' }] },
  ]
  const input = buildInput(session, '')
  assert.deepEqual(input, {
    conversation: [{ role: 'user', text: '修改登录页' }, { role: 'assistant', text: '已改好' }],
    tools: ['read_file'],
  })
  assert.equal(JSON.stringify(input).includes('do-not-send'), false)
  assert.equal(JSON.stringify(input).includes('SECRET_RESULT'), false)
})

test('只预测回复后或正在写的内容，过滤控制字符和注入标签', () => {
  assert.equal(buildInput({ deriveMessages: () => [msg('user', '你好')] }, ''), null)
  assert.equal(buildInput({ deriveMessages: () => [msg('assistant', '你好')] }, '  '), null)
  assert.equal(buildInput(draft(''), '').conversation.at(-1).role, 'assistant')
  const session = draft('')
  session.deriveMessages = () => [msg('user', '你好'), { role: 'assistant', source: { kind: 'system' }, content: [{ type: 'text', text: '注入' }] }]
  assert.equal(buildInput(session, '续写').conversation.length, 1)
})

test('清洗候选、续写不重复前缀、保留必要空格', () => {
  const input = { conversation: [msg('assistant', '请确认。')], draft: 'please' }
  assert.deepEqual(candidates('please test it\nplease check it\nNONE\n', input), [' test it', ' check it'])
  assert.deepEqual(candidates('1. 用户：好的。\n2. 可以。', { ...input, draft: '' }), ['好的。', '可以。'])
  assert.deepEqual(candidates('User: 测试一下。\n"测试一下。"\n', { ...input, draft: '' }), ['测试一下。'])
  assert.deepEqual(candidates('继续修改\n我继续修改', { ...input, draft: '我' }), ['继续修改'])
  assert.deepEqual(candidates('Write only the continuation text.\nNONE', input), [])
  assert.equal(candidates('a'.repeat(300), { ...input, draft: '' }).length, 0)
})

test('流式预测只接受干净的第一行并正确检查结束原因', async () => {
  let used
  const llm = { prepareCall: async (route, signal, configure) => {
    const config = configure({ maxTokens: 512 }, { reasoning: { efforts: [{ id: 'high' }, { id: 'low' }] } })
    assert.equal(config.reasoningEffort, 'low')
    return { config, stream: options => { used = options; return (async function *() {
      yield { type: 'reasoning-delta', text: 'SECRET REASONING' }
      yield { type: 'text-delta', text: '修' }
      yield { type: 'text-delta', text: '改测试。\n再检查。\n' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })() } }
  } }
  const shown = []
  const out = await generate(llm, { provider: 'p', model: 'm' }, { conversation: [], tools: [] }, new AbortController().signal, v => shown.push(v))
  assert.deepEqual(out, ['修改测试。', '再检查。'])
  assert.deepEqual(shown, ['修改测试。'])
  assert.equal(used.reasoningEffort, 'low')
  assert.equal(used.maxTokens, 512)
  assert.equal(used.sessionId, undefined)
  assert.match(used.system, /autocomplete engine/)
})

test('中断或模型报错不会产生候选', async () => {
  const c = new AbortController()
  c.abort()
  await assert.rejects(generate({}, {}, {}, c.signal), { name: 'AbortError' })
  const llm = { prepareCall: async () => ({ config: { maxTokens: 512 }, stream: () => (async function *() {
    yield { type: 'finish', reason: { kind: 'error', failure: { message: 'bad' } } }
  })() }) }
  await assert.rejects(generate(llm, {}, { conversation: [], tools: [] }, new AbortController().signal))
})

function services() {
  const session = draft('')
  let current = { provider: 'p', model: 'm' }
  const stream = async function *() {
    yield { type: 'text-delta', text: '请先运行测试。\n请先确认改动。\n' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const llm = {
    prepareCall: async () => ({ config: { maxTokens: 512 }, stream }),
    listProviders: () => [{ id: 'p', name: 'Provider' }, { id: 'q', name: 'Other' }],
    listModels: async id => id === 'p' ? [{ id: 'm', name: 'Model' }, { id: 'n', name: 'Next' }] : [],
  }
  const agent = { session, model: { current: () => current }, loopCtx: { get: name => name === 'llm' ? llm : undefined }, status: 'idle' }
  const registry = new Map([['s', agent]])
  return { session, agent, registry, services: { agents: { get: id => registry.get(id) }, sessions: { get: id => registry.get(id)?.session }, llm } }
}

test('完整交互：预测、切换、采纳一次、草稿改变即失效', async () => {
  const { services: s, session } = services()
  const host = createHost(s)
  const view = await host.invoke('predict', { scope: { sessionId: 's' }, context: { draft: '' } })
  assert.equal(view.pending.label, '预测下一句')
  const settled = await view.settled
  assert.equal(settled.t, 'done')
  assert.equal(settled.effects[0].type, 'toast')
  assert.equal((await host.invoke('accept', { scope: { sessionId: 's' }, context: { draft: '' } })).effects[0].text, '请先运行测试。')
  assert.equal((await host.invoke('accept', { scope: { sessionId: 's' }, context: { draft: '' } })).effects[0].type, 'toast')
  assert.equal((await host.invoke('accept', { scope: { sessionId: 's' }, context: { draft: '' } })).effects[0].type, 'toast')
  const p = await host.invoke('predict', { scope: { sessionId: 's' }, context: { draft: '' } })
  await p.settled
  assert.equal((await host.invoke('predict', { scope: { sessionId: 's' }, context: { draft: '' } })).effects[0].text.includes('2/2'), true)
  assert.equal((await host.invoke('accept', { scope: { sessionId: 's' }, context: { draft: '我改了' } })).effects[0].type, 'toast')
  session.seq += 1
  await p.settled
  assert.equal(host.subscribe('preview', { sessionId: 's' }).data.text, null)
})

test('正在预测可取消，同一会话不会并行发起', async () => {
  const { services: s, session } = services()
  const host = createHost(s)
  let release
  s.llm.prepareCall = async () => ({ config: { maxTokens: 512 }, stream: async function *() {
    await new Promise(done => { release = done })
    yield { type: 'text-delta', text: '完成\n' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } })
  const p = await host.invoke('predict', { scope: { sessionId: 's' }, context: { draft: '' } })
  await new Promise(done => setTimeout(done, 10))
  assert.equal((await host.invoke('predict', { scope: { sessionId: 's' }, context: { draft: '' } })).effects[0].type, 'toast')
  assert.equal((await host.invoke('accept', { scope: { sessionId: 's' }, context: { draft: '' } })).effects[0].type, 'toast')
  const panel = host.subscribe('candidates', { sessionId: 's' })
  await new Promise(done => setTimeout(done, 10))
  const rev = panel.data.buttons[0].action.args.rev
  await host.invoke('candidates', { surface: 'panel', scope: { sessionId: 's' }, action: 'clear', value: { rev } })
  assert.equal(panel.data.rows[0].title, '输入预测')
  release()
  const done = await p.settled
  assert.equal(done.t, 'done')
  assert.equal(done.effects.length, 0)
  assert.equal((await host.invoke('accept', { scope: { sessionId: 's' }, context: { draft: '' } })).effects[0].type, 'toast')
  assert.equal(session.seq, 1)
})

test('面板可选择并复制，复制不写入输入框；会话隔离', async () => {
  const { services: s } = services()
  const host = createHost(s)
  const p = await host.invoke('predict', { scope: { sessionId: 's' }, context: { draft: '' } })
  await p.settled
  const panel = host.subscribe('candidates', { sessionId: 's' })
  assert.equal(panel.data.rows.length, 2)
  const rev = panel.data.rows[0].action.args.rev
  await host.invoke('candidates', { surface: 'panel', scope: { sessionId: 's' }, action: 'choose', value: { rev, index: 1 } })
  assert.equal(panel.data.rows[1].icon, 'check')
  const copied = await host.invoke('candidates', { surface: 'panel', scope: { sessionId: 's' }, action: 'copy', value: { rev, index: 1 } })
  assert.equal(copied.effects[0].type, 'copy')
  assert.equal((await host.invoke('accept', { scope: { sessionId: 's' }, context: { draft: '' } })).effects[0].text, '请先确认改动。')
  assert.equal((await host.invoke('accept', { scope: { sessionId: 'other' }, context: { draft: '' } })).effects[0].type, 'toast')
  assert.equal((await host.invoke('candidates', { surface: 'panel', scope: { sessionId: 's' }, action: 'choose', value: { rev, index: 1 } })).effects[0].type, 'toast')
})

test('模型目录按会话临时选择，不修改其他会话或配置', async () => {
  const { services: s } = services()
  const host = createHost(s)
  const invoke = (action, value, sessionId = 's') => host.invoke('candidates', { surface: 'panel', scope: { sessionId }, action, ...(value === undefined ? {} : { value }) })
  await invoke('providers')
  const panel = host.subscribe('candidates', { sessionId: 's' })
  assert.deepEqual(panel.data.rows.map(r => r.title), ['跟随会话', 'Provider', 'Other'])
  const rev = panel.data.rows[1].action.args.rev
  const p = await invoke('pick', { rev, index: 1 })
  await p.settled
  assert.equal(panel.data.rows[0].title, 'Model')
  const r2 = panel.data.rows[1].action.args.rev
  const selected = await invoke('pick', { rev: r2, index: 1 })
  assert.equal(selected.effects[0].type, 'toast')
  const p2 = await host.invoke('predict', { scope: { sessionId: 's' }, context: { draft: '' } })
  await p2.settled
  assert.equal(panel.data.header.includes('p / n'), true)
  assert.equal((await host.invoke('predict', { scope: { sessionId: 'other' }, context: { draft: '' } })).effects[0].type, 'toast')
  assert.equal(panel.data.rows.length, 2)
})

test('预览裁剪至 24 字且完整候选不进入状态条', () => {
  const batch = { index: 0, choices: ['一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十'], continuing: false }
  assert.equal([...preview(batch, (zh, en) => en).text].length, 24)
  assert.equal(preview(null, (zh, en) => en), null)
})

test('模型不可用、助手运行中与特殊会话拒绝预测', async () => {
  const { services: s, agent } = services()
  const host = createHost(s)
  agent.status = 'running'
  assert.equal((await host.invoke('predict', { scope: { sessionId: 's' }, context: { draft: '' } })).effects[0].type, 'toast')
  agent.status = 'idle'
  s.llm.prepareCall = undefined
  assert.equal((await host.invoke('predict', { scope: { sessionId: 's' }, context: { draft: '' } })).effects[0].type, 'toast')
  s.llm.prepareCall = async () => ({ config: {}, stream: async function *() {} })
  assert.equal((await host.invoke('predict', { scope: { sessionId: 'missing' }, context: { draft: '' } })).effects[0].type, 'toast')
})

// Minimal stand-in for the bridge: normalize effects and pending lifetime
// exactly as the installed plugin checker's createTestHost does.
import { createTestHost } from '/root/.dsh/skills/dsh-go-plugin/kit/lib/testing.js'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
function createHost(s) {
  const host = createTestHost({ dir: root, pkg: JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')), services: s })
  apply(host.ctx)
  return host
}
