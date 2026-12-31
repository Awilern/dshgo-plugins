// The strip is hidden until the user requests a prediction. A sheet can show
// full candidates, but only composer actions receive a fresh draft snapshot.
export const tr = locale => (zh, en) => locale?.startsWith('en') ? en : zh
export const clip = (text, n) => {
  const chars = Array.from(text)
  return chars.length > n ? chars.slice(0, n - 1).join('') + '…' : text
}

export const panelView = {
  type: 'stack', children: [
    { type: 'text', text: { $: 'data.header' } },
    { type: 'list', items: { $: 'data.rows' } },
    { type: 'text', text: { $: 'data.hint' }, tone: 'muted' },
    { type: 'actions', items: { $: 'data.buttons' } },
  ],
}

export function preview(batch, t) {
  if (!batch) return null
  if (batch.controller) return { text: clip(batch.first || t('正在预测…', 'Predicting…'), 24), icon: 'pending' }
  return { text: clip(`${batch.index + 1}/${batch.choices.length} ${batch.choices[batch.index].trim()}`, 24), icon: 'sparkle' }
}

export function panelData(batch, route, menu, t) {
  if (menu) return modelMenu(menu, t)
  const model = route ? clip(`${route.provider} / ${route.model}`, 72) : t('跟随会话', 'Session model')
  const mode = batch?.continuing ? t('续写草稿', 'Continue draft') : t('预测下一句', 'Next message')
  const buttons = []
  const rows = []
  let hint = t('空输入框预测下一句，有草稿则从末尾续写。点「输入预测」开始。', 'Tap Predict with an empty composer for a follow-up, or with a draft for a completion.')
  if (batch?.controller) {
    rows.push({ title: batch.first || t('正在预测…', 'Predicting…'), icon: 'pending' })
    hint = t('等候选生成完再采纳。', 'Wait for the suggestions before accepting.')
  } else if (batch) {
    batch.choices.forEach((text, index) => rows.push({
      title: text.trim(), icon: index === batch.index ? 'check' : 'text',
      action: { id: 'choose', args: { rev: batch.rev, index } },
    }))
    hint = t('点一行选中，回到输入框点「采纳」填入。不会发送。', 'Select a row, then tap Accept above the composer. Nothing is sent.')
    buttons.push({ label: t('复制所选', 'Copy'), icon: 'copy', action: { id: 'copy', args: { rev: batch.rev, index: batch.index } } })
  } else {
    rows.push({ title: t('输入预测', 'Predict'), subtitle: t('再次点按可切换候选', 'Tap again to cycle suggestions'), icon: 'sparkle' })
  }
  if (batch) buttons.push({ label: batch.controller ? t('取消', 'Cancel') : t('清空', 'Clear'), icon: 'clear', action: { id: 'clear', args: { rev: batch.rev } } })
  buttons.push({ label: t('预测模型', 'Model'), icon: 'model', action: 'providers' })
  return { header: batch ? `${mode} · ${model}` : model, rows, hint, buttons }
}

export const pageSize = 20
function modelMenu(menu, t) {
  const { provider, items, rev, page } = menu
  const offset = page * pageSize
  const rows = items.slice(offset, offset + pageSize).map((item, i) => ({
    title: clip(item.name || item.id, 90), icon: provider ? 'model' : 'cloud',
    ...(item.name && item.name !== item.id ? { subtitle: clip(item.id, 90) } : {}),
    action: { id: 'pick', args: { rev, index: offset + i + (provider ? 0 : 1) } },
  }))
  if (!provider) rows.unshift({ title: t('跟随会话', 'Follow session'), icon: 'chat', action: 'follow' })
  const buttons = [{ label: t('返回候选', 'Suggestions'), action: 'back' }]
  if (provider) buttons.push({ label: t('服务商', 'Providers'), action: 'providers' })
  if (page) buttons.push({ label: t('上页', 'Prev'), action: 'prev' })
  if (offset + pageSize < items.length) buttons.push({ label: t('下页', 'Next'), action: 'next' })
  return {
    header: provider ? clip(provider, 90) : t('选择预测服务商', 'Prediction provider'), rows, buttons,
    hint: t('仅本会话，重启后恢复。点预测时会把近期对话和草稿发给所选模型，可能计费。', 'For this session until restart. Predict sends recent chat and draft to the selected model. Usage may be billed.'),
  }
}
