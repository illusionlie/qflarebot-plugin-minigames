import { button, keyboard, type Button, type OutgoingMessage } from '@qqbot/sdk'
import { canDouble, outcomeLabel, type BlackjackAction } from './blackjack.js'
import { formatCard, handValue } from './cards.js'
import type { Config } from './config.js'
import { RPS_BOT_ID, rpsChoiceEmoji, rpsChoiceLabel, type RpsChoice } from './rps.js'
import type { BlackjackGame, RpsGame, ScratchGame } from './store.js'

export interface RenderOptions {
  now: number
  balance?: number
  interactive?: boolean
  note?: string
  chipsCurrentlyEnabled?: boolean
  showProgress?: boolean
  viewerUserId?: string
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

function scratchcardCellResult(cell: ScratchGame['state']['cells'][number] | undefined): string {
  if (!cell) return '？'
  return cell.prize > 0 ? `+${cell.prize}` : cell.symbol
}

function scratchcardCellLabel(game: ScratchGame, index: number): string {
  if (!scratchcardCellVisible(game, index)) return '？'
  return scratchcardCellResult(game.state.cells[index])
}

function scratchcardPrize(game: ScratchGame): number {
  return game.state.cells.reduce(
    (total, cell, index) => total + (scratchcardCellVisible(game, index) ? cell.prize : 0),
    0,
  )
}

function scratchcardButton(game: ScratchGame, index: number): Button {
  return button.callback(scratchcardCellLabel(game, index), `sc:${game.game_id}:${index}`, {
    id: `sc_cell_${index}`,
    visitedLabel: scratchcardCellResult(game.state.cells[index]),
    permission: { type: 0, specify_user_ids: [game.user_id] },
    unsupportTips: '请改用 /刮刮卡 状态 查看最新刮刮卡',
  })
}

function renderScratchcardContent(
  game: ScratchGame,
  options: RenderOptions,
): { text: string; markdown: string } {
  const playing = game.status === 'playing'
  const showProgress = options.showProgress ?? true
  const revealed = game.state.cells.filter((cell) => cell.revealed).length
  const prize = scratchcardPrize(game)
  const title = playing
    ? '🎁 刮刮卡 · 进行中'
    : game.result === 'timeout'
      ? '🎁 刮刮卡 · 超时自动刮完'
      : '🎁 刮刮卡 · 已完成'
  const plainPlayer = (game.user_name || game.user_id).replace(/\s+/g, ' ').trim()
  const textDetails: string[] = []
  const markdownDetails: string[] = []
  const addDetail = (label: string, value: string) => {
    textDetails.push(`${label}：${value}`)
    markdownDetails.push(`**${label}**　${value}`)
  }

  if (showProgress) {
    addDetail('📋 进度', `${playing ? revealed : 9}/9`)
    if (game.chips_enabled) addDetail('🎟️ 累计奖金', String(prize))
  }
  if (game.chips_enabled) {
    addDetail('💰 成本', String(game.bet))
    if (showProgress) addDetail('📈 净收益', String(prize - game.bet))
    if (options.balance !== undefined && options.chipsCurrentlyEnabled !== false) {
      addDetail('🎫 你的余额', String(options.balance))
    }
  }
  if (showProgress && playing) addDetail('⏳ 剩余时间', countdown(game.expires_at - options.now))

  const notes: string[] = []
  if (options.note && showProgress) notes.push(options.note)
  if (showProgress && game.chips_enabled && options.chipsCurrentlyEnabled === false) {
    notes.push('筹码系统当前已关闭，本局仍按开局时的原成本结算。')
  }

  const text = [
    title,
    `👤 ${plainPlayer}`,
    ...(textDetails.length ? ['', ...textDetails] : []),
    ...(notes.length ? ['', ...notes.map((note) => `📌 ${note}`)] : []),
  ].join('\n')
  const markdown = [
    `## ${title}`,
    '',
    `**玩家**　${escapeMarkdown(plainPlayer)}`,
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

function rpsChoiceButton(
  game: RpsGame,
  slot: 'pve' | 'p1' | 'p2',
  playerIndex: number,
  choice: RpsChoice,
): Button {
  const player = game.state.players[playerIndex]
  if (!player) throw new Error('猜拳按钮缺少对应玩家')
  const prefix = slot === 'pve' ? 'rps' : `rps_${slot}`
  return button.callback(`${rpsChoiceEmoji(choice)} ${rpsChoiceLabel(choice)}`, `rps:${game.game_id}:${slot}:${choice}`, {
    id: `${prefix}_${choice}`,
    visitedLabel: '已出拳',
    permission: { type: 0, specify_user_ids: [player.id] },
    unsupportTips: '请改用 /猜拳 状态查看最新对局',
  })
}

function rpsJoinButton(game: RpsGame): Button {
  return button.callback('加入对局', `rps:${game.game_id}:join`, {
    id: 'rps_join',
    visitedLabel: '已加入',
    permission: { type: 2 },
    style: 1,
    unsupportTips: '请改用 /猜拳 状态查看最新对局',
  })
}

function rpsChoiceText(choice: RpsChoice | null): string {
  return choice ? `${rpsChoiceEmoji(choice)} ${rpsChoiceLabel(choice)}` : '未出拳'
}

function rpsResultLine(game: RpsGame, markdown = false): string {
  if (game.result === 'timeout') {
    return game.chips_enabled
      ? `⏰ 超时未完成，已全额退还 ${game.payout} 筹码`
      : '⏰ 超时未完成，本局结束'
  }
  if (game.result !== 'complete') return ''
  if (game.state.winnerId === null) {
    return game.chips_enabled
      ? `🤝 平局，双方各退还 ${game.bet} 筹码`
      : '🤝 平局'
  }

  if (game.state.mode === 'pve') {
    const human = game.state.players[0]
    if (!human) return ''
    if (game.state.winnerId === human.id) {
      return game.chips_enabled
        ? `🎉 你赢了！返还 ${human.payout} 筹码`
        : '🎉 你赢了！'
    }
    if (game.state.winnerId === RPS_BOT_ID) {
      return game.chips_enabled
        ? `💥 机器人赢了，本局 ${game.bet} 筹码不返还`
        : '💥 机器人赢了'
    }
    return ''
  }

  const winner = game.state.players.find((player) => player.id === game.state.winnerId)
  if (!winner) return ''
  const winnerName = (winner.name || winner.id).replace(/\s+/g, ' ').trim()
  const displayName = markdown ? escapeMarkdown(winnerName) : winnerName
  return game.chips_enabled
    ? `🎉 ${displayName} 获胜！返还 ${winner.payout} 筹码`
    : `🎉 ${displayName} 获胜！`
}

function renderRpsContent(
  game: RpsGame,
  options: RenderOptions,
): { text: string; markdown: string } {
  const playing = game.status === 'playing'
  const showProgress = options.showProgress ?? true
  const title = playing
    ? game.state.mode === 'pvp'
      ? game.state.phase === 'waiting_accept'
        ? '✊ 猜拳 PK · 等待挑战者'
        : '✊ 猜拳 PK · 等待出拳'
      : '✊ 猜拳 · 人机对局'
    : game.result === 'timeout'
      ? '✊ 猜拳 · 超时退还'
      : '✊ 猜拳 · 结算'
  const textDetails: string[] = []
  const markdownDetails: string[] = []
  const addDetail = (label: string, value: string) => {
    textDetails.push(`${label}：${value}`)
    markdownDetails.push(`**${label}**　${value}`)
  }

  if (game.chips_enabled) addDetail('💰 单人赌注', String(game.bet))
  if (options.balance !== undefined && options.chipsCurrentlyEnabled !== false) {
    addDetail('🎟️ 你的余额', String(options.balance))
  }
  if (playing && showProgress) addDetail('⏳ 剩余时间', countdown(game.expires_at - options.now))

  const textPlayers: string[] = []
  const markdownPlayers: string[] = []
  game.state.players.forEach((player, index) => {
    const plainName = (player.name || player.id).replace(/\s+/g, ' ').trim()
    const zone = game.state.mode === 'pvp' ? (index === 0 ? '上方' : '下方') : '你'
    const choice = playing && player.choice ? '已出拳' : rpsChoiceText(player.choice)
    const payout = !playing && game.chips_enabled ? `　返还 ${player.payout}` : ''
    textPlayers.push(`${zone} · ${plainName}　${choice}${payout}`)
    markdownPlayers.push(`**${zone} · ${escapeMarkdown(plainName)}**　${choice}${payout}`)
  })

  if (game.state.mode === 'pve' && game.state.botChoice) {
    textPlayers.push(`机器人　${rpsChoiceText(game.state.botChoice)}`)
    markdownPlayers.push(`**机器人**　${rpsChoiceText(game.state.botChoice)}`)
  }

  const notes: string[] = []
  if (options.note) notes.push(options.note)
  if (game.chips_enabled && options.chipsCurrentlyEnabled === false) {
    notes.push('筹码系统当前已关闭，本局仍按开局时的赌注与返还规则结算。')
  }

  const result = playing ? '' : rpsResultLine(game)
  const markdownResult = playing ? '' : rpsResultLine(game, true)
  const text = [
    title,
    ...(textDetails.length ? ['', ...textDetails] : []),
    '',
    ...textPlayers,
    ...(result ? ['', result] : []),
    ...(notes.length ? ['', ...notes.map((note) => `📌 ${note}`)] : []),
  ].join('\n')
  const markdown = [
    `## ${title}`,
    ...(markdownDetails.length ? ['', ...markdownDetails] : []),
    '',
    ...markdownPlayers,
    ...(markdownResult ? ['', `**${markdownResult}**`] : []),
    ...(notes.length ? ['', ...notes.map((note) => `> ${escapeMarkdown(note)}`)] : []),
  ].join('\n')
  return { text, markdown }
}

export function renderRps(game: RpsGame, options: RenderOptions): OutgoingMessage {
  const playing = game.status === 'playing'
  const content = renderRpsContent(game, options)
  const message = { text: content.text, markdown: { content: content.markdown } }
  if (!playing || !options.interactive) return message

  if (game.state.phase === 'waiting_accept') {
    if (options.viewerUserId === game.user_id) return message
    return { ...message, keyboard: keyboard([[rpsJoinButton(game)]]) }
  }

  const rows: Button[][] = []
  game.state.players.forEach((player, index) => {
    if (player.choice) return
    const slot = game.state.mode === 'pve' ? 'pve' : index === 0 ? 'p1' : 'p2'
    rows.push((['rock', 'paper', 'scissors'] as const).map((choice) => (
      rpsChoiceButton(game, slot, index, choice)
    )))
  })
  if (rows.length === 0) return message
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
    '/猜拳 — 与机器人猜拳，点击按钮选择',
    '/猜拳 石头|剪刀|布 — 直接与机器人结算',
    '/猜拳 pk — 开启 1v1 猜拳房间',
    '/猜拳 状态 — 查看当前或最近一局',
    '/签到 — 领取签到筹码',
    '/筹码 — 查看余额与 21 点战绩',
    '',
    `🎟️ 筹码系统：${config.chips_enabled ? '开启' : '关闭'}`,
    config.chips_enabled
      ? `下注范围 ${config.blackjack_min_bet}–${config.blackjack_max_bet}，默认 ${config.blackjack_default_bet}`
      : '筹码关闭中，仅查看游戏结果',
    `🕒 牌局 ${Math.round(config.blackjack_timeout_seconds / 60)} 分钟无操作判负`,
    `🕒 刮刮卡：${config.chips_enabled ? `每张 ${config.scratchcard_cost} 筹码，` : ''}${config.scratchcard_timeout_seconds} 秒未操作自动刮完`,
    `🕒 猜拳：${config.chips_enabled ? `单人固定 ${config.rps_cost} 筹码，` : ''}${config.rps_timeout_seconds} 秒超时全额退款`,
    `🕒 21 点局间冷却：${config.blackjack_cooldown_seconds} 秒（全群）`,
    `🕒 刮刮卡局间冷却：${config.scratchcard_cooldown_seconds} 秒（全群）`,
    `🕒 猜拳局间冷却：${config.rps_cooldown_seconds} 秒（全群）`,
    '',
    '21点规则：',
    '· 要牌 / 停牌 / 起手加倍；加倍只补一张并自动停牌',
    '· 庄家补到 17 点，软 17 也停',
    '· Blackjack 按 3:2 赔付，半点向下取整；平局退注',
    '· 全群同时只有一桌，仅开局者能操作',
    '',
    '刮刮卡规则：',
    '· 每格独立：+30 1%、+10 3%、+5 10%，其余为符号',
    '· 逐格点击静默更新，9 格全部完成后统一结算；超时自动刮完',
    '· 与 21 点共享全群活跃局，仅开局者能操作',
    '',
    '猜拳规则：',
    '· 石头胜剪刀，剪刀胜布，布胜石头；相同为平局',
    '· 人机获胜返还双倍赌注，平局退本金；机器人视为无限筹码庄家',
    '· PK 由其他群友点击加入，双方分别出拳后统一结算',
    '· 一方出拳即锁定，结算前不展示选择；超时全额退还已扣筹码',
    '· 与 21 点、刮刮卡共享全群活跃局',
  ].join('\n')
}
