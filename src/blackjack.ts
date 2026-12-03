import {
  createDeck,
  handValue,
  shuffleDeck,
  type Card,
  type RandomSource,
} from './cards.js';

export type BlackjackAction = 'hit' | 'stand' | 'double';
export type BlackjackOutcome = 'blackjack' | 'win' | 'loss' | 'push' | 'timeout';

export interface BlackjackState {
  deck: Card[];
  player: Card[];
  dealer: Card[];
  actions: number;
  doubled: boolean;
}

function cloneState(state: BlackjackState): BlackjackState {
  return {
    deck: [...state.deck],
    player: [...state.player],
    dealer: [...state.dealer],
    actions: state.actions,
    doubled: state.doubled,
  };
}

function drawCard(deck: Card[]): Card {
  const card = deck.shift();
  if (card === undefined) {
    throw new Error('牌堆已空');
  }
  return card;
}

export function dealBlackjack(random?: RandomSource): BlackjackState {
  const deck = shuffleDeck(createDeck(), random);
  const player: Card[] = [];
  const dealer: Card[] = [];

  player.push(drawCard(deck));
  dealer.push(drawCard(deck));
  player.push(drawCard(deck));
  dealer.push(drawCard(deck));

  return { deck, player, dealer, actions: 0, doubled: false };
}

export function initialOutcome(state: BlackjackState): BlackjackOutcome | null {
  const playerBlackjack = state.player.length === 2 && handValue(state.player).total === 21;
  const dealerBlackjack = state.dealer.length === 2 && handValue(state.dealer).total === 21;

  if (playerBlackjack && dealerBlackjack) return 'push';
  if (playerBlackjack) return 'blackjack';
  if (dealerBlackjack) return 'loss';
  return null;
}

export function canDouble(state: BlackjackState): boolean {
  return state.player.length === 2
    && state.actions === 0
    && !state.doubled
    && handValue(state.player).total <= 21;
}

export function applyBlackjackAction(
  state: BlackjackState,
  action: BlackjackAction,
): { state: BlackjackState; outcome: BlackjackOutcome | null } {
  if (action !== 'hit' && action !== 'stand' && action !== 'double') {
    throw new Error(`无效的 21 点操作: ${String(action)}`);
  }
  if (state.doubled || initialOutcome(state) !== null || handValue(state.player).total >= 21) {
    throw new Error('当前牌局已结束，不能继续操作');
  }
  if (action === 'double' && !canDouble(state)) {
    throw new Error('当前不能加倍');
  }

  const next = cloneState(state);
  next.actions += 1;

  if (action === 'hit') {
    next.player.push(drawCard(next.deck));
    const playerValue = handValue(next.player).total;

    if (playerValue > 21) {
      return { state: next, outcome: 'loss' };
    }
    if (playerValue === 21) {
      const played = playDealer(next);
      return { state: played, outcome: compareHands(played) };
    }
    return { state: next, outcome: null };
  }

  if (action === 'double') {
    next.doubled = true;
    next.player.push(drawCard(next.deck));
    if (handValue(next.player).total > 21) {
      return { state: next, outcome: 'loss' };
    }
  }

  const played = playDealer(next);
  return { state: played, outcome: compareHands(played) };
}

export function playDealer(state: BlackjackState): BlackjackState {
  const next = cloneState(state);
  while (handValue(next.dealer).total < 17) {
    next.dealer.push(drawCard(next.deck));
  }
  return next;
}

export function compareHands(state: BlackjackState): BlackjackOutcome {
  const playerTotal = handValue(state.player).total;
  const dealerTotal = handValue(state.dealer).total;

  if (playerTotal > 21) return 'loss';
  if (dealerTotal > 21) return 'win';
  if (playerTotal > dealerTotal) return 'win';
  if (playerTotal < dealerTotal) return 'loss';
  return 'push';
}

export function payoutForOutcome(outcome: BlackjackOutcome, bet: number): number {
  if (!Number.isSafeInteger(bet) || bet < 0) {
    throw new Error('下注必须是非负安全整数');
  }

  switch (outcome) {
    case 'blackjack':
      return bet + Math.floor(bet / 2);
    case 'win':
    case 'push':
      return bet;
    case 'loss':
    case 'timeout':
      return 0;
  }
}

export function timeoutOutcome(): BlackjackOutcome {
  return 'timeout';
}

export function outcomeLabel(outcome: BlackjackOutcome): string {
  switch (outcome) {
    case 'blackjack':
      return '天牌';
    case 'win':
      return '胜利';
    case 'loss':
      return '失败';
    case 'push':
      return '平局';
    case 'timeout':
      return '超时';
  }
}
