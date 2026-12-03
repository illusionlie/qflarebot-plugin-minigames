import type { RandomSource } from './cards.js'

export const SCRATCHCARD_CELL_COUNT = 9

export interface ScratchCell {
  prize: number
  symbol: string
  revealed: boolean
}

export interface ScratchState {
  cells: ScratchCell[]
}

export type ScratchOutcome = 'complete' | 'timeout'

const LOSING_SYMBOLS = ['🍋', '🍒', '🔔', '🍀', '⭐', '🃏'] as const

const defaultRandom: RandomSource = () => {
  const values = new Uint32Array(1)
  crypto.getRandomValues(values)
  return values[0]! / 2 ** 32
}

function scratchCell(random: RandomSource): ScratchCell {
  const value = random()
  if (!Number.isFinite(value) || value < 0 || value >= 1) {
    throw new RangeError('随机源必须返回 [0, 1) 范围内的有限数值')
  }

  if (value < 0.01) return { prize: 30, symbol: '💎', revealed: false }
  if (value < 0.04) return { prize: 10, symbol: '💰', revealed: false }
  if (value < 0.14) return { prize: 5, symbol: '🎁', revealed: false }

  return {
    prize: 0,
    symbol: LOSING_SYMBOLS[Math.floor(value * LOSING_SYMBOLS.length)]!,
    revealed: false,
  }
}

export function createScratchState(random: RandomSource = defaultRandom): ScratchState {
  const cells: ScratchCell[] = []
  for (let index = 0; index < SCRATCHCARD_CELL_COUNT; index += 1) {
    cells.push(scratchCell(random))
  }
  return { cells }
}

export function revealScratchCell(state: ScratchState, index: number): ScratchState {
  if (!Number.isInteger(index) || index < 0 || index >= state.cells.length) {
    throw new RangeError('刮刮卡格号无效')
  }
  if (state.cells[index]!.revealed) throw new Error('这一格已经刮开')

  return {
    cells: state.cells.map((cell, cellIndex) => (
      cellIndex === index ? { ...cell, revealed: true } : { ...cell }
    )),
  }
}

export function revealAllScratchCells(state: ScratchState): ScratchState {
  return {
    cells: state.cells.map((cell) => ({ ...cell, revealed: true })),
  }
}

export function scratchRevealedPayout(state: ScratchState): number {
  return state.cells.reduce((total, cell) => total + (cell.revealed ? cell.prize : 0), 0)
}

export function remainingScratchPayout(state: ScratchState): number {
  return state.cells.reduce((total, cell) => total + (cell.revealed ? 0 : cell.prize), 0)
}

export function scratchTotalPrize(state: ScratchState): number {
  return state.cells.reduce((total, cell) => total + cell.prize, 0)
}

export function isScratchComplete(state: ScratchState): boolean {
  return state.cells.length === SCRATCHCARD_CELL_COUNT && state.cells.every((cell) => cell.revealed)
}
