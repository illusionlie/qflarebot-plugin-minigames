import { describe, expect, it, vi } from 'vitest'
import {
  RPS_BOT_ID,
  createRpsState,
  finishRps,
  joinRpsState,
  parseRpsChoice,
  randomRpsChoice,
  rpsChoiceEmoji,
  rpsChoiceLabel,
  selectRpsChoice,
  timeoutRpsState,
  type RpsChoice,
  type RpsMode,
  type RpsPhase,
  type RpsState,
} from './rps.js'

describe('石头剪刀布', () => {
  it('为人机和玩家对战创建正确的初始状态', () => {
    expect(createRpsState('pve', { id: 'alice', name: 'Alice' })).toEqual({
      mode: 'pve',
      phase: 'waiting_choices',
      players: [{ id: 'alice', name: 'Alice', choice: null, payout: 0 }],
      botChoice: null,
      winnerId: null,
    })
    expect(createRpsState('pvp', { id: 'alice', name: 'Alice' })).toEqual({
      mode: 'pvp',
      phase: 'waiting_accept',
      players: [{ id: 'alice', name: 'Alice', choice: null, payout: 0 }],
      botChoice: null,
      winnerId: null,
    })
    expect(createRpsState('pve', {
      id: 'carol',
      name: 'Carol',
      debitRef: 'debit-create-1',
    }).players[0]?.debitRef).toBe('debit-create-1')
    expect(RPS_BOT_ID).toBe('__bot__')
  })

  it('解析中文、emoji 和英文手势，并忽略首尾空白与大小写', () => {
    expect(parseRpsChoice(' 石头 ')).toBe('rock')
    expect(parseRpsChoice('剪刀')).toBe('scissors')
    expect(parseRpsChoice('布')).toBe('paper')
    expect(parseRpsChoice('✊')).toBe('rock')
    expect(parseRpsChoice('✋')).toBe('paper')
    expect(parseRpsChoice('✌️')).toBe('scissors')
    expect(parseRpsChoice('✌')).toBe('scissors')
    expect(parseRpsChoice(' RoCk ')).toBe('rock')
    expect(parseRpsChoice('PAPER')).toBe('paper')
    expect(parseRpsChoice('Scissors')).toBe('scissors')
  })

  it('无法解析的输入返回 null', () => {
    for (const input of ['', ' ', 'lizard', '✌🏻', '石头剪刀布']) {
      expect(parseRpsChoice(input)).toBeNull()
    }
  })

  it('将随机值映射到三个等区间并拒绝非法值', () => {
    expect(randomRpsChoice(() => 0)).toBe('rock')
    expect(randomRpsChoice(() => 1 / 3 - Number.EPSILON)).toBe('rock')
    expect(randomRpsChoice(() => 1 / 3)).toBe('paper')
    expect(randomRpsChoice(() => 2 / 3 - Number.EPSILON)).toBe('paper')
    expect(randomRpsChoice(() => 2 / 3)).toBe('scissors')
    expect(randomRpsChoice(() => 1 - Number.EPSILON)).toBe('scissors')

    for (const value of [-0.01, 1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => randomRpsChoice(() => value)).toThrow()
    }
  })

  it('默认使用 crypto.getRandomValues', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: (values: Uint32Array) => {
        values[0] = 2 ** 31
        return values
      },
    })

    try {
      expect(randomRpsChoice()).toBe('paper')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('为每种手势提供中文名称和 emoji', () => {
    expect(rpsChoiceLabel('rock')).toBe('石头')
    expect(rpsChoiceLabel('paper')).toBe('布')
    expect(rpsChoiceLabel('scissors')).toBe('剪刀')
    expect(rpsChoiceEmoji('rock')).toBe('✊')
    expect(rpsChoiceEmoji('paper')).toBe('✋')
    expect(rpsChoiceEmoji('scissors')).toBe('✌️')
  })
})

describe('石头剪刀布状态流转', () => {
  const alice = { id: 'alice', name: 'Alice' }
  const bob = { id: 'bob', name: 'Bob' }

  function readyPvpState(): RpsState {
    return joinRpsState(createRpsState('pvp', alice), bob)
  }

  it('允许第二名玩家接受玩家对战并进入选择阶段', () => {
    const initial = createRpsState('pvp', alice)
    const bobWithDebit = { ...bob, debitRef: 'debit-join-1' }

    const joined = joinRpsState(initial, bobWithDebit)

    expect(joined).not.toBe(initial)
    expect(joined.phase).toBe('waiting_choices')
    expect(joined.players).toEqual([
      { ...alice, choice: null, payout: 0 },
      { ...bobWithDebit, choice: null, payout: 0 },
    ])
    expect(joined.players[1]?.debitRef).toBe('debit-join-1')
    expect(initial.phase).toBe('waiting_accept')
    expect(initial.players).toHaveLength(1)
  })

  it('拒绝非法加入', () => {
    const pve = createRpsState('pve', alice)
    const pvp = createRpsState('pvp', alice)
    const ready = readyPvpState()
    const threePlayerState: RpsState = {
      ...pvp,
      players: [...pvp.players, { ...bob, choice: null, payout: 0 }],
    }

    expect(() => joinRpsState(pve, bob)).toThrow()
    expect(() => joinRpsState(pvp, alice)).toThrow()
    expect(() => joinRpsState(threePlayerState, { id: 'carol', name: 'Carol' })).toThrow()
    expect(() => joinRpsState(ready, { id: 'carol', name: 'Carol' })).toThrow()
  })

  it('记录每名人类玩家唯一且锁定的手势，不修改旧状态', () => {
    const initial = createRpsState('pve', alice)

    const selected = selectRpsChoice(initial, alice.id, 'rock')

    expect(selected.phase).toBe('waiting_choices')
    expect(selected.players[0]).toEqual({ ...alice, choice: 'rock', payout: 0 })
    expect(initial.players[0]?.choice).toBeNull()
    expect(() => selectRpsChoice(selected, alice.id, 'paper')).toThrow()
  })

  it('拒绝非选择阶段或无权玩家的操作', () => {
    const waitingAccept = createRpsState('pvp', alice)
    const ready = readyPvpState()
    const selected = selectRpsChoice(ready, alice.id, 'rock')
    const finished: RpsState = { ...ready, phase: 'finished' }

    expect(() => selectRpsChoice(waitingAccept, alice.id, 'rock')).toThrow()
    expect(() => selectRpsChoice(ready, 'unknown', 'rock')).toThrow()
    expect(() => selectRpsChoice(ready, RPS_BOT_ID, 'rock')).toThrow()
    expect(() => selectRpsChoice(selected, alice.id, 'paper')).toThrow()
    expect(() => selectRpsChoice(finished, alice.id, 'rock')).toThrow()
    expect(() => selectRpsChoice(ready, bob.id, 'lizard' as RpsChoice)).toThrow()
  })
})

describe('石头剪刀布结算', () => {
  const alice = { id: 'alice', name: 'Alice' }
  const bob = { id: 'bob', name: 'Bob' }

  function readyPvpState(): RpsState {
    return joinRpsState(createRpsState('pvp', alice), bob)
  }

  function pvpWithChoices(aliceChoice: RpsChoice, bobChoice: RpsChoice): RpsState {
    const withAliceChoice = selectRpsChoice(readyPvpState(), alice.id, aliceChoice)
    return selectRpsChoice(withAliceChoice, bob.id, bobChoice)
  }

  function pveWithChoices(choice: RpsChoice, botChoice: RpsChoice): RpsState {
    return {
      ...selectedPveState(choice),
      botChoice,
    }
  }

  function selectedPveState(choice: RpsChoice): RpsState {
    return selectRpsChoice(createRpsState('pve', alice), alice.id, choice)
  }

  function copyState(state: RpsState): RpsState {
    return {
      ...state,
      players: state.players.map((player) => ({ ...player })),
    }
  }

  function freezeState(state: RpsState): void {
    for (const player of state.players) Object.freeze(player)
    Object.freeze(state.players)
    Object.freeze(state)
  }

  const pvpCases = [
    { aliceChoice: 'rock', bobChoice: 'rock', winnerId: null, alicePayout: 10, bobPayout: 10 },
    { aliceChoice: 'rock', bobChoice: 'paper', winnerId: 'bob', alicePayout: 0, bobPayout: 20 },
    { aliceChoice: 'rock', bobChoice: 'scissors', winnerId: 'alice', alicePayout: 20, bobPayout: 0 },
    { aliceChoice: 'paper', bobChoice: 'rock', winnerId: 'alice', alicePayout: 20, bobPayout: 0 },
    { aliceChoice: 'paper', bobChoice: 'paper', winnerId: null, alicePayout: 10, bobPayout: 10 },
    { aliceChoice: 'paper', bobChoice: 'scissors', winnerId: 'bob', alicePayout: 0, bobPayout: 20 },
    { aliceChoice: 'scissors', bobChoice: 'rock', winnerId: 'bob', alicePayout: 0, bobPayout: 20 },
    { aliceChoice: 'scissors', bobChoice: 'paper', winnerId: 'alice', alicePayout: 20, bobPayout: 0 },
    { aliceChoice: 'scissors', bobChoice: 'scissors', winnerId: null, alicePayout: 10, bobPayout: 10 },
  ] as const

  it.each(pvpCases)(
    '解析玩家对战 $aliceChoice 对 $bobChoice',
    ({ aliceChoice, bobChoice, winnerId, alicePayout, bobPayout }) => {
      const result = finishRps(pvpWithChoices(aliceChoice, bobChoice), 10, true)

      expect(result.phase).toBe('finished')
      expect(result.winnerId).toBe(winnerId)
      expect(result.players.map((player) => player.payout)).toEqual([alicePayout, bobPayout])
    },
  )

  const pveCases = [
    { choice: 'rock', botChoice: 'scissors', winnerId: 'alice', payout: 20 },
    { choice: 'paper', botChoice: 'rock', winnerId: 'alice', payout: 20 },
    { choice: 'scissors', botChoice: 'paper', winnerId: 'alice', payout: 20 },
    { choice: 'rock', botChoice: 'paper', winnerId: RPS_BOT_ID, payout: 0 },
    { choice: 'paper', botChoice: 'scissors', winnerId: RPS_BOT_ID, payout: 0 },
    { choice: 'scissors', botChoice: 'rock', winnerId: RPS_BOT_ID, payout: 0 },
    { choice: 'rock', botChoice: 'rock', winnerId: null, payout: 10 },
    { choice: 'paper', botChoice: 'paper', winnerId: null, payout: 10 },
    { choice: 'scissors', botChoice: 'scissors', winnerId: null, payout: 10 },
  ] as const

  it.each(pveCases)(
    '解析人机对战 $choice 对机器人 $botChoice',
    ({ choice, botChoice, winnerId, payout }) => {
      const result = finishRps(pveWithChoices(choice, botChoice), 10, true)

      expect(result.phase).toBe('finished')
      expect(result.winnerId).toBe(winnerId)
      expect(result.players[0]?.payout).toBe(payout)
    },
  )

  it('关闭筹码时保留赢家但所有赔付为零', () => {
    const result = finishRps(pvpWithChoices('rock', 'paper'), 25, false)

    expect(result.winnerId).toBe('bob')
    expect(result.players.map((player) => player.payout)).toEqual([0, 0])
  })

  it('拒绝非法结算状态和下注', () => {
    const pveWithoutChoice = createRpsState('pve', alice)
    const pveWithoutBot = selectedPveState('rock')
    const pvpWithoutSecondChoice = selectRpsChoice(readyPvpState(), alice.id, 'rock')
    const finished: RpsState = { ...readyPvpState(), phase: 'finished' }
    const valid = pvpWithChoices('rock', 'paper')

    expect(() => finishRps(pveWithoutChoice, 10, true)).toThrow()
    expect(() => finishRps(pveWithoutBot, 10, true)).toThrow()
    expect(() => finishRps(pvpWithoutSecondChoice, 10, true)).toThrow()
    expect(() => finishRps(finished, 10, true)).toThrow()

    for (const bet of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => finishRps(valid, bet, true)).toThrow()
      expect(() => timeoutRpsState(valid, bet, true)).toThrow()
    }
  })

  it('等待接受或选择阶段超时时退还所有已加入玩家', () => {
    const waitingAccept = createRpsState('pvp', alice)
    const waitingChoices = pvpWithChoices('rock', 'paper')
    const pve = selectedPveState('scissors')

    const acceptedTimeout = timeoutRpsState(waitingAccept, 25, true)
    const choicesTimeout = timeoutRpsState(waitingChoices, 25, true)
    const pveTimeout = timeoutRpsState(pve, 25, true)

    expect(acceptedTimeout).toMatchObject({
      phase: 'finished',
      winnerId: null,
      players: [{ payout: 25 }],
    })
    expect(choicesTimeout).toMatchObject({
      phase: 'finished',
      winnerId: null,
      players: [{ payout: 25 }, { payout: 25 }],
    })
    expect(pveTimeout).toMatchObject({
      phase: 'finished',
      winnerId: null,
      players: [{ payout: 25 }],
    })
  })

  it('关闭筹码时超时不退款，并拒绝重复超时结算', () => {
    const waitingChoices = pvpWithChoices('rock', 'paper')
    const result = timeoutRpsState(waitingChoices, 25, false)

    expect(result.phase).toBe('finished')
    expect(result.winnerId).toBeNull()
    expect(result.players.map((player) => player.payout)).toEqual([0, 0])
    expect(() => timeoutRpsState(result, 25, true)).toThrow()
  })

  it('拒绝非法模式和阶段', () => {
    const state = createRpsState('pve', alice)

    expect(() => createRpsState('invalid' as RpsMode, alice)).toThrow()
    expect(() => selectRpsChoice({ ...state, phase: 'invalid' as RpsPhase }, alice.id, 'rock')).toThrow()
  })

  it('返回全新的状态和玩家对象，不修改冻结的入参', () => {
    const initial = createRpsState('pvp', alice)
    const initialSnapshot = copyState(initial)
    freezeState(initial)

    const joined = joinRpsState(initial, bob)
    expect(joined).not.toBe(initial)
    expect(joined.players[0]).not.toBe(initial.players[0])
    expect(joined.players[1]).not.toBe(initial.players[0])
    expect(initial).toEqual(initialSnapshot)

    const joinedSnapshot = copyState(joined)
    freezeState(joined)
    const aliceSelected = selectRpsChoice(joined, alice.id, 'rock')
    expect(aliceSelected).not.toBe(joined)
    expect(aliceSelected.players[0]).not.toBe(joined.players[0])
    expect(aliceSelected.players[1]).not.toBe(joined.players[1])
    expect(joined).toEqual(joinedSnapshot)

    const selectedSnapshot = copyState(aliceSelected)
    freezeState(aliceSelected)
    const ready = selectRpsChoice(aliceSelected, bob.id, 'paper')
    const readySnapshot = copyState(ready)
    freezeState(ready)
    const finished = finishRps(ready, 10, true)
    expect(finished).not.toBe(ready)
    expect(finished.players[0]).not.toBe(ready.players[0])
    expect(finished.players[1]).not.toBe(ready.players[1])
    expect(ready).toEqual(readySnapshot)
    expect(aliceSelected).toEqual(selectedSnapshot)

    const waiting = createRpsState('pvp', alice)
    const waitingSnapshot = copyState(waiting)
    freezeState(waiting)
    const timedOut = timeoutRpsState(waiting, 10, true)
    expect(timedOut).not.toBe(waiting)
    expect(timedOut.players[0]).not.toBe(waiting.players[0])
    expect(waiting).toEqual(waitingSnapshot)
  })
})
