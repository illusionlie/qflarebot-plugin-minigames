import { describe, expect, it } from 'vitest';
import {
  createDeck,
  formatCard,
  formatHand,
  handValue,
  shuffleDeck,
  type Card,
  type Rank,
  type Suit,
} from './cards.js';

describe('cards', () => {
  it('creates a unique 52-card deck', () => {
    const deck = createDeck();
    const ranks: Rank[] = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
    const suits: Suit[] = ['S', 'H', 'D', 'C'];

    expect(deck).toHaveLength(52);
    expect(new Set(deck).size).toBe(52);
    for (const rank of ranks) {
      for (const suit of suits) {
        expect(deck).toContain(`${rank}${suit}`);
      }
    }
  });

  it('shuffles without mutating the input', () => {
    const cards: Card[] = ['AS', '2H', '3D', '4C'];

    const shuffled = shuffleDeck(cards, () => 0);

    expect(shuffled).toEqual(['2H', '3D', '4C', 'AS']);
    expect(cards).toEqual(['AS', '2H', '3D', '4C']);
    expect(shuffled).not.toBe(cards);
  });

  it('uses rejection sampling instead of biased modulo sampling', () => {
    const cards: Card[] = ['AS', '2H', '3D'];
    const values = [(2 ** 32 - 1) / 2 ** 32, 0, 1 / 2 ** 32];

    const shuffled = shuffleDeck(cards, () => values.shift()!);

    expect(shuffled).toEqual(['3D', '2H', 'AS']);
  });

  it('rejects random values outside the half-open unit interval', () => {
    expect(() => shuffleDeck(['AS', '2H'], () => 1)).toThrow();
    expect(() => shuffleDeck(['AS', '2H'], () => Number.NaN)).toThrow();
  });

  it('counts aces dynamically and reports whether an ace is still soft', () => {
    expect(handValue(['AS', '6H'])).toEqual({ total: 17, soft: true });
    expect(handValue(['AS', '6H', '10D'])).toEqual({ total: 17, soft: false });
    expect(handValue(['AS', 'AH', '9D'])).toEqual({ total: 21, soft: true });
    expect(handValue(['AS', 'AH', 'AD', '9C'])).toEqual({ total: 12, soft: false });
    expect(handValue(['10S', 'JH', 'QD', 'KC'])).toEqual({ total: 40, soft: false });
    expect(handValue([])).toEqual({ total: 0, soft: false });
  });

  it('formats individual cards and hands with Unicode suits', () => {
    expect(formatCard('AS')).toBe('A♠');
    expect(formatCard('10H')).toBe('10♥');
    expect(formatCard('QD')).toBe('Q♦');
    expect(formatCard('KC')).toBe('K♣');
    expect(formatHand(['AS', '10H', 'KC'])).toBe('A♠ 10♥ K♣');
  });
});
