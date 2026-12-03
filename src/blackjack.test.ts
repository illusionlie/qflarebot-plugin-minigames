import { describe, expect, it } from 'vitest';
import {
  applyBlackjackAction,
  canDouble,
  compareHands,
  dealBlackjack,
  initialOutcome,
  outcomeLabel,
  payoutForOutcome,
  playDealer,
  timeoutOutcome,
  type BlackjackAction,
  type BlackjackState,
} from './blackjack.js';

function makeState(overrides: Partial<BlackjackState> = {}): BlackjackState {
  return {
    deck: ['2S', '3H', '4D', '5C', '6S'],
    player: ['10S', '9H'],
    dealer: ['10C', '7D'],
    actions: 0,
    doubled: false,
    ...overrides,
  };
}

describe('blackjack', () => {
  it('deals in player, dealer, player, dealer order from a new shuffled deck', () => {
    const state = dealBlackjack(() => 0);

    expect(state.player).toEqual(['2S', '4S']);
    expect(state.dealer).toEqual(['3S', '5S']);
    expect(state.deck).toHaveLength(48);
    expect(state.deck[0]).toBe('6S');
    expect(state.actions).toBe(0);
    expect(state.doubled).toBe(false);
  });

  it('detects natural blackjacks for either side and both sides', () => {
    expect(initialOutcome(makeState({
      player: ['AS', 'KS'],
      dealer: ['9H', '10D'],
    }))).toBe('blackjack');
    expect(initialOutcome(makeState({
      player: ['10S', '9H'],
      dealer: ['AH', 'KH'],
    }))).toBe('loss');
    expect(initialOutcome(makeState({
      player: ['AS', 'KS'],
      dealer: ['AH', 'KH'],
    }))).toBe('push');
    expect(initialOutcome(makeState({
      player: ['AS', '5H', '5D'],
      dealer: ['10C', '8D'],
    }))).toBeNull();
  });

  it('allows doubling only on the initial two-card turn', () => {
    expect(canDouble(makeState())).toBe(true);
    expect(canDouble(makeState({ actions: 1 }))).toBe(false);
    expect(canDouble(makeState({ doubled: true }))).toBe(false);
    expect(canDouble(makeState({ player: ['10S', '9H', '2D'] }))).toBe(false);
    expect(canDouble(makeState({ player: ['10S', '8H', '5D'] }))).toBe(false);
  });

  it('ends immediately with a loss when a hit busts', () => {
    const state = makeState({
      player: ['10S', '8H'],
      deck: ['5D', '2C'],
    });

    const result = applyBlackjackAction(state, 'hit');

    expect(result.state.player).toEqual(['10S', '8H', '5D']);
    expect(result.state.deck).toEqual(['2C']);
    expect(result.state.dealer).toEqual(['10C', '7D']);
    expect(result.state.actions).toBe(1);
    expect(result.outcome).toBe('loss');
    expect(state.player).toEqual(['10S', '8H']);
    expect(state.deck).toEqual(['5D', '2C']);
  });

  it('automatically stands and plays the dealer when a hit reaches 21', () => {
    const state = makeState({
      player: ['10S', '9H'],
      deck: ['2D'],
    });

    const result = applyBlackjackAction(state, 'hit');

    expect(result.state.player).toEqual(['10S', '9H', '2D']);
    expect(result.state.dealer).toEqual(['10C', '7D']);
    expect(result.state.deck).toEqual([]);
    expect(result.outcome).toBe('win');
  });

  it('plays the dealer on stand and compares the hands', () => {
    const state = makeState({ deck: ['5S'], dealer: ['10C', '6D'] });

    const result = applyBlackjackAction(state, 'stand');

    expect(result.state.player).toEqual(['10S', '9H']);
    expect(result.state.dealer).toEqual(['10C', '6D', '5S']);
    expect(result.state.actions).toBe(1);
    expect(result.outcome).toBe('loss');
    expect(state.dealer).toEqual(['10C', '6D']);
    expect(state.deck).toEqual(['5S']);
  });

  it('doubles with exactly one card and then automatically stands', () => {
    const state = makeState({
      player: ['10S', '6H'],
      deck: ['5S', '2H'],
    });

    const result = applyBlackjackAction(state, 'double');

    expect(result.state.player).toEqual(['10S', '6H', '5S']);
    expect(result.state.dealer).toEqual(['10C', '7D']);
    expect(result.state.deck).toEqual(['2H']);
    expect(result.state.doubled).toBe(true);
    expect(result.state.actions).toBe(1);
    expect(result.outcome).toBe('win');
    expect(state.player).toEqual(['10S', '6H']);
    expect(state.deck).toEqual(['5S', '2H']);
  });

  it('rejects invalid actions and invalid doubling attempts', () => {
    expect(() => applyBlackjackAction(makeState(), 'invalid' as BlackjackAction)).toThrow();
    expect(() => applyBlackjackAction(makeState({ actions: 1 }), 'double')).toThrow();
    expect(() => applyBlackjackAction(makeState({ player: ['10S', '9H', '2D'] }), 'double')).toThrow();
  });

  it('stands the dealer on soft 17', () => {
    const state = makeState({
      dealer: ['AS', '6D'],
      deck: ['2S'],
    });

    const result = playDealer(state);

    expect(result.dealer).toEqual(['AS', '6D']);
    expect(result.deck).toEqual(['2S']);
    expect(result).not.toBe(state);
    expect(state.dealer).toEqual(['AS', '6D']);
  });

  it('draws until the dealer reaches at least 17', () => {
    const state = makeState({
      dealer: ['10C', '6D'],
      deck: ['5S', '2H'],
    });

    const result = playDealer(state);

    expect(result.dealer).toEqual(['10C', '6D', '5S']);
    expect(result.deck).toEqual(['2H']);
  });

  it('compares player and dealer hands including busts', () => {
    expect(compareHands(makeState({ player: ['10S', '9H'], dealer: ['10C', '8D'] }))).toBe('win');
    expect(compareHands(makeState({ player: ['10S', '8H'], dealer: ['10C', '9D'] }))).toBe('loss');
    expect(compareHands(makeState({ player: ['10S', '9H'], dealer: ['10C', '9D'] }))).toBe('push');
    expect(compareHands(makeState({ player: ['10S', '8H'], dealer: ['10C', '6D', 'KS'] }))).toBe('win');
    expect(compareHands(makeState({ player: ['10S', '8H', '5D'], dealer: ['10C', '7D'] }))).toBe('loss');
  });

  it('returns total payouts and rounds blackjack half-bets down', () => {
    expect(payoutForOutcome('blackjack', 101)).toBe(151);
    expect(payoutForOutcome('blackjack', 1)).toBe(1);
    expect(payoutForOutcome('win', 101)).toBe(101);
    expect(payoutForOutcome('push', 101)).toBe(101);
    expect(payoutForOutcome('loss', 101)).toBe(0);
    expect(payoutForOutcome('timeout', 101)).toBe(0);
    expect(payoutForOutcome('blackjack', 0)).toBe(0);
  });

  it('rejects invalid bets', () => {
    for (const bet of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => payoutForOutcome('win', bet)).toThrow();
    }
  });

  it('provides the timeout outcome and Chinese labels', () => {
    expect(timeoutOutcome()).toBe('timeout');
    expect(outcomeLabel('blackjack')).toBe('天牌');
    expect(outcomeLabel('win')).toBe('胜利');
    expect(outcomeLabel('loss')).toBe('失败');
    expect(outcomeLabel('push')).toBe('平局');
    expect(outcomeLabel('timeout')).toBe('超时');
  });
});
