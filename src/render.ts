import { button, keyboard, type Button, type OutgoingMessage } from '@qqbot/sdk'
import { canDouble, outcomeLabel, type BlackjackAction } from './blackjack.js'
import { formatCard, handValue } from './cards.js'
import type { Config } from './config.js'
import type { BlackjackGame, ScratchGame } from './store.js'

export interface RenderOptions {
  now: number
  balance?: number
  interactive?: boolean
  note?: string
  chipsCurrentlyEnabled?: boolean
}

const ACTION_IDS: Record<BlackjackAction, string> = {
  hit: 'bj_hit',
  stand: 'bj_stand',
  double: 'bj_double',
}

const ACTION_LABELS: Record<BlackjackAction, string> = {
  hit: '要牌',
  stand: '停牌',
  double: '加倍',
}

/** 用户昵称会进入 Markdown，先收掉常见控制字符。 */
export function escapeMarkdown(value: string): string {
  return value.replace(/([\\`*_[\]()#+\-.!>|~])/g, '\\$1').replace(/\s+/g, ' ').trim()
}

function displayWidth(value: string): number {
  let width = 0
  for (const char of value) {
    const codePoint = char.codePointAt(0)!
    width +=
      codePoint >= 0x1100 &&
      (codePoint <= 0x115f ||
        codePoint === 0x2329 ||
        codePoint === 0x232a ||
        (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
        (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
        (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
        (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
        (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
        (codePoint >= 0xff00 && codePoint <= 0xff60) ||
        (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
        (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
        (codePoint >= 0x20000 && codePoint <= 0x3fffd))
      ? 2
      : 1
  }
  return width
}

/** 用全角空格补齐显示宽度，避免 QQ 折叠连续半角空格。 */
function padDisplay(value: string, width: number): string {
  const missing = Math.max(0, width - displayWidth(value))
  return `${value}${'　'.repeat(Math.floor(missing / 2))}${' '.repeat(missing % 2)}`
}

function scoreText(cards: Parameters<typeof handValue>[0]): string {
  const { total, soft } = handValue(cards)
  return soft && total <= 21 ? `软 ${total}` : `${total} 点`
}

function cardTable(game: BlackjackGame, dealerHidden: boolean): string[] {
  const dealerCards = dealerHidden
    ? [formatCard(game.state.dealer[0]!), '??']
    : game.state.dealer.map(formatCard)
  const dealerHand = dealerCards.join('　')
  const playerHand = game.state.player.map(formatCard).join('　')
  const dealerScore = dealerHidden
    ? `明牌 ${handValue([game.state.dealer[0]!]).total} 点`
    : scoreText(game.state.dealer)
  const playerScore = scoreText(game.state.player)
  const labelWidth = 6
  const handWidth = Math.max(displayWidth(dealerHand), displayWidth(playerHand))
  const scoreWidth = Math.max(displayWidth(dealerScore), displayWidth(playerScore))
  const row = (label: string, hand: string, score: string) =>
    `${padDisplay(label, labelWidth)}${padDisplay(hand, handWidth)}　${score}`

  return [
    row('庄家', dealerHand, dealerScore),
    '─'.repeat(labelWidth + handWidth + 2 + scoreWidth),
    row('你', playerHand, playerScore),
  ]
}

function countdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}

function actionButton(game: BlackjackGame, action: BlackjackAction): Button {
  const data = `bj:${game.game_id}:${game.version}:${action}`
  return button.callback(ACTION_LABELS[action], data, {
    id: ACTION_IDS[action],
    permission: { type: 0, specify_user_ids: [game.user_id] },
    style: action === 'stand' ? 1 : 0,
    unsupportTips: '请改用 /21点 状态 查看牌局',
  })
}

function resultLine(game: BlackjackGame): string {
  const chips = game.chips_enabled
  const bet = game.bet
  const payout = game.payout
  switch (game.result) {
    case 'blackjack':
      return chips
        ? `🎉 Blackjack！返还 ${payout}，净赚 ${payout - bet} 筹码`
        : '🎉 Blackjack！'
    case 'win':
      return chips
        ? `🎉 你赢了！返还 ${payout}，净赚 ${payout - bet} 筹码`
        : '🎉 你赢了！'
    case 'push':
      return chips ? `🤝 平局，退还 ${payout} 筹码` : '🤝 平局'
    case 'timeout':
      return chips ? `⏰ 超时判负，本局 ${bet} 筹码已输掉` : '⏰ 超时判负'
    case 'loss':
      return chips ? `💥 你输了，本局 ${bet} 筹码已输掉` : '💥 你输了'
    default:
      return ''
  }
}

function renderContent(game: BlackjackGame, options: RenderOptions): { text: string; markdown: string } {
  const playing = game.status === 'playing'
  const dealerHidden = playing && game.state.dealer.length > 1
  const title = playing ? '🎴 21点 · 进行中' : `🏁 21点 · ${outcomeLabel(game.result ?? 'loss')}`
  const plainPlayer = (game.user_name || game.user_id).replace(/\s+/g, ' ').trim()
  const table = cardTable(game, dealerHidden)
  const textDetails: string[] = []
  const markdownDetails: string[] = []
  const addDetail = (label: string, value: string) => {
    textDetails.push(`${label}：${value}`)
    markdownDetails.push(`**${label}**　${value}`)
  }

  if (game.chips_enabled) {
    addDetail('💰 下注', `${game.bet}${game.extra_charged ? '（已加倍）' : ''}`)
  } else if (game.state.doubled) {
    addDetail('🃏 状态', '已加倍')
  }
  if (options.balance !== undefined && options.chipsCurrentlyEnabled !== false) {
    addDetail('🎟️ 你的余额', String(options.balance))
  }
  if (playing) {
    addDetail('⏳ 剩余时间', countdown(game.expires_at - options.now))
  } else {
    const result = resultLine(game)
    if (result) {
      textDetails.push(result)
      markdownDetails.push(`**${result}**`)
    }
  }

  const notes: string[] = []
  if (options.note) notes.push(options.note)
  if (game.chips_enabled && options.chipsCurrentlyEnabled === false) {
    notes.push('筹码系统当前已关闭，本局仍按开局时的原注结算。')
  }

  const text = [
    title,
    `👤 ${plainPlayer}`,
    '',
    '🃏 牌面',
    ...table,
    ...(textDetails.length ? ['', ...textDetails] : []),
    ...(notes.length ? ['', ...notes.map((note) => `📌 ${note}`)] : []),
  ].join('\n')
  const markdown = [
    `## ${title}`,
    '',
    `**玩家**　${escapeMarkdown(plainPlayer)}`,
    '',
    '**牌面**',
    ...table,
    ...(markdownDetails.length ? ['', ...markdownDetails] : []),
    ...(notes.length ? ['', ...notes.map((note) => `> ${escapeMarkdown(note)}`)] : []),
  ].join('\n')

  return { text, markdown }
}

export function renderBlackjack(game: BlackjackGame, options: RenderOptions): OutgoingMessage {
  const playing = game.status === 'playing'
  const content = renderContent(game, options)
  const message = { text: content.text, markdown: { content: content.markdown } }

  if (!playing || !options.interactive) return message

  const buttons = [actionButton(game, 'hit'), actionButton(game, 'stand')]
  const canAffordDouble = !game.chips_enabled || (options.balance ?? 0) >= game.bet
  if (canDouble(game.state) && canAffordDouble) buttons.push(actionButton(game, 'double'))

  return { ...message, keyboard: keyboard([buttons]) }
}

function scratchcardCellVisible(game: ScratchGame, index: number): boolean {
  return game.status === 'finished' || game.state.cells[index]?.revealed === true
}

function scratchcardCellLabel(game: ScratchGame, index: number): string {
  if (!scratchcardCellVisible(game, index)) return '？'
  const cell = game.state.cells[index]
  if (!cell) return '？'
  return cell.prize > 0 ? `+${cell.prize}` : cell.symbol
}

function scratchcardTable(game: ScratchGame): string[] {
  const rows: string[] = []
  for (let start = 0; start < 9; start += 3) {
    const cells = [0, 1, 2].map((offset) => padDisplay(scratchcardCellLabel(game, start + offset), 6))
    rows.push(cells.join('　│　'))
    if (start < 6) rows.push('─'.repeat(28))
  }
  return rows
}

function scratchcardPrize(game: ScratchGame): number {
  return game.state.cells.reduce(
    (total, cell, index) => total + (scratchcardCellVisible(game, index) ? cell.prize : 0),
    0,
  )
}

function scratchcardButton(game: ScratchGame, index: number): Button {
  return button.callback(scratchcardCellLabel(game, index), `sc:${game.game_id}:${game.version}:${index}`, {
    id: `sc_cell_${index}`,
    permission: { type: 0, specify_user_ids: [game.user_id] },
    unsupportTips: '请改用 /刮刮卡 状态 查看最新刮刮卡',
  })
}

function renderScratchcardContent(
  game: ScratchGame,
  options: RenderOptions,
): { text: string; markdown: string } {
  const playing = game.status === 'playing'
  const revealed = game.state.cells.filter((cell) => cell.revealed).length
  const prize = scratchcardPrize(game)
  const title = playing
    ? '🎁 刮刮卡 · 进行中'
    : game.result === 'timeout'
      ? '🎁 刮刮卡 · 超时自动刮完'
      : '🎁 刮刮卡 · 已完成'
  const plainPlayer = (game.user_name || game.user_id).replace(/\s+/g, ' ').trim()
  const table = scratchcardTable(game)
  const textDetails: string[] = []
  const markdownDetails: string[] = []
  const addDetail = (label: string, value: string) => {
    textDetails.push(`${label}：${value}`)
    markdownDetails.push(`**${label}**　${value}`)
  }

  addDetail('📋 进度', `${playing ? revealed : 9}/9`)
  addDetail('🎟️ 累计奖金', String(prize))
  if (game.chips_enabled) {
    addDetail('💰 成本', String(game.bet))
    addDetail('📈 净收益', String(prize - game.bet))
    if (options.balance !== undefined) addDetail('🎫 你的余额', String(options.balance))
  }
  if (playing) addDetail('⏳ 剩余时间', countdown(game.expires_at - options.now))

  const notes: string[] = []
  if (options.note) notes.push(options.note)
  if (!game.chips_enabled) {
    notes.push(playing
      ? '免费局：点击“？”逐格刮开，奖金仅展示，不计入筹码。'
      : '免费局：奖金仅展示，不计入筹码。')
  } else {
    if (game.chips_enabled && options.chipsCurrentlyEnabled === false) {
      notes.push('筹码系统当前已关闭，本局仍按开局时的原成本结算。')
    }
    if (playing && !options.note) notes.push('点击“？”逐格刮开，中奖当场入账。')
  }

  const text = [
    title,
    `👤 ${plainPlayer}`,
    '',
    '🎴 刮刮卡',
    ...table,
    ...(textDetails.length ? ['', ...textDetails] : []),
    ...(notes.length ? ['', ...notes.map((note) => `📌 ${note}`)] : []),
  ].join('\n')
  const markdown = [
    `## ${title}`,
    '',
    `**玩家**　${escapeMarkdown(plainPlayer)}`,
    '',
    '**刮刮卡**',
    ...table,
    ...(markdownDetails.length ? ['', ...markdownDetails] : []),
    ...(notes.length ? ['', ...notes.map((note) => `> ${escapeMarkdown(note)}`)] : []),
  ].join('\n')

  return { text, markdown }
}

export function renderScratchcard(game: ScratchGame, options: RenderOptions): OutgoingMessage {
  const playing = game.status === 'playing'
  const content = renderScratchcardContent(game, options)
  const message = { text: content.text, markdown: { content: content.markdown } }
  if (!playing || !options.interactive) return message

  const rows = [0, 1, 2].map((row) =>
    [0, 1, 2].map((column) => scratchcardButton(game, row * 3 + column)),
  )
  return { ...message, keyboard: keyboard(rows) }
}

export function renderHelp(config: Config): string {
  return [
    '🎮 小游戏菜单',
    '',
    '/21点 — 按默认注开局',
    '/21点 金额 — 指定注额开局',
    '/21点 状态 — 查看当前或最近一局',
    '/刮刮卡 — 开一张 3×3 刮刮卡',
    '/刮刮卡 状态 — 查看当前或最近一张刮刮卡',
    '/签到 — 领取签到筹码',
    '/筹码 — 查看余额与 21 点战绩',
    '',
    `🎟️ 筹码系统：${config.chips_enabled ? '开启' : '关闭'}`,
    config.chips_enabled
      ? `下注范围 ${config.blackjack_min_bet}–${config.blackjack_max_bet}，默认 ${config.blackjack_default_bet}`
      : '当前所有新游戏免费，只看输赢',
    `🕒 牌局 ${Math.round(config.blackjack_timeout_seconds / 60)} 分钟无操作判负`,
    `🕒 刮刮卡：${config.chips_enabled ? `每张 ${config.scratchcard_cost} 筹码` : '当前免费'}，${config.scratchcard_timeout_seconds} 秒未操作自动刮完`,
    `🕒 局间冷却：${config.blackjack_cooldown_seconds} 秒（全群）`,
    '',
    '21点规则：',
    '· 要牌 / 停牌 / 起手加倍；加倍只补一张并自动停牌',
    '· 庄家补到 17 点，软 17 也停',
    '· Blackjack 按 3:2 赔付，半点向下取整；平局退注',
    '· 全群同时只有一桌，仅开局者能操作',
    '',
    '刮刮卡规则：',
    '· 每格独立：+30 1%、+10 3%、+5 10%，其余为符号',
    '· 付费局中奖当场入账；9 格刮完结束；超时自动刮完',
    '· 免费局奖金仅展示，不计入筹码',
    '· 与 21 点共享全群活跃局和局间冷却，仅开局者能操作',
  ].join('\n')
}
