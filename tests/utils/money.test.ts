import { amount, money } from '../../utils/validation';

describe('money', () => {
  it.each([1.01, -1.5, 0, 1200, 999999999.99, -250.05])('accepts %s', value => {
    expect(money.safeParse(value).success).toBe(true);
  });

  it.each([0.001, 1.005, -1.005, 12.345, 0.1 + 0.2])(
    'refuses %s: more than 2 decimal places',
    value => {
      const result = money.safeParse(value);
      expect(result.success).toBe(false);
      expect(result.error?.issues[0].message).toBe(
        'Amounts can have at most 2 decimal places (pence)'
      );
    }
  );

  it('applies to payment amounts too, which also can not be negative', () => {
    expect(amount.safeParse(0.001).success).toBe(false);
    expect(amount.safeParse(9.99).success).toBe(true);
    expect(amount.safeParse(-1.5).success).toBe(false);
  });
});
