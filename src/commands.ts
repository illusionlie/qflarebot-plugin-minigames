import type {
  ButtonInput,
  CommandInput,
  EventInput,
  OutgoingMessage,
  PluginContext,
  Session,
} from '@qqbot/sdk'
import type { BlackjackAction } from './blackjack.js'
import { configProblem, type Config } from './config.js'
import {
  applyBlackjackAction,
  getActiveGame,
  getBlackjackStats,
  getGame,
  latestGame,
  startBlackjack,
  type Game,
  type StartResult,
} from './store.js'
import { expireActiveGame } from './game-lifecycle.js'
import { parseRpsChoice, type RpsChoice } from './rps.js'
import { chooseRps, joinRps, startRpsPve, startRpsPvp } from './rps-store.js'
import {
  revealScratchcard,
  startScratchcard,
} from './scratchcard-store.js'
import { checkIn, getBalance, getLastCheckin } from './chips.js'
import {
  cacheMemberName,
  fallbackMemberName,
  getCachedMemberName,
  isUsableMemberName,
} from './member-names.js'
import { renderBlackjack, renderHelp, renderRps, renderScratchcard, type RenderOptions } from './render.js'

const GROUP_ONLY = '这个游戏只能在群里使用。'
const GAME_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const ACTION_BY_ID: Record<string, BlackjackAction> = {
  bj_hit: 'hit',
  bj_stand: 'stand',
  bj_double: 'double',
}

interface GroupInput {
  session: Session
  ctx: PluginContext<Config>
}

async function inGroup(
  input: GroupInput,
  handler: (group: GroupInput) => Promise<OutgoingMessage>,
): Promise<OutgoingMessage> {
  if (input.session.scene !== 'group') return GROUP_ONLY
  try {
    await cacheMemberName(
      input.ctx.db,
      input.session.targetId,
      input.session.userId,
      input.session.groupNickname ?? input.session.userName,
    )
    return await handler(input)
  } catch (error) {
    input.ctx.logger.error('小游戏处理命令出错', {
      error: error instanceof Error ? error.stack ?? error.message : String(error),
    })
    return '处理请求时出错，请稍后再试。'
  }
}

export async function groupMemberNameEvent(input: EventInput<Config>): Promise<void> {
  const { session, ctx } = input
  if (session.scene !== 'group') return
  try {
    await cacheMemberName(
      ctx.db,
      session.targetId,
      session.userId,
      session.groupNickname ?? session.userName,
    )
  } catch (error) {
    ctx.logger.warn('群成员昵称缓存失败', {
      groupId: session.targetId,
      userId: session.userId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

function formatWait(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时 ${minutes % 60} 分`
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`
}

function parseBet(text: string): number | undefined {
  if (!/^\d+$/.test(text)) return undefined
  const value = Number(text)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function startProblem(
  reason: Extract<StartResult, { ok: false }>['reason'],
  balance?: number,
  retryAfterMs?: number,
): string {
  switch (reason) {
    case 'busy':
      return '本群已经有一局游戏正在进行，请先等它结束，或用 /21点 状态、/刮刮卡 状态、/猜拳 状态 查看。'
    case 'cooldown':
      return `本群局间冷却中，请等待 ${formatWait(retryAfterMs ?? 0)} 后再开下一局。`
    case 'insufficient':
      return `筹码不足：当前余额 ${balance ?? 0}。先发 /签到，或等下一局再试。`
    case 'invalid_bet':
      return '下注金额必须是正整数。'
    case 'config':
      return '插件配置有误，请让管理员检查筹码与游戏设置。'
    default:
      return '刚才有人同时操作了游戏，请再试一次。'
  }
}

function renderActiveGame(game: Game, options: RenderOptions): OutgoingMessage {
  switch (game.game_type) {
    case 'blackjack':
      return renderBlackjack(game, options)
    case 'scratchcard':
      return renderScratchcard(game, options)
    case 'rps':
      return renderRps(game, options)
  }
}

async function renderBusyGame(
  input: GroupInput,
  game: Game,
  now: number,
  balance?: number,
): Promise<OutgoingMessage> {
  const { session, ctx } = input
  const latestBalance = balance ?? await getBalance(ctx.db, session.targetId, session.userId)
  const isOwner = game.user_id === session.userId

  if (game.game_type === 'rps') {
    const participant = game.state.players.some((player) => player.id === session.userId)
    const canJoin = game.state.phase === 'waiting_accept' && !isOwner
    const note = game.state.phase === 'waiting_accept'
      ? isOwner
        ? '你已开启猜拳 PK，等待其他群友加入。'
        : '本群猜拳 PK 正在等待挑战者，点击加入即可参战。'
      : participant
        ? '你已加入这局猜拳。'
        : '本局猜拳正在进行，仅双方参与者可以出拳。'
    return renderRps(game, {
      now,
      balance: latestBalance,
      interactive: game.status === 'playing' && (participant || canJoin),
      viewerUserId: session.userId,
      chipsCurrentlyEnabled: ctx.config.chips_enabled,
      showProgress: true,
      note,
    })
  }

  return renderActiveGame(game, {
    now,
    balance: latestBalance,
    interactive: isOwner,
    chipsCurrentlyEnabled: ctx.config.chips_enabled,
    showProgress: true,
    note: isOwner ? '你已有一局正在进行。' : '本群已有游戏正在进行，仅开局者可以操作。',
  })
}

export function startCommand(input: CommandInput<Config>): Promise<OutgoingMessage> {
  return inGroup(input, async ({ session, ctx }) => {
    const problem = configProblem(ctx.config)
    if (problem) return `⚙️ ${problem}`

    const now = Date.now()
    const groupId = session.targetId
    await expireActiveGame(ctx.db, groupId, now)
    const active = await getActiveGame(ctx.db, groupId)
    if (active) return renderBusyGame(input, active, now)

    let bet: number | undefined
    if (ctx.config.chips_enabled) {
      const text = input.argText.trim()
      bet = text ? parseBet(text) : ctx.config.blackjack_default_bet
      if (bet === undefined) return '用法：/21点 [筹码]，例如 /21点 100。'
    }

    const result = await startBlackjack(
      ctx.db,
      ctx.config,
      { groupId, userId: session.userId, userName: session.userName, bet },
      now,
    )
    if (!result.ok) {
      if (result.reason === 'busy' && result.game) {
        return renderBusyGame(input, result.game, now, result.balance)
      }
      return startProblem(
        result.reason,
        'balance' in result ? result.balance : undefined,
        'retryAfterMs' in result ? result.retryAfterMs : undefined,
      )
    }

    return renderBlackjack(result.game, {
      now,
      balance: result.balance,
      interactive: result.game.status === 'playing',
      chipsCurrentlyEnabled: ctx.config.chips_enabled,
    })
  })
}

export function scratchcardCommand(input: CommandInput<Config>): Promise<OutgoingMessage> {
  return inGroup(input, async ({ session, ctx }) => {
    const problem = configProblem(ctx.config)
    if (problem) return `⚙️ ${problem}`
    if (input.argText.trim()) return '用法：/刮刮卡，不带参数。'

    const now = Date.now()
    const groupId = session.targetId
    await expireActiveGame(ctx.db, groupId, now)
    const active = await getActiveGame(ctx.db, groupId)
    if (active) return renderBusyGame(input, active, now)

    const result = await startScratchcard(
      ctx.db,
      ctx.config,
      { groupId, userId: session.userId, userName: session.userName },
      now,
    )
    if (!result.ok) {
      if (result.reason === 'busy' && result.game) {
        return renderBusyGame(input, result.game, now, result.balance)
      }
      return startProblem(
        result.reason,
        'balance' in result ? result.balance : undefined,
        'retryAfterMs' in result ? result.retryAfterMs : undefined,
      )
    }

    return renderScratchcard(result.game, {
      now,
      balance: result.balance,
      interactive: result.game.status === 'playing',
      chipsCurrentlyEnabled: ctx.config.chips_enabled,
      showProgress: false,
    })
  })
}

export function rpsCommand(input: CommandInput<Config>): Promise<OutgoingMessage> {
  return inGroup(input, async ({ session, ctx }) => {
    const problem = configProblem(ctx.config)
    if (problem) return `⚙️ ${problem}`

    const now = Date.now()
    const groupId = session.targetId
    await expireActiveGame(ctx.db, groupId, now)
    const active = await getActiveGame(ctx.db, groupId)
    if (active) return renderBusyGame(input, active, now)

    const text = input.argText.trim()
    const choice = text ? parseRpsChoice(text) ?? undefined : undefined
    if (text && !choice) return '用法：/猜拳 [石头|剪刀|布]，或 /猜拳 pk 开启 1v1。'

    const result = await startRpsPve(
      ctx.db,
      ctx.config,
      { groupId, userId: session.userId, userName: session.userName },
      now,
      choice,
    )
    if (!result.ok) {
      if (result.reason === 'busy' && result.game) {
        return renderBusyGame(input, result.game, now, result.balance)
      }
      return startProblem(
        result.reason,
        'balance' in result ? result.balance : undefined,
        'retryAfterMs' in result ? result.retryAfterMs : undefined,
      )
    }

    return renderRps(result.game, {
      now,
      balance: result.balance,
      interactive: result.game.status === 'playing',
      viewerUserId: session.userId,
      chipsCurrentlyEnabled: ctx.config.chips_enabled,
      showProgress: false,
    })
  })
}

export function rpsPkCommand(input: CommandInput<Config>): Promise<OutgoingMessage> {
  return inGroup(input, async ({ session, ctx }) => {
    const problem = configProblem(ctx.config)
    if (problem) return `⚙️ ${problem}`
    if (input.argText.trim()) return '用法：/猜拳 pk，不带其他参数。'

    const now = Date.now()
    const groupId = session.targetId
    await expireActiveGame(ctx.db, groupId, now)
    const active = await getActiveGame(ctx.db, groupId)
    if (active) return renderBusyGame(input, active, now)

    const result = await startRpsPvp(
      ctx.db,
      ctx.config,
      { groupId, userId: session.userId, userName: session.userName },
      now,
    )
    if (!result.ok) {
      if (result.reason === 'busy' && result.game) {
        return renderBusyGame(input, result.game, now, result.balance)
      }
      return startProblem(
        result.reason,
        'balance' in result ? result.balance : undefined,
        'retryAfterMs' in result ? result.retryAfterMs : undefined,
      )
    }

    return renderRps(result.game, {
      now,
      balance: result.balance,
      interactive: true,
      viewerUserId: session.userId,
      chipsCurrentlyEnabled: ctx.config.chips_enabled,
      showProgress: false,
    })
  })
}

export function rpsStatusCommand(input: CommandInput<Config>): Promise<OutgoingMessage> {
  return inGroup(input, async ({ session, ctx }) => {
    const now = Date.now()
    const groupId = session.targetId
    await expireActiveGame(ctx.db, groupId, now)
    const game = (await getActiveGame(ctx.db, groupId, 'rps')) ?? (await latestGame(ctx.db, groupId, 'rps'))
    if (!game) return '本群还没有猜拳记录。发 /猜拳 开始人机对局，或 /猜拳 pk 开启 1v1。'
    if (game.game_type !== 'rps') return '本群还没有猜拳记录。'

    const balance = await getBalance(ctx.db, groupId, session.userId)
    const participant = game.state.players.some((player) => player.id === session.userId)
    const canJoin = game.state.phase === 'waiting_accept' && game.user_id !== session.userId
    const note = game.status !== 'playing'
      ? undefined
      : game.state.phase === 'waiting_accept'
        ? game.user_id === session.userId
          ? '等待其他群友加入。'
          : '点击加入按钮即可参加这局 PK。'
        : participant
          ? '选择后即锁定，双方出完后统一结算。'
          : '仅双方参与者可以出拳。'
    return renderRps(game, {
      now,
      balance,
      interactive: game.status === 'playing',
      viewerUserId: session.userId,
      chipsCurrentlyEnabled: ctx.config.chips_enabled,
      showProgress: true,
      note,
    })
  })
}

export function statusCommand(input: CommandInput<Config>): Promise<OutgoingMessage> {
  return inGroup(input, async ({ session, ctx }) => {
    const now = Date.now()
    const groupId = session.targetId
    await expireActiveGame(ctx.db, groupId, now)
    const game = (await getActiveGame(ctx.db, groupId, 'blackjack')) ?? (await latestGame(ctx.db, groupId, 'blackjack'))
    if (!game) return '本群还没有 21 点记录。发 /21点 开一桌吧。'

    const balance = await getBalance(ctx.db, groupId, session.userId)
    const isOwner = game.user_id === session.userId
    return renderActiveGame(game, {
      now,
      balance,
      interactive: game.status === 'playing' && isOwner,
      chipsCurrentlyEnabled: ctx.config.chips_enabled,
      showProgress: true,
      note: game.status === 'playing' && !isOwner ? '仅开局者可以操作这局游戏。' : undefined,
    })
  })
}

export function scratchcardStatusCommand(input: CommandInput<Config>): Promise<OutgoingMessage> {
  return inGroup(input, async ({ session, ctx }) => {
    const now = Date.now()
    const groupId = session.targetId
    await expireActiveGame(ctx.db, groupId, now)
    const game = await latestGame(ctx.db, groupId, 'scratchcard')
    if (!game) return '本群还没有刮刮卡记录。发 /刮刮卡 开一张吧。'
    if (game.game_type !== 'scratchcard') return '本群还没有刮刮卡记录。发 /刮刮卡 开一张吧。'

    const balance = await getBalance(ctx.db, groupId, session.userId)
    const isOwner = game.user_id === session.userId
    return renderScratchcard(game, {
      now,
      balance,
      interactive: game.status === 'playing' && isOwner,
      chipsCurrentlyEnabled: ctx.config.chips_enabled,
      showProgress: true,
      note: game.status === 'playing' && !isOwner ? '仅开局者可以操作这张刮刮卡。' : undefined,
    })
  })
}

export function checkinCommand(input: CommandInput<Config>): Promise<OutgoingMessage> {
  return inGroup(input, async ({ session, ctx }) => {
    const problem = configProblem(ctx.config)
    if (problem) return `⚙️ ${problem}`

    const result = await checkIn(
      ctx.db,
      ctx.config,
      session.targetId,
      session.userId,
      Date.now(),
    )
    if (!result.ok) {
      return `🕒 还没到签到时间，请等待 ${formatWait(result.retryAfterMs)}。`
    }

    const lines = [
      `✅ 签到成功，获得 ${result.reward} 筹码`,
      `🎟️ 当前余额：${result.balance}`,
      `🕒 下次签到：${ctx.config.checkin_cooldown_seconds === 0 ? '现在' : `${formatWait(ctx.config.checkin_cooldown_seconds * 1000)} 后`}`,
    ]
    if (!ctx.config.chips_enabled) lines.push('筹码系统当前关闭，余额会保留到下次开启。')
    return lines.join('\n')
  })
}

export function walletCommand(input: CommandInput<Config>): Promise<OutgoingMessage> {
  return inGroup(input, async ({ session, ctx }) => {
    const problem = configProblem(ctx.config)
    if (problem) return `⚙️ ${problem}`

    const now = Date.now()
    const groupId = session.targetId
    const [balance, lastCheckinAt, stats] = await Promise.all([
      getBalance(ctx.db, groupId, session.userId),
      getLastCheckin(ctx.db, groupId, session.userId),
      getBlackjackStats(ctx.db, groupId, session.userId),
    ])
    const checkinText = lastCheckinAt === null
      ? '还未签到'
      : ctx.config.checkin_cooldown_seconds === 0
        ? '现在就可以再次签到'
        : `下次签到：${formatWait(lastCheckinAt + ctx.config.checkin_cooldown_seconds * 1000 - now)} 后`

    return [
      '🎟️ 我的筹码',
      `余额：${balance}`,
      `签到：${checkinText}`,
      '',
      '🃏 21点战绩：',
      `${stats.total} 局 · ${stats.wins} 胜 / ${stats.losses} 负 / ${stats.pushes} 平`,
      '',
      ctx.config.chips_enabled ? '筹码系统开启中，开局需要下注。' : '筹码系统关闭中，新游戏免费。',
    ].join('\n')
  })
}

export function helpCommand(input: CommandInput<Config>): OutgoingMessage {
  return renderHelp(input.ctx.config)
}

interface ButtonPayload {
  gameId: string
  version: number
  action: BlackjackAction
}

function parseButtonPayload(buttonId: string, data: string): ButtonPayload | undefined {
  const action = ACTION_BY_ID[buttonId]
  if (!action || data.length > 64) return undefined
  const parts = data.split(':')
  if (parts.length !== 4 || parts[0] !== 'bj') return undefined
  const [, gameId, versionText, dataAction] = parts
  if (!gameId || !GAME_ID_PATTERN.test(gameId)) return undefined
  if (!versionText || !/^[1-9]\d*$/.test(versionText)) return undefined
  const version = Number(versionText)
  if (!Number.isSafeInteger(version) || dataAction !== action) return undefined
  return { gameId, version, action }
}

interface ScratchcardButtonPayload {
  gameId: string
  cellIndex: number
}

function parseScratchcardButtonPayload(
  buttonId: string,
  data: string,
): ScratchcardButtonPayload | undefined {
  const match = /^sc_cell_([0-8])$/.exec(buttonId)
  if (!match || data.length > 64) return undefined
  const parts = data.split(':')
  if (parts[0] !== 'sc') return undefined

  let gameId: string
  let indexText: string
  if (parts.length === 3) {
    [, gameId = '', indexText = ''] = parts
  } else if (parts.length === 4) {
    const [, legacyGameId = '', versionText = '', legacyIndexText = ''] = parts
    if (!versionText || !/^[1-9]\d*$/.test(versionText)) return undefined
    const version = Number(versionText)
    if (!Number.isSafeInteger(version)) return undefined
    gameId = legacyGameId
    indexText = legacyIndexText
  } else {
    return undefined
  }

  if (!gameId || !GAME_ID_PATTERN.test(gameId)) return undefined
  if (!indexText || !/^[0-8]$/.test(indexText)) return undefined
  const cellIndex = Number(indexText)
  if (cellIndex !== Number(match[1])) return undefined
  return { gameId, cellIndex }
}

type RpsButtonPayload =
  | { kind: 'join'; gameId: string }
  | { kind: 'choice'; gameId: string; slot: 'pve' | 'p1' | 'p2'; choice: RpsChoice }

function parseRpsButtonPayload(buttonId: string, data: string): RpsButtonPayload | undefined {
  if (data.length > 64) return undefined
  const parts = data.split(':')
  if (parts.length < 3 || parts[0] !== 'rps') return undefined
  const gameId = parts[1] ?? ''
  if (!GAME_ID_PATTERN.test(gameId)) return undefined

  if (buttonId === 'rps_join') {
    return parts.length === 3 && parts[2] === 'join' ? { kind: 'join', gameId } : undefined
  }

  const match = /^rps_(?:(p1|p2)_)?(rock|paper|scissors)$/.exec(buttonId)
  if (!match || parts.length !== 4) return undefined
  const slot = (match[1] ?? 'pve') as 'pve' | 'p1' | 'p2'
  const choice = match[2] as RpsChoice
  if (parts[2] !== slot || parts[3] !== choice) return undefined
  return { kind: 'choice', gameId, slot, choice }
}

async function sendButtonMessage(
  input: ButtonInput<Config>,
  message: OutgoingMessage,
): Promise<void> {
  if (input.session.canReply) {
    const result = await input.session.reply(message)
    if (result.ok) return
  }
  const fallback = await input.session.send(message)
  if (!fallback.ok) {
    input.ctx.logger.warn('小游戏按钮消息发送失败', {
      status: fallback.status,
      code: fallback.code,
      error: fallback.error,
    })
  }
}

export async function blackjackButton(input: ButtonInput<Config>): Promise<OutgoingMessage | number | undefined> {
  if (input.session.scene !== 'group') return 4
  const payload = parseButtonPayload(input.buttonId, input.buttonData)
  if (!payload) return 1

  try {
    const { session, ctx } = input
    const now = Date.now()
    const game = await getGame(ctx.db, payload.gameId)
    if (!game || game.game_type !== 'blackjack') return 1
    if (game.group_id !== session.targetId || game.user_id !== session.userId) return 4

    const balance = await getBalance(ctx.db, session.targetId, session.userId)
    if (game.status === 'finished') {
      await sendButtonMessage(input, renderBlackjack(game, {
        now,
        balance,
        interactive: false,
        chipsCurrentlyEnabled: ctx.config.chips_enabled,
        note: '这局已经结束，旧按钮不会再次结算。',
      }))
      return undefined
    }

    const result = await applyBlackjackAction(ctx.db, ctx.config, {
      groupId: session.targetId,
      userId: session.userId,
      gameId: payload.gameId,
      expectedVersion: payload.version,
      action: payload.action,
    }, now)

    if (!result.ok) {
      if (result.game) {
        if (result.game.game_type !== 'blackjack') return 1
        const note = result.reason === 'expired'
          ? '这局已经超时判负。'
          : result.reason === 'insufficient'
            ? `余额不足，无法加倍。当前余额：${result.balance ?? 0}`
            : result.reason === 'cannot_double'
              ? '现在不能加倍：只能在起手两张牌时加倍一次。'
              : '牌局状态刚刚发生变化，请再看一眼最新牌面。'
        await sendButtonMessage(input, renderBlackjack(result.game, {
          now,
          balance: result.balance ?? balance,
          interactive: result.game.status === 'playing',
          chipsCurrentlyEnabled: ctx.config.chips_enabled,
          note,
        }))
        return undefined
      }
      return result.reason === 'forbidden' ? 4 : 1
    }

    const nextBalance = await getBalance(ctx.db, session.targetId, session.userId)
    await sendButtonMessage(input, renderBlackjack(result.game, {
      now,
      balance: nextBalance,
      interactive: result.game.status === 'playing',
      chipsCurrentlyEnabled: ctx.config.chips_enabled,
      note: result.stale
        ? result.game.result === 'timeout'
          ? '这局已经超时判负，旧操作没有生效。'
          : '操作太快，已按最新牌面处理。'
        : undefined,
    }))
    return undefined
  } catch (error) {
    ctxLoggerError(input.ctx, error)
    await sendButtonMessage(input, '处理牌局操作时出错，请用 /21点 状态 确认当前状态。')
    return undefined
  }
}

export async function scratchcardButton(input: ButtonInput<Config>): Promise<OutgoingMessage | number | undefined> {
  if (input.session.scene !== 'group') return 4
  const payload = parseScratchcardButtonPayload(input.buttonId, input.buttonData)
  if (!payload) return 1

  try {
    const { session, ctx } = input
    const now = Date.now()
    const game = await getGame(ctx.db, payload.gameId)
    if (!game || game.game_type !== 'scratchcard') return 1
    if (game.group_id !== session.targetId || game.user_id !== session.userId) return 4
    if (game.status === 'finished') return 3

    const result = await revealScratchcard(ctx.db, {
      groupId: session.targetId,
      userId: session.userId,
      gameId: payload.gameId,
      cellIndex: payload.cellIndex,
    }, now)

    if (!result.ok) {
      switch (result.reason) {
        case 'not_found':
          return 1
        case 'forbidden':
          return 4
        case 'conflict':
          return 2
        case 'already_revealed':
        case 'expired':
          return 3
      }
    }

    if (result.completed) {
      return renderScratchcard(result.game, {
        now,
        balance: result.balance,
        interactive: false,
        chipsCurrentlyEnabled: ctx.config.chips_enabled,
        showProgress: true,
      })
    }
    if (result.game.status === 'finished') return 3
    return result.stale ? 2 : undefined
  } catch (error) {
    ctxLoggerError(input.ctx, error)
    return 1
  }
}

async function resolveRpsJoinName(input: ButtonInput<Config>): Promise<string> {
  const { session, ctx } = input
  const direct = session.groupNickname?.trim() || session.userName?.trim()
  if (isUsableMemberName(direct, session.userId)) {
    await cacheMemberName(ctx.db, session.targetId, session.userId, direct)
    return direct
  }

  const cached = await getCachedMemberName(ctx.db, session.targetId, session.userId)
  if (cached) return cached

  try {
    const member = await ctx.api.group.member(session.targetId, session.userId)
    if (isUsableMemberName(member.username, session.userId)) {
      await cacheMemberName(ctx.db, session.targetId, session.userId, member.username)
      return member.username.trim()
    }
  } catch (error) {
    ctx.logger.warn('猜拳加入者昵称查询失败', {
      groupId: session.targetId,
      userId: session.userId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
  return fallbackMemberName(session.userId)
}

export async function rpsButton(input: ButtonInput<Config>): Promise<OutgoingMessage | number | undefined> {
  if (input.session.scene !== 'group') return 4
  const payload = parseRpsButtonPayload(input.buttonId, input.buttonData)
  if (!payload) return 1

  try {
    const { session, ctx } = input
    const now = Date.now()
    const game = await getGame(ctx.db, payload.gameId)
    if (!game || game.game_type !== 'rps') return 1
    if (game.group_id !== session.targetId) return 4
    if (game.status === 'finished') return 3

    if (payload.kind === 'join') {
      if (game.state.mode !== 'pvp' || game.state.phase !== 'waiting_accept') return 3
      const result = await joinRps(ctx.db, {
        groupId: session.targetId,
        userId: session.userId,
        userName: await resolveRpsJoinName(input),
        gameId: game.game_id,
      }, now)
      if (!result.ok) {
        switch (result.reason) {
          case 'not_found':
            return 1
          case 'forbidden':
            return 3
          case 'self':
            return 4
          case 'insufficient':
            return `筹码不足：当前余额 ${result.balance ?? 0}，无法加入猜拳 PK。`
          case 'expired':
          case 'already_joined':
          case 'finished':
            return 3
          case 'conflict':
            return 2
        }
      }
      await sendButtonMessage(input, renderRps(result.game, {
        now,
        balance: result.balance,
        interactive: true,
        viewerUserId: session.userId,
        chipsCurrentlyEnabled: ctx.config.chips_enabled,
        showProgress: true,
        note: '双方已就位，请分别选择；出拳后不会提前展示。',
      }))
      return undefined
    }

    const expectedSlot = game.state.mode === 'pve' ? 'pve' : payload.slot
    if (payload.slot !== expectedSlot || (game.state.mode === 'pve' && payload.slot !== 'pve')) return 1
    if (game.state.mode === 'pvp' && payload.slot === 'pve') return 1
    const expectedPlayerIndex = payload.slot === 'p2' ? 1 : 0
    if (game.state.players[expectedPlayerIndex]?.id !== session.userId) return 4

    const result = await chooseRps(ctx.db, {
      groupId: session.targetId,
      userId: session.userId,
      gameId: game.game_id,
      choice: payload.choice,
    }, now)
    if (!result.ok) {
      switch (result.reason) {
        case 'not_found':
          return 1
        case 'forbidden':
          return 4
        case 'expired':
        case 'already_chosen':
        case 'finished':
          return 3
        case 'conflict':
          return 2
      }
    }

    if (!result.completed) return undefined
    return renderRps(result.game, {
      now,
      balance: result.balance,
      interactive: false,
      viewerUserId: session.userId,
      chipsCurrentlyEnabled: ctx.config.chips_enabled,
      showProgress: true,
    })
  } catch (error) {
    ctxLoggerError(input.ctx, error)
    return 1
  }
}

function ctxLoggerError(ctx: PluginContext<Config>, error: unknown): void {
  ctx.logger.error('小游戏按钮处理出错', {
    error: error instanceof Error ? error.stack ?? error.message : String(error),
  })
}
