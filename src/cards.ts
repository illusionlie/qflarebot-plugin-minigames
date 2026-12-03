export type Suit = 'S' | 'H' | 'D' | 'C';
export type Rank = 'A' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | '10' | 'J' | 'Q' | 'K';
export type Card = `${Rank}${Suit}`;
export type RandomSource = () => number;

const SUITS: readonly Suit[] = ['S', 'H', 'D', 'C'];
const RANKS: readonly Rank[] = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const SUIT_SYMBOLS: Record<Suit, string> = {
  S: '♠',
  H: '♥',
  D: '♦',
  C: '♣',
};
const UINT32_RANGE = 2 ** 32;

const defaultRandom: RandomSource = () => {
  const values = new Uint32Array(1);
  crypto.getRandomValues(values);
  return values[0]! / UINT32_RANGE;
};

export function createDeck(): Card[] {
  const deck: Card[] = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push(`${rank}${suit}`);
    }
  }
  return deck;
}

function randomUint32(random: RandomSource): number {
  const value = random();
  if (!Number.isFinite(value) || value < 0 || value >= 1) {
    throw new RangeError('随机源必须返回 [0, 1) 范围内的有限数值');
  }
  return Math.floor(value * UINT32_RANGE);
}

export function shuffleDeck(cards: Card[], random: RandomSource = defaultRandom): Card[] {
  const shuffled = [...cards];

  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const range = index + 1;
    const limit = Math.floor(UINT32_RANGE / range) * range;
    let sample: number;

    do {
      sample = randomUint32(random);
    } while (sample >= limit);

    const swapIndex = sample % range;
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex]!, shuffled[index]!];
  }

  return shuffled;
}

export function handValue(cards: readonly Card[]): { total: number; soft: boolean } {
  let total = 0;
  let aces = 0;

  for (const card of cards) {
    const rank = card.slice(0, -1);
    if (rank === 'A') {
      total += 11;
      aces += 1;
    } else if (rank === 'J' || rank === 'Q' || rank === 'K') {
      total += 10;
    } else {
      total += Number(rank);
    }
  }

  while (total > 21 && aces > 0) {
    total -= 10;
    aces -= 1;
  }

  return { total, soft: aces > 0 };
}

export function formatCard(card: Card): string {
  const rank = card.slice(0, -1);
  const suit = card.slice(-1) as Suit;
  return `${rank}${SUIT_SYMBOLS[suit]}`;
}

export function formatHand(cards: readonly Card[]): string {
  return cards.map(formatCard).join(' ');
}
