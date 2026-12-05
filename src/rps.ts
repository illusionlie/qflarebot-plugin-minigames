import type { RandomSource } from './cards.js'

export type RpsChoice = 'rock' | 'paper' | 'scissors'
export const RPS_BOT_ID = '__bot__'
export type RpsMode = 'pve' | 'pvp'
export type RpsPhase = 'waiting_accept' | 'waiting_choices' | 'finished'
export type RpsOutcome = 'complete' | 'timeout'

export interface RpsPlayer {
  id: string
  name: string
  choice: RpsChoice | null
  payout: number
  debitRef?: string
}

export interface RpsState {
  mode: RpsMode
  phase: RpsPhase
  players: RpsPlayer[]
  botChoice: RpsChoice | null
  winnerId: string | null
}

const defaultRandom: RandomSource = () => {
  const values = new Uint32Array(1)
  crypto.getRandomValues(values)
  return values[0]! / 2 ** 32
}

function assertMode(mode: RpsMode): void {
  if (mode !== 'pve' && mode !== 'pvp') {
    throw new Error('无效的石头剪刀布模式')
  }
}

function assertHumanPlayerId(id: string): void {
  if (id === RPS_BOT_ID) {
    throw new Error('机器人 ID 不能用于人类玩家')
  }
}

function isRpsChoice(value: unknown): value is RpsChoice {
  return value === 'rock' || value === 'paper' || value === 'scissors'
}

function assertState(state: RpsState): void {
  assertMode(state.mode)
  if (state.phase !== 'waiting_accept' && state.phase !== 'waiting_choices' && state.phase !== 'finished') {
    throw new Error('无效的石头剪刀布阶段')
  }
  if (!Array.isArray(state.players) || state.players.length === 0) {
    throw new Error('石头剪刀布牌局缺少玩家')
  }

  if (state.mode === 'pve') {
    if (state.players.length !== 1 || state.phase === 'waiting_accept') {
      throw new Error('人机牌局状态无效')
    }
  } else {
    if (state.players.length > 2) {
      throw new Error('玩家对战牌局不能有第三名玩家')
    }
    if (state.phase === 'waiting_accept' && state.players.length !== 1) {
      throw new Error('等待接受的玩家对战牌局只能有一名玩家')
    }
    if (state.phase === 'waiting_choices' && state.players.length !== 2) {
      throw new Error('选择阶段的玩家对战牌局必须有两名玩家')
    }
  }

  const playerIds = new Set<string>()
  for (const player of state.players) {
    assertHumanPlayerId(player.id)
    if (playerIds.has(player.id)) {
      throw new Error('牌局中不能出现重复玩家')
    }
    playerIds.add(player.id)
    if (player.choice !== null && !isRpsChoice(player.choice)) {
      throw new Error('玩家手势无效')
    }
  }

  if (state.botChoice !== null && !isRpsChoice(state.botChoice)) {
    throw new Error('机器人手势无效')
  }
}

function cloneState(state: RpsState): RpsState {
  return {
    ...state,
    players: state.players.map((player) => ({ ...player })),
  }
}

function assertBet(bet: number): void {
  if (!Number.isSafeInteger(bet) || bet < 0) {
    throw new Error('下注必须是非负安全整数')
  }
}

function choiceBeats(choice: RpsChoice, opponent: RpsChoice): boolean {
  return (choice === 'rock' && opponent === 'scissors')
    || (choice === 'paper' && opponent === 'rock')
    || (choice === 'scissors' && opponent === 'paper')
}

export function createRpsState(
  mode: RpsMode,
  player: {
    id: string
    name: string
    debitRef?: string
  },
): RpsState {
  assertMode(mode)
  assertHumanPlayerId(player.id)

  return {
    mode,
    phase: mode === 'pve' ? 'waiting_choices' : 'waiting_accept',
    players: [{
      id: player.id,
      name: player.name,
      choice: null,
      payout: 0,
      ...(player.debitRef === undefined ? {} : { debitRef: player.debitRef }),
    }],
    botChoice: null,
    winnerId: null,
  }
}

export function joinRpsState(
  state: RpsState,
  player: {
    id: string
    name: string
    debitRef?: string
  },
): RpsState {
  assertState(state)
  if (state.mode !== 'pvp' || state.phase !== 'waiting_accept') {
    throw new Error('当前牌局不能接受新玩家')
  }
  assertHumanPlayerId(player.id)
  if (state.players.some((current) => current.id === player.id)) {
    throw new Error('不能和自己对战')
  }
  if (state.players.length >= 2) {
    throw new Error('牌局不能有第三名玩家')
  }

  const next = cloneState(state)
  next.phase = 'waiting_choices'
  next.players.push({
    id: player.id,
    name: player.name,
    choice: null,
    payout: 0,
    ...(player.debitRef === undefined ? {} : { debitRef: player.debitRef }),
  })
  return next
}

export function selectRpsChoice(
  state: RpsState,
  playerId: string,
  choice: RpsChoice,
): RpsState {
  assertState(state)
  if (state.phase !== 'waiting_choices') {
    throw new Error('当前牌局不能选择手势')
  }
  if (!isRpsChoice(choice)) {
    throw new Error('无效的手势')
  }

  const playerIndex = state.players.findIndex((player) => player.id === playerId)
  if (playerIndex === -1) {
    throw new Error('只有本局玩家才能选择手势')
  }
  if (state.players[playerIndex]!.choice !== null) {
    throw new Error('手势已经锁定，不能修改')
  }

  const next = cloneState(state)
  next.players[playerIndex] = { ...next.players[playerIndex]!, choice }
  return next
}

export function finishRps(
  state: RpsState,
  bet: number,
  chipsEnabled: boolean,
): RpsState {
  assertBet(bet)
  assertState(state)
  if (state.phase !== 'waiting_choices') {
    throw new Error('当前牌局不能结算')
  }
  if (state.players.some((player) => player.choice === null)) {
    throw new Error('仍有玩家没有选择手势')
  }

  let winnerId: string | null
  if (state.mode === 'pve') {
    if (state.botChoice === null) {
      throw new Error('人机牌局缺少机器人手势')
    }
    const player = state.players[0]!
    const playerChoice = player.choice!
    if (playerChoice === state.botChoice) {
      winnerId = null
    } else {
      winnerId = choiceBeats(playerChoice, state.botChoice) ? player.id : RPS_BOT_ID
    }
  } else {
    const first = state.players[0]!
    const second = state.players[1]!
    const firstChoice = first.choice!
    const secondChoice = second.choice!
    if (firstChoice === secondChoice) {
      winnerId = null
    } else {
      winnerId = choiceBeats(firstChoice, secondChoice) ? first.id : second.id
    }
  }

  const next = cloneState(state)
  next.phase = 'finished'
  next.winnerId = winnerId
  next.players = next.players.map((player) => {
    let payout = 0
    if (chipsEnabled) {
      if (winnerId === null) payout = bet
      else if (player.id === winnerId) payout = 2 * bet
    }
    return { ...player, payout }
  })
  return next
}

export function timeoutRpsState(
  state: RpsState,
  bet: number,
  chipsEnabled: boolean,
): RpsState {
  assertBet(bet)
  assertState(state)
  if (state.phase === 'finished') {
    throw new Error('牌局已经结束，不能重复超时结算')
  }

  const next = cloneState(state)
  next.phase = 'finished'
  next.winnerId = null
  next.players = next.players.map((player) => ({
    ...player,
    payout: chipsEnabled ? bet : 0,
  }))
  return next
}

export function randomRpsChoice(random: RandomSource = defaultRandom): RpsChoice {
  const value = random()
  if (!Number.isFinite(value) || value < 0 || value >= 1) {
    throw new Error('随机源必须返回 [0, 1) 范围内的有限数值')
  }

  if (value < 1 / 3) return 'rock'
  if (value < 2 / 3) return 'paper'
  return 'scissors'
}

export function parseRpsChoice(input: string): RpsChoice | null {
  switch (input.trim().toLowerCase()) {
    case '石头':
    case '✊':
    case 'rock':
      return 'rock'
    case '布':
    case '✋':
    case 'paper':
      return 'paper'
    case '剪刀':
    case '✌️':
    case '✌':
    case 'scissors':
      return 'scissors'
    default:
      return null
  }
}

export function rpsChoiceLabel(choice: RpsChoice): string {
  switch (choice) {
    case 'rock':
      return '石头'
    case 'paper':
      return '布'
    case 'scissors':
      return '剪刀'
  }
}

export function rpsChoiceEmoji(choice: RpsChoice): string {
  switch (choice) {
    case 'rock':
      return '✊'
    case 'paper':
      return '✋'
    case 'scissors':
      return '✌️'
  }
}
