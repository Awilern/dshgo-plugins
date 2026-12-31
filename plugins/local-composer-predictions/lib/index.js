import { createHash, randomUUID } from 'node:crypto'
import { buildInput, generate } from './engine.js'
import { clip, pageSize, panelData, panelView, preview, tr } from './views.js'

export const name = 'local-composer-predictions'
const digest = draft => createHash('sha256').update(draft).digest('hex')
const stale = t => ({ toast: t('草稿或对话已变化，请重新预测。', 'Draft or chat changed. Predict again.') })
const unavailable = t => ({ toast: t('请先打开普通对话并选择模型。', 'Open a chat and select a model first.') })

function current(ctx, id, override) {
  if (!id) return
  const agent = ctx.get('agents')?.get(id)
  const session = agent?.session ?? ctx.get('sessions')?.get(id)
  if (!session || agent?.dshGoDeleting) return
  if (ctx.get('agentPresets')?.presetForSession?.(session) === 'dsh-go-companion-full') return
  const llm = (agent?.loopCtx ?? agent?.ctx ?? ctx).get('llm')
  if (!llm?.prepareCall) return
  const selection = override ?? agent?.model?.current?.() ?? session.requestHeader?.()?.config
    ?? ctx.get('agentDefaultModel')?.currentSelection?.()
  const route = selection?.model && selection.provider ? { provider: selection.provider, model: selection.model } : null
  return { session, llm, route, busy: agent?.status === 'running' }
}

function matches(batch, live, draft) {
  return live?.route && !live.busy && batch.seq === live.session.seq && batch.hash === digest(draft)
    && batch.route.provider === live.route.provider && batch.route.model === live.route.model
}

const catalog = items => items.filter(i => typeof i?.id === 'string' && i.id && i.id.length <= 200)
  .map(({ id, name }) => ({ id, name: typeof name === 'string' ? name : '' }))

export function apply(ctx) {
  ctx.inject(['dshGo'], ctx => {
    // Keys are always real session IDs. Only completed candidates and a draft
    // fingerprint survive the model call, in memory for at most two minutes.
    const batches = new Map(), routes = new Map(), menus = new Map()
    const listeners = new Set()
    function update(id) {
      for (const sub of listeners) if (sub.id === id) sub.push()
    }
    function subscribe(kind) {
      return ({ sessionId: id }, emit, caps) => {
        const t = tr(caps.locale)
        const sub = { id, push: () => {
          const batch = batches.get(id)
          emit(kind === 'strip' ? preview(batch, t) : panelData(batch, routes.get(id), menus.get(id), t))
        } }
        listeners.add(sub)
        sub.push()
        return () => listeners.delete(sub)
      }
    }
    function drop(id) {
      const batch = batches.get(id)
      batches.delete(id)
      clearTimeout(batch?.expiry)
      batch?.controller?.abort()
      update(id)
    }
    function expire(id, batch) {
      batch.expiry = setTimeout(() => { if (batches.get(id) === batch) drop(id) }, 120_000)
      batch.expiry.unref?.()
    }
    ctx.on('session/event', (session, event) => {
      if (batches.has(session.id) && ['user/message', 'assistant/message', 'model/selection', 'turn/start'].includes(event.type)) drop(session.id)
    })
    ctx.on('session/dispose', session => {
      routes.delete(session.id)
      menus.delete(session.id)
      drop(session.id)
    })
    ctx.effect(() => () => {
      listeners.clear()
      for (const id of batches.keys()) drop(id)
      menus.clear()
      routes.clear()
    })

    ctx.dshGo.strip('preview', subscribe('strip'))
    ctx.dshGo.on('predict', ({ sessionId: id, draft = '' }, event) => {
      const t = tr(event.locale)
      const live = current(ctx, id, routes.get(id))
      if (!live?.route) return unavailable(t)
      if (live.busy) return { toast: t('请等本轮回复结束后再预测。', 'Wait for the reply to finish.') }
      menus.delete(id)
      const old = batches.get(id)
      if (old && matches(old, live, draft)) {
        if (old.controller) return { toast: t('正在预测，请稍候。', 'Already predicting…') }
        if (old.choices.length === 1) return { open: 'panel:candidates' }
        old.index = (old.index + 1) % old.choices.length
        update(id)
        return { toast: clip(`${old.index + 1}/${old.choices.length} ${old.choices[old.index].trim()}`, 40) }
      }
      drop(id)
      const input = buildInput(live.session, draft)
      if (!input) return { toast: t('先写几个字，或等助手回复后再预测。', 'Type a draft or wait for a reply.') }
      const { route, llm } = live
      const batch = { rev: randomUUID(), seq: live.session.seq, hash: digest(draft), route, continuing: !!input.draft }
      return {
        pending: { label: input.draft ? t('正在续写', 'Completing') : t('预测下一句', 'Predicting'), timeoutMs: 48_000 },
        result: async signal => {
          if (signal.aborted || batches.has(id)) return
          batch.controller = new AbortController()
          batches.set(id, batch)
          const timeout = AbortSignal.timeout(45_000)
          const stop = AbortSignal.any([signal, batch.controller.signal, timeout])
          const cancel = () => { if (batches.get(id) === batch) drop(id) }
          stop.addEventListener('abort', cancel, { once: true })
          update(id)
          try {
            const choices = await generate(llm, route, input, stop, first => {
              if (batches.get(id) === batch) { batch.first = first; update(id) }
            })
            if (batches.get(id) !== batch || !matches(batch, current(ctx, id, routes.get(id)), draft)) return stale(t)
            if (!choices.length) return { toast: t('没有合适的补全，试试改几个字。', 'No suggestions. Try editing the draft.') }
            Object.assign(batch, { controller: null, choices, index: 0 })
            expire(id, batch)
            update(id)
            return { toast: choices.length === 1 ? t('点「采纳」填入，点预览看全文。', 'Tap Accept or preview the full text.')
              : t(`${choices.length} 条候选，再点「输入预测」切换，点「采纳」填入。`, 'Predict cycles. Accept inserts.') }
          } catch {
            if (timeout.aborted) return { toast: t('预测超时，请重试。', 'Prediction timed out. Try again.') }
            if (!stop.aborted) return { toast: t('预测失败，请检查模型或网络。', 'Check your model or connection.') }
          } finally {
            stop.removeEventListener('abort', cancel)
            if (batch.controller) cancel()
          }
        },
      }
    })

    ctx.dshGo.on('accept', ({ sessionId: id, draft = '' }, event) => {
      const t = tr(event.locale), batch = batches.get(id)
      if (!batch) return { toast: t('请先点「输入预测」。', 'Tap Predict first.') }
      if (batch.controller) return { toast: t('还在生成，请稍候。', 'Still predicting…') }
      const valid = matches(batch, current(ctx, id, routes.get(id)), draft)
      drop(id) // Consume once, even if two taps arrive together.
      return valid ? { insert: batch.choices[batch.index] } : stale(t)
    })

    // Panel actions cannot read a live draft. They may change the selection
    // or copy it, but insertion is reserved for the explicit Accept capsule.
    function panelAction({ sessionId: id }, { locale, action, value }) {
      const t = tr(locale)
      if (!id) return unavailable(t)
      const batch = batches.get(id), menu = menus.get(id)
      if (['clear', 'choose', 'copy'].includes(action)) {
        if (!batch || value?.rev !== batch.rev) return stale(t)
        if (action === 'clear') { drop(id); return }
        const i = value.index
        if (!Number.isInteger(i) || !batch.choices?.[i]) return stale(t)
        if (action === 'copy') return { copy: batch.choices[i], toast: t('已复制。', 'Copied.') }
        batch.index = i
        update(id)
        return { toast: t('已选中，回到输入框点「采纳」。', 'Tap Accept above the composer.') }
      }
      if (action === 'back') { menus.delete(id); update(id); return }
      if (action === 'follow') { menus.delete(id); routes.delete(id); drop(id); return { toast: t('已跟随会话模型。', 'Using the session model.') } }
      if (action === 'prev' || action === 'next') {
        if (!menu) return
        const page = menu.page + (action === 'prev' ? -1 : 1)
        if (page >= 0 && page * pageSize < menu.items.length) menu.page = page
        update(id)
        return
      }
      const live = current(ctx, id, routes.get(id))
      if (!live) return unavailable(t)
      if (action === 'providers') {
        const items = catalog(live.llm.listProviders())
        menus.set(id, { rev: randomUUID(), items, page: 0 })
        update(id)
        return
      }
      if (action !== 'pick' || !menu || menu.rev !== value?.rev || !Number.isInteger(value.index)) return stale(t)
      const selected = menu.provider
        ? menu.items[value.index]?.id
        : value.index === 0 ? undefined : menu.items[value.index - 1]?.id
      if (!selected) return stale(t)
      if (menu.provider) {
        routes.set(id, { provider: menu.provider, model: selected })
        menus.delete(id)
        drop(id)
        return { toast: t('已切换本会话的预测模型。', 'Prediction model changed.') }
      }
      return {
        pending: { label: t('读取模型', 'Loading models'), timeoutMs: 15_000 },
        result: async signal => {
          try {
            const items = catalog(await live.llm.listModels(selected))
            if (signal.aborted || menus.get(id) !== menu) return
            if (!items.length) return { toast: t('这个服务商暂时没有可选模型。', 'No models available.') }
            menus.set(id, { rev: randomUUID(), provider: selected, items, page: 0 })
            update(id)
          } catch { return { toast: t('没有取到模型列表，请重试。', 'Model list unavailable. Try again.') } }
        },
      }
    }
    ctx.dshGo.panel('candidates', {
      view: panelView, data: subscribe('panel'),
      actions: Object.fromEntries(['choose', 'copy', 'clear', 'providers', 'pick', 'prev', 'next', 'follow', 'back'].map(key => [key, panelAction])),
    })
  })
}
