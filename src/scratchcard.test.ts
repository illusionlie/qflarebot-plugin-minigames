import { describe, expect, it } from 'vitest'
import {
  createScratchState,
  isScratchComplete,
  remainingScratchPayout,
  revealAllScratchCells,
  revealScratchCell,
  SCRATCHCARD_CELL_COUNT,
  scratchRevealedPayout,
  scratchTotalPrize,
  type ScratchState,
} from './scratchcard.js'

function stateWithPrizes(prizes: number[]): ScratchState {
  return {
    cells: prizes.map((prize, index) => ({
      prize,
      symbol: prize > 0 ? '🎁' : '🍋',
      revealed: index === 0,
    })),
  }
}

describe('scratchcard', () => {
  it('每格独立抽取，并严格使用 1% / 3% / 10% 概率边界', () => {
    const state = createScratchState(() => 0.5)
    expect(state.cells).toHaveLength(SCRATCHCARD_CELL_COUNT)
    expect(state.cells.every((cell) => cell.revealed === false)).toBe(true)
    expect(state.cells.map((cell) => cell.prize)).toEqual(Array(9).fill(0))
    expect(new Set(state.cells.map((cell) => cell.symbol))).toEqual(new Set(['🍀']))
    const losingSymbols = createScratchState(() => 0.5)
    expect(losingSymbols.cells.every((cell) => ['🍋', '🍒', '🔔', '🍀', '⭐', '🃏'].includes(cell.symbol))).toBe(true)

    const boundaries = [0, 0.009_999, 0.01, 0.039_999, 0.04, 0.139_999, 0.14, 0.999_999, 0.2]
    expect(createScratchState(() => boundaries.shift()!).cells.map((cell) => cell.prize)).toEqual([
      30, 30, 10, 10, 5, 5, 0, 0, 0,
    ])
  })

  it('拒绝 [0, 1) 之外的随机值', () => {
    for (const value of [-0.001, 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createScratchState(() => value)).toThrow(RangeError)
    }
  })

  it('刮格不可变，重复或非法索引会报错', () => {
    const state = stateWithPrizes([0, 10, 5])
    const next = revealScratchCell(state, 1)

    expect(next.cells[1]).toMatchObject({ prize: 10, revealed: true })
    expect(state.cells[1]?.revealed).toBe(false)
    expect(next).not.toBe(state)
    expect(next.cells).not.toBe(state.cells)
    expect(() => revealScratchCell(next, 1)).toThrow(/已经刮开/)
    for (const index of [-1, 3, 1.5, Number.NaN]) {
      expect(() => revealScratchCell(state, index)).toThrow()
    }
  })

  it('纯函数区分未刮、已刮与总奖金', () => {
    const state = stateWithPrizes([30, 10, 5, 0, 0, 0, 0, 0, 0])
    expect(scratchTotalPrize(state)).toBe(45)
    expect(scratchRevealedPayout(state)).toBe(30)
    expect(remainingScratchPayout(state)).toBe(15)
    expect(isScratchComplete(state)).toBe(false)

    const complete = revealAllScratchCells(state)
    expect(complete.cells.every((cell) => cell.revealed)).toBe(true)
    expect(remainingScratchPayout(complete)).toBe(0)
    expect(isScratchComplete(complete)).toBe(true)
    expect(state.cells[2]?.revealed).toBe(false)
  })
})
