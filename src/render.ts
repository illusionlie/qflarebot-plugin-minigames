import { button, keyboard, type Button, type OutgoingMessage } from '@qqbot/sdk'
import { canDouble, outcomeLabel, type BlackjackAction } from './blackjack.js'
import { formatCard, formatHand, handValue } from './cards.js'
import type { Config } from './config.js'
import type { Game } from './store.js'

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

function scoreText(cards: Parameters<typeof handValue>[0]): string {
  const { total, soft } = handValue(cards)
  return soft && total <= 21 ? `软 ${total}` : `${total} 点`
}

function countdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}

function actionButton(game: Game, action: BlackjackAction): Button {
  const data = `bj:${game.game_id}:${game.version}:${action}`
  return button.callback(ACTION_LABELS[action], data, {
    id: ACTION_IDS[action],
    permission: { type: 0, specify_user_ids: [game.user_id] },
    style: action === 'stand' ? 1 : 0,
    unsupportTips: '请改用 /21点 状态 查看牌局',
  })
}

function resultLine(game: Game): string {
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

export function renderBlackjack(game: Game, options: RenderOptions): OutgoingMessage {
  const playing = game.status === 'playing'
  const player = game.state.player
  const dealer = game.state.dealer
  const dealerHidden = playing && dealer.length > 1
  const lines = [
    playing ? '🎴 21点 · 进行中' : `🏁 21点 · ${outcomeLabel(game.result ?? 'loss')}`,
    `👤 ${escapeMarkdown(game.user_name || game.user_id)} · 牌局 ${game.game_id.slice(0, 8)}`,
    '',
    `🃏 你的牌：${formatHand(player)} — ${scoreText(player)}`,
    dealerHidden
      ? `🂠 庄家：${formatCard(dealer[0]!)}  ?? — 明牌 ${handValue([dealer[0]!]).total} 点`
      : `🂠 庄家：${formatHand(dealer)} — ${scoreText(dealer)}`,
    '',
    game.chips_enabled
      ? `💰 下注：${game.bet}${game.extra_charged ? '（已加倍）' : ''}`
      : `🆓 免费局（不消耗筹码）${game.state.doubled ? ' · 已加倍' : ''}`,
  ]

  if (options.balance !== undefined) lines.push(`🎟️ 你的余额：${options.balance}`)
  if (playing) lines.push(`⏳ 剩余时间：${countdown(game.expires_at - options.now)}`)
  if (!playing) lines.push(resultLine(game))

  const notes: string[] = []
  if (options.note) notes.push(options.note)
  if (game.chips_enabled && options.chipsCurrentlyEnabled === false) {
    notes.push('筹码系统当前已关闭，本局仍按开局时的原注结算。')
  }
  if (notes.length) lines.push('', ...notes.map((note) => `> ${note}`))

  if (!playing || !options.interactive) return { text: lines.join('\n') }

  const buttons = [actionButton(game, 'hit'), actionButton(game, 'stand')]
  const canAffordDouble = !game.chips_enabled || (options.balance ?? 0) >= game.bet
  if (canDouble(game.state) && canAffordDouble) buttons.push(actionButton(game, 'double'))

  return { text: lines.join('\n'), keyboard: keyboard([buttons]) }
}

export function renderHelp(config: Config): string {
  return [
    '🎮 小游戏菜单',
    '',
    '/21点 — 按默认注开局',
    '/21点 金额 — 指定注额开局',
    '/21点 状态 — 查看当前或最近一局',
    '/签到 — 领取签到筹码',
    '/筹码 — 查看余额与 21 点战绩',
    '',
    `🎟️ 筹码系统：${config.chips_enabled ? '开启' : '关闭'}`,
    config.chips_enabled
      ? `下注范围 ${config.blackjack_min_bet}–${config.blackjack_max_bet}，默认 ${config.blackjack_default_bet}`
      : '当前所有新游戏免费，只看输赢',
    `🕒 牌局 ${Math.round(config.blackjack_timeout_seconds / 60)} 分钟无操作判负`,
    '',
    '21点规则：',
    '· 要牌 / 停牌 / 起手加倍；加倍只补一张并自动停牌',
    '· 庄家补到 17 点，软 17 也停',
    '· Blackjack 按 3:2 赔付，半点向下取整；平局退注',
    '· 全群同时只有一桌，仅开局者能操作',
  ].join('\n')
}
